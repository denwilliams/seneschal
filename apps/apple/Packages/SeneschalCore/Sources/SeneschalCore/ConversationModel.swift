import Foundation
import Observation

public enum ConnectionStatus: Equatable, Sendable {
    case idle
    case connecting
    case live
    /// The stream dropped; it is being reopened. History is re-read when it returns.
    case reconnecting(String)
}

/// Timing knobs, so tests run without waiting.
public struct ConversationTiming: Sendable {
    public var reconnectDelay: @Sendable (Int) -> Duration
    public var uncertainRetryDelay: @Sendable (Int) -> Duration
    public var maxUncertainRetries: Int
    /// A stream that greeted us and stayed open at least this long ended as the harness means it to (it closes every
    /// stream after a minute). It is reopened at once and without a notice. Anything shorter is a fault and backs off.
    public var routineStreamLife: Duration = .seconds(5)
    // The server shares its busy snapshot for 1 second. Start after that TTL and stop after five seconds.
    var speechRecheckInterval: Duration = .milliseconds(1_100)
    var speechCompletionWindow: Duration = .seconds(5)

    public init(reconnectDelay: @escaping @Sendable (Int) -> Duration = { .seconds(min(15, 1 << min($0, 4))) },
                uncertainRetryDelay: @escaping @Sendable (Int) -> Duration = { .seconds(min(8, 1 << min($0, 3))) },
                maxUncertainRetries: Int = 4) {
        self.reconnectDelay = reconnectDelay; self.uncertainRetryDelay = uncertainRetryDelay; self.maxUncertainRetries = maxUncertainRetries
    }

    public static let immediate = ConversationTiming(reconnectDelay: { _ in .zero }, uncertainRetryDelay: { _ in .zero }, maxUncertainRetries: 2)
}

/// One conversation on screen: it reads history, follows the live stream, reconnects, and sends.
///
/// The server owns the truth. Opening, reconnecting or re-reading here only ever issues GETs; the single request that
/// can start work is `send`, and it carries an idempotency key for its whole life.
@MainActor
@Observable
public final class ConversationModel {
    public let channelId: String
    public let threadKey: String
    public private(set) var state: ConversationState
    public private(set) var connection: ConnectionStatus = .idle
    public private(set) var loadError: HarnessError?
    /// Why the live connection is down, when that is worth telling the person. Nil during the harness's routine
    /// once-a-minute stream renewal, which is not a problem and shows nothing.
    public private(set) var reconnectNotice: String?
    public private(set) var isLoadingOlder = false
    /// Attached only by an explicitly opted-in foreground client; absent on iOS and background conversations.
    public var spokenReplies: SpokenRepliesModel? {
        didSet { if oldValue !== spokenReplies { oldValue?.setEnabled(false) } }
    }
    /// What is typed and not sent. Memory-only per conversation, discarded with authorization/session loss.
    public var composerText: String {
        didSet { if composerText != oldValue { saveDraft(composerText) } }
    }

    @ObservationIgnored private let api: HarnessAPI
    @ObservationIgnored private let timing: ConversationTiming
    @ObservationIgnored private let saveDraft: (String) -> Void
    @ObservationIgnored private let onTreeChanged: () -> Void
    @ObservationIgnored private let now: () -> Date
    @ObservationIgnored private var streamTask: Task<Void, Never>?
    @ObservationIgnored private var refreshTask: Task<Void, Never>?
    @ObservationIgnored private var refreshQueued = false
    @ObservationIgnored private var historyGeneration = 0
    /// The stream was reopened: the next page read replaces what is on screen instead of merging into it.
    @ObservationIgnored private var needsBaseline = false
    @ObservationIgnored private var deliveries: [String: Task<Void, Never>] = [:]

    public init(channelId: String, threadKey: String, api: HarnessAPI, timing: ConversationTiming = ConversationTiming(), initialDraft: String = "", isMain: Bool? = nil,
                maxEntries: Int = 600, now: @escaping () -> Date = Date.init, saveDraft: @escaping (String) -> Void = { _ in }, onTreeChanged: @escaping () -> Void = {}) {
        self.channelId = channelId; self.threadKey = threadKey; self.api = api; self.timing = timing
        self.isMain = isMain ?? (threadKey == "main")
        self.state = ConversationState(maxEntries: maxEntries)
        self.composerText = initialDraft; self.saveDraft = saveDraft; self.onTreeChanged = onTreeChanged; self.now = now
    }

