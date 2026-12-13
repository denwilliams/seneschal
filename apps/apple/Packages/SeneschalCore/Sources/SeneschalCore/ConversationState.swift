import Foundation

/// A message the person sent from this app that the server has not yet shown back in durable history.
public struct OutgoingMessage: Sendable, Hashable, Identifiable {
    public enum Delivery: Sendable, Hashable {
        /// The request is in flight.
        case sending
        /// The server admitted it. `queued` when the conversation was busy and the message waits its turn.
        case accepted(queued: Bool)
        /// No answer came back. The same request is being checked again; it is never sent as a new one.
        case uncertain
        /// The server refused it, or it could not be delivered. Nothing was started.
        case failed(String)
    }
    /// The idempotency key. It is the request's identity for its whole life, retries included.
    public let id: String
    public let text: String
    public let createdAt: Date
    public var delivery: Delivery

    public init(id: String, text: String, createdAt: Date, delivery: Delivery = .sending) {
        self.id = id; self.text = text; self.createdAt = createdAt; self.delivery = delivery
    }
}

/// The assistant message being written right now, folded from live events. It is a preview: durable history replaces it.
public struct StreamingDraft: Sendable, Hashable {
    public struct Tool: Sendable, Hashable, Identifiable {
        public var callId: String
        public var name: String
        public var status: ToolCallStatus
        public var id: String { callId }
    }
    public var text: String = ""
    public var tools: [Tool] = []
    /// The stream was joined mid-message, so the beginning of the text is missing.
    public var partial: Bool = false
    /// The message finished; it stays visible until history contains it.
    public var ended: Bool = false
    /// Highest assistant entry id known when the draft began. A newer assistant entry in history supersedes the draft.
    public var baselineEntryId: Int
    public var notice: String?

    public var isEmpty: Bool { text.isEmpty && tools.isEmpty && notice == nil }
}

/// One conversation as the app shows it: server-confirmed history, plus what is in flight. Pure state and reducers, so
/// duplicate events, replays and reconnects can be tested without a network.
public struct ConversationState: Sendable {
    /// Server-confirmed entries, oldest first. Bounded by `maxEntries`.
    public private(set) var entries: [TranscriptEntry] = []
    public private(set) var title: ThreadTitle?
    public private(set) var canRename: Bool?
    /// Cursor for the next older page, when there is one.
    public private(set) var olderCursor: Int?
    public private(set) var draft: StreamingDraft?
    public private(set) var outgoing: [OutgoingMessage] = []
    /// The server reports unfinished work in this conversation.
    public private(set) var running = false
    public private(set) var available = true
    public private(set) var unavailableReason: String?
    public private(set) var redacted = false
    public private(set) var loadedOnce = false
    /// Entries kept in memory. Older ones are dropped and can be paged in again.
    public let maxEntries: Int

    public init(maxEntries: Int = 600) { self.maxEntries = maxEntries }

    /// Whether anything is in flight here: a turn on the server, or a message of ours it has admitted but not shown yet.
    public var isBusy: Bool {
        running || outgoing.contains { if case .accepted = $0.delivery { return true } else { return false } }
    }

    private var newestAssistantId: Int { entries.last(where: { $0.role == .assistant })?.entryId ?? 0 }

    // MARK: History

    /// Fold in the newest page. Entries are merged by key, so re-reading after a reconnect can never show one twice,
    /// and a tool call that was pending settles in place.
    public mutating func applyNewest(_ page: TranscriptResponse) {
        let firstLoad = !loadedOnce
        loadedOnce = true
        available = page.available
        unavailableReason = page.reason
        redacted = page.redacted
        title = page.available && !page.redacted ? page.title : nil
        canRename = page.available && !page.redacted ? page.canRename : nil
        running = page.running
        guard page.available else { return }
        let hadOlder = olderCursor
        let oldestLoaded = entries.first?.entryId
        merge(page.entries)
        // A draft that began before any history was loaded measured itself against nothing.
        if firstLoad, draft != nil { let baseline = newestAssistantId; draft?.baselineEntryId = baseline }
        if let pageOldest = page.entries.first?.entryId, let oldestLoaded, pageOldest > oldestLoaded {
            // The page starts after entries already loaded: the existing cursor still describes what is older.
            olderCursor = hadOlder
        } else {
            olderCursor = page.nextBefore
        }
        settle()
        trim(keeping: .newest)
    }

    /// Fold in a page of older entries fetched with `olderCursor`.
    public mutating func applyOlder(_ page: TranscriptResponse) {
        guard page.available else { return }
        merge(page.entries)
        olderCursor = page.nextBefore
        trim(keeping: .oldest)
    }

    private mutating func merge(_ incoming: [TranscriptEntry]) {
        guard !incoming.isEmpty else { return }
        var byKey: [String: TranscriptEntry] = [:]
        for entry in entries { byKey[entry.key] = entry }
        for entry in incoming { byKey[entry.key] = entry }
        entries = byKey.values.sorted { lhs, rhs in
            lhs.entryId != rhs.entryId ? lhs.entryId < rhs.entryId : Self.sequence(lhs.key) < Self.sequence(rhs.key)
        }
    }