    /// Whether this is the project's front door rather than a work thread.
    public let isMain: Bool
    public var isFollowing: Bool { streamTask != nil }

    // MARK: Following

    /// Follow the conversation: open the live stream and keep it open. Idempotent.
    public func start() {
        guard !invalidated, streamTask == nil else { return }
        connection = .connecting
        streamTask = Task { [weak self] in await self?.follow() }
    }

    public func stop() {
        streamTask?.cancel(); streamTask = nil
        cancelScheduledRefresh()
        connection = .idle
        reconnectNotice = nil
        spokenReplies?.setEnabled(false)
        // The preview is only meaningful while the stream is attached.
        state.connectionReset()
    }

    @ObservationIgnored private var invalidated = false
    public func invalidate() {
        invalidated = true
        stop()
        for task in deliveries.values { task.cancel() }
        deliveries = [:]
        needsBaseline = false
        state = ConversationState()
        composerText = ""; loadError = nil
    }

    private func follow() async {
        var attempt = 0
        while !Task.isCancelled {
            var failure = "The live connection closed."
            let opened = ContinuousClock.now
            var greeted = false
            do {
                for try await event in api.events(channelId: channelId, threadKey: threadKey) {
                    if Task.isCancelled { return }
                    attempt = 0
                    greeted = true
                    handle(event)
                }
            } catch let error as HarnessError { failure = error.userMessage
            } catch { failure = error.localizedDescription }
            if Task.isCancelled { return }
            // Discard reads from the old stream, even when the caller owns the task and cannot be cancelled here.
            historyGeneration += 1
            cancelScheduledRefresh()
            isLoadingOlder = false
            // What is on screen stays readable while the stream is reopened. Only the live preview is dropped now; the
            // first page read on the new stream then replaces the history whole, so nothing from before can mix into it.
            state.connectionReset()
            needsBaseline = true
            spokenReplies?.resetConnection()
            connection = .reconnecting(failure)
            let routine = greeted && ContinuousClock.now - opened >= timing.routineStreamLife
            if !routine { reconnectNotice = failure }
            onTreeChanged()
            if routine { continue }
            attempt += 1
            try? await Task.sleep(for: timing.reconnectDelay(attempt))
        }
    }

    private func handle(_ event: ConsoleEvent) {
        switch event.type {
        case .hello:
            spokenReplies?.resetConnection()
            connection = .live
            reconnectNotice = nil
            // (Re)attached: read the authoritative snapshot rather than trusting anything remembered from before.
            requestRefresh()
        case .thread:
            guard let live = event.event else { return }
            spokenReplies?.observe(live)
            state.apply(live)
            if live.kind == .messageEnd, let speech = spokenReplies {
                speech.recheckCompletion(every: timing.speechRecheckInterval, within: timing.speechCompletionWindow) { [weak self] completionID in
                    guard let self, self.refreshTask == nil else { return }
                    self.requestRefresh(forSpeech: completionID)
                }
            }
            if live.kind == .messageEnd || live.kind == .toolEnd { requestRefresh() }
        case .resync:
            spokenReplies?.resetConnection()
            state.connectionReset()
            requestRefresh()
        case .tree:
            onTreeChanged()
            requestRefresh()
        case .unknown:
            break
        }
    }

    // MARK: History

    private var canReadHistory: Bool {
        // Wait for hello to request a fresh baseline, but keep supporting standalone reads while idle.
        if case .reconnecting = connection { return false }
        return !invalidated
    }

    private func isCurrentHistoryRead(_ generation: Int) -> Bool {
        canReadHistory && generation == historyGeneration && !Task.isCancelled
    }

    private func cancelScheduledRefresh() {
        refreshTask?.cancel(); refreshTask = nil; refreshQueued = false
    }

    /// Ask for the newest page. Requests made while one is in flight collapse into a single follow-up read.
    public func requestRefresh() { requestRefresh(forSpeech: nil) }

    private func requestRefresh(forSpeech completionID: UUID?) {
        guard canReadHistory else { return }
        if refreshTask != nil { refreshQueued = true; return }
        refreshTask = Task { [weak self] in
            guard let self, !Task.isCancelled else { return }
            // A scheduled recheck may become obsolete before its task actually begins.
            if completionID == nil || (self.connection == .live && self.spokenReplies?.completionID == completionID) {
                await self.refresh()
            }
            guard !Task.isCancelled else { return }
            self.refreshTask = nil
            if self.refreshQueued { self.refreshQueued = false; self.requestRefresh() }
        }
    }

    public func refresh() async {
        guard canReadHistory, !Task.isCancelled else { return }
        let generation = historyGeneration
        let speech = spokenReplies
        let speechEpoch = speech?.epoch
        let speechCompletion = speech?.completionID
        do {
            let page = try await api.transcript(channelId: channelId, threadKey: threadKey, before: nil, limit: nil)
            guard isCurrentHistoryRead(generation) else { return }
            if needsBaseline { needsBaseline = false; state.rebaseline() }
            state.applyNewest(page)
            if let speech, let speechEpoch, spokenReplies === speech {
                speech.receive(page, epoch: speechEpoch, completionID: speechCompletion)
            }
            loadError = nil
        } catch is CancellationError {
        } catch {
            guard isCurrentHistoryRead(generation) else { return }
            loadError = (error as? HarnessError) ?? .transport(error.localizedDescription)
        }
    }

    public func loadOlder() async {
        guard canReadHistory, !needsBaseline, !Task.isCancelled, let cursor = state.olderCursor, !isLoadingOlder else { return }
        let generation = historyGeneration
        isLoadingOlder = true
        defer { if generation == historyGeneration { isLoadingOlder = false } }
        do {
            let page = try await api.transcript(channelId: channelId, threadKey: threadKey, before: cursor, limit: nil)
            guard isCurrentHistoryRead(generation) else { return }
            state.applyOlder(page)
        } catch let error as HarnessError {
            if isCurrentHistoryRead(generation) { loadError = error }
        } catch {}
    }

    // MARK: Sending

    /// Send what is in the composer to this conversation. Returns the request's id, or nil when there was nothing to send.
    @discardableResult
    public func send() -> String? {
        guard !invalidated else { return nil }
        let text = composerText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        let message = OutgoingMessage(id: UUID().uuidString.lowercased(), text: text, createdAt: now())
        state.enqueue(message)
        composerText = ""
        deliver(message.id, text: text)
        return message.id
    }

    /// Try a failed or unconfirmed message again. It is the same request: the server will not run it twice.
    public func retry(_ id: String) {
        guard !invalidated else { return }
        guard let message = state.outgoing.first(where: { $0.id == id }), deliveries[id] == nil else { return }
        state.setDelivery(.sending, for: id)
        deliver(id, text: message.text)
    }

    public func discard(_ id: String) {
        deliveries[id]?.cancel(); deliveries[id] = nil
        state.discardOutgoing(id)
    }

    private func deliver(_ id: String, text: String) {
        deliveries[id] = Task { [weak self] in
            await self?.runDelivery(id, text: text)
            self?.deliveries[id] = nil
        }
    }

    private func runDelivery(_ id: String, text: String) async {
        var attempt = 0
        while !Task.isCancelled {
            do {
                let receipt = try await api.send(channelId: channelId, threadKey: threadKey, text: text, idempotencyKey: id)
                state.setDelivery(.accepted(queued: receipt.disposition == .queued), for: id)
                requestRefresh()
                return
            } catch let error as HarnessError where error.isUncertain {
                // No answer is not a refusal. Ask again with the same key; a new key could start the work twice.
                attempt += 1
                if attempt > timing.maxUncertainRetries {
                    state.setDelivery(.failed("Could not confirm this was delivered. Trying again is safe: it is the same request."), for: id)
                    return
                }
                state.setDelivery(.uncertain, for: id)
                try? await Task.sleep(for: timing.uncertainRetryDelay(attempt))
            } catch let error as HarnessError {
                state.setDelivery(.failed(error.userMessage), for: id)
                return
            } catch is CancellationError { return
            } catch {
                state.setDelivery(.failed(error.localizedDescription), for: id)
                return
            }
        }
    }
}