    private static func sequence(_ key: String) -> Int {
        guard let dot = key.lastIndex(of: ".") else { return 0 }
        return Int(key[key.index(after: dot)...]) ?? 0
    }

    private enum Side { case newest, oldest }

    private mutating func trim(keeping side: Side) {
        guard entries.count > maxEntries else { return }
        switch side {
        case .newest:
            var start = entries.count - maxEntries
            // Never cut between messages of one durable entry: the cursor is an entry id.
            while start > 0 && entries[start - 1].entryId == entries[start].entryId { start -= 1 }
            entries.removeFirst(start)
            if let first = entries.first { olderCursor = first.entryId }
        case .oldest:
            // Reading far back: let go of the newest loaded entries. `applyNewest` brings them back.
            entries.removeLast(entries.count - maxEntries)
        }
    }

    /// Drop what durable history has caught up with: a finished draft, and outgoing messages the server now shows.
    private mutating func settle() {
        if let current = draft {
            // The server says the turn is over: history is complete and the preview is stale.
            if !running { draft = nil }
            else if current.ended && newestAssistantId > current.baselineEntryId { draft = nil }
        }
        let confirmed = Set(entries.compactMap(\.requestId))
        if !confirmed.isEmpty { outgoing.removeAll { confirmed.contains($0.id) } }
        settleAcceptedByText()
    }

    /// A harness that does not echo request ids: an accepted message is in history once a user entry from after it was
    /// written carries its text. Only accepted messages are matched, so a failed or unconfirmed one is never hidden, and
    /// each history entry settles at most one message.
    private mutating func settleAcceptedByText() {
        guard outgoing.contains(where: { if case .accepted = $0.delivery { return true } else { return false } }) else { return }
        var used = Set<String>()
        outgoing.removeAll { message in
            guard case .accepted = message.delivery else { return false }
            let wanted = message.text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let match = entries.last(where: { entry in
                guard entry.role == .user, entry.requestId == nil, !used.contains(entry.key), let text = entry.text, text.contains(wanted) else { return false }
                // Clocks differ a little between the device and the harness.
                guard let at = entry.at.flatMap(DisplayText.date) else { return false }
                return at >= message.createdAt.addingTimeInterval(-30)
            }) else { return false }
            used.insert(match.key)
            return true
        }
    }

    // MARK: Live

    /// Fold in one live event. Events are a preview of work already happening on the server: applying one never asks
    /// the server to do anything.
    public mutating func apply(_ event: ThreadLiveEvent) {
        switch event.kind {
        case .messageStart:
            running = true
            draft = StreamingDraft(baselineEntryId: newestAssistantId)
        case .textDelta:
            running = true
            ensureDraft()
            if draft?.ended == true { draft = StreamingDraft(partial: true, baselineEntryId: newestAssistantId) }
            draft?.text += event.delta ?? ""
        case .messageEnd:
            draft?.ended = true
        case .toolStart:
            running = true
            ensureDraft()
            guard let callId = event.callId, let name = event.name else { return }
            if let index = draft?.tools.firstIndex(where: { $0.callId == callId }) { draft?.tools[index].status = .pending }
            else { draft?.tools.append(.init(callId: callId, name: name, status: .pending)) }
        case .toolEnd:
            guard let callId = event.callId else { return }
            let status: ToolCallStatus = event.isError == true ? .error : .ok
            if let index = draft?.tools.firstIndex(where: { $0.callId == callId }) { draft?.tools[index].status = status }
        case .compaction:
            ensureDraft()
            draft?.notice = "Summarising earlier conversation…"
        case .retry:
            ensureDraft()
            draft?.notice = "Retrying the model request" + (event.attempt.map { " (attempt \($0))" } ?? "") + "…"
        case .unknown:
            break
        }
    }

    private mutating func ensureDraft() {
        // No `message_start` was seen: the stream was joined part-way through a message.
        if draft == nil { draft = StreamingDraft(partial: true, baselineEntryId: newestAssistantId) }
    }

    /// The live stream was lost or the server said its events skipped. The preview can no longer be trusted, so it is
    /// dropped; the caller then re-reads history, which is the truth.
    public mutating func connectionReset() {
        draft = nil
    }

    /// Forget everything the server told us, ahead of a fresh first page. What the person sent from here and the server
    /// has not shown back yet is ours, so it stays.
    public mutating func rebaseline() {
        let kept = outgoing
        self = ConversationState(maxEntries: maxEntries)
        outgoing = kept
    }

    // MARK: Sending

    public mutating func enqueue(_ message: OutgoingMessage) {
        guard !outgoing.contains(where: { $0.id == message.id }) else { return }
        outgoing.append(message)
    }

    public mutating func setDelivery(_ delivery: OutgoingMessage.Delivery, for id: String) {
        guard let index = outgoing.firstIndex(where: { $0.id == id }) else { return }
        outgoing[index].delivery = delivery
    }

    public mutating func discardOutgoing(_ id: String) {
        outgoing.removeAll { $0.id == id }
    }
}
