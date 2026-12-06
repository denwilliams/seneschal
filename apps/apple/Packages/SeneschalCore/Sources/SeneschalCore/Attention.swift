import Foundation
import Observation

// What in a project is waiting on a person, read from the routes the web console already has (`/tasks`, `/workflows`).
// The app explains each one and says where it is decided. Where the operator turned the console's actions on, the harness
// lists what may be done to a run now, and the app offers exactly those, through the same action routes the web console
// uses: a person confirms each one, it is sent once and never repeated by the app, and the harness refuses a stale one.
// Merge approval keeps its Slack verification. Reading and showing a card still starts nothing.

/// Something the harness lets the console do to a run. The harness names which apply; the app never assumes one.
public enum RunAction: String, Sendable, Hashable, CaseIterable {
    case verifyApprover = "verify_approver"
    case approve, decline, answer, retry, skip
    case restartFrom = "restart_from"
    case recheck, abort

    public var label: String {
        switch self {
        case .verifyApprover: return "Verify in Slack"
        case .approve: return "Approve Merge"
        case .decline: return "Decline Merge"
        case .answer: return "Answer"
        case .retry: return "Retry"
        case .skip: return "Skip Stage"
        case .restartFrom: return "Go Back To"
        case .recheck: return "Read Issue Again"
        case .abort: return "Stop Run"
        }
    }

    /// Ends or skips work, or turns something down.
    public var isDestructive: Bool { self == .abort || self == .skip || self == .decline }
}

/// What the harness answered to an action: fixed words of its own, never text from the work.
public struct ActionReceipt: Decodable, Sendable, Equatable {
    public var message: String
    public var runId: String?
    public init(message: String, runId: String? = nil) { self.message = message; self.runId = runId }
    enum CodingKeys: String, CodingKey { case message, runId }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        message = c.value(.message, or: "Done."); runId = c.optional(.runId)
    }
}

private extension KeyedDecodingContainer {
    func value<T: Decodable>(_ key: Key, or fallback: T) -> T { ((try? decodeIfPresent(T.self, forKey: key)) ?? nil) ?? fallback }
    func optional<T: Decodable>(_ key: Key) -> T? { (try? decodeIfPresent(T.self, forKey: key)) ?? nil }
}

public struct WorkTask: Decodable, Sendable, Hashable, Identifiable {
    public var id: String
    public var summary: String
    public var kind: String
    public var status: String
    public var threadKey: String?
    public var updatedAt: String?
    public var detail: String?
    /// The harness will take a dismissal of this record now.
    public var dismissable: Bool
    enum CodingKeys: String, CodingKey { case id, summary, kind, status, threadKey, updatedAt, detail, dismissable }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        summary = c.value(.summary, or: ""); kind = c.value(.kind, or: ""); status = c.value(.status, or: "")
        threadKey = c.optional(.threadKey); updatedAt = c.optional(.updatedAt); detail = c.optional(.detail)
        dismissable = c.value(.dismissable, or: false)
    }
}

/// A conversation the harness stopped after a restart or failure and will not carry on by itself.
public struct BlockedConversation: Decodable, Sendable, Hashable {
    public var threadKey: String
    public var reason: String
    public var since: String?
    enum CodingKeys: String, CodingKey { case threadKey, reason, since }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        threadKey = try c.decode(String.self, forKey: .threadKey); reason = c.value(.reason, or: ""); since = c.optional(.since)
    }
}

public struct JobRun: Decodable, Sendable, Hashable {
    public struct Origin: Decodable, Sendable, Hashable { public var threadKey: String? }
    public var runId: String
    public var job: String
    public var status: String
    public var reason: String?
    public var currentPhase: String?
    public var startedAt: String?
    public var by: Origin?
    enum CodingKeys: String, CodingKey { case runId, job, status, reason, currentPhase, startedAt, by }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        runId = try c.decode(String.self, forKey: .runId)
        job = c.value(.job, or: ""); status = c.value(.status, or: ""); reason = c.optional(.reason)
        currentPhase = c.optional(.currentPhase); startedAt = c.optional(.startedAt); by = c.optional(.by)
    }
}

public struct WorkOverview: Decodable, Sendable {
    public var active: [WorkTask]
    public var blocked: [BlockedConversation]
    public var jobs: [JobRun]
    enum CodingKeys: String, CodingKey { case active, blocked, jobs }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        active = c.value(.active, or: []); blocked = c.value(.blocked, or: []); jobs = c.value(.jobs, or: [])
    }
    public init(active: [WorkTask] = [], blocked: [BlockedConversation] = [], jobs: [JobRun] = []) {
        self.active = active; self.blocked = blocked; self.jobs = jobs
    }
}

public struct WorkflowRun: Decodable, Sendable, Hashable, Identifiable {
    public struct Waiting: Decodable, Sendable, Hashable { public var kind: String; public var since: String? }
    public struct PullRequest: Decodable, Sendable, Hashable { public var number: Int; public var url: String?; public var merged: Bool? }
    public struct Origin: Decodable, Sendable, Hashable { public var threadKey: String? }
    public struct Recovery: Decodable, Sendable, Hashable { public var stage: String; public var attempt: Int? }
    /// Whether this app instance is verified as a Slack approver for the run's merge. `challenge` is shown while pending.
    public struct MergeVerification: Decodable, Sendable, Hashable {
        public var state: String
        public var challenge: String?
        /// The reviewed commit and approval wait the offer is for, when the harness binds the decision to them.
        public var snapshot: String?
        public init(state: String, challenge: String? = nil, snapshot: String? = nil) { self.state = state; self.challenge = challenge; self.snapshot = snapshot }
    }
    public struct Guidance: Decodable, Sendable, Hashable {
        public var summary: String
        public var elsewhere: [String]
        /// What the console may do now. Empty unless the operator turned console actions on. Unknown names are dropped.
        public var actions: [RunAction]
        public var mergeVerification: MergeVerification?
        public var restartFrom: [String]
        enum CodingKeys: String, CodingKey { case summary, elsewhere, actions, mergeVerification, restartFrom }
        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            summary = c.value(.summary, or: ""); elsewhere = c.value(.elsewhere, or: [])
            let names: [String] = c.value(.actions, or: [])
            actions = names.compactMap(RunAction.init(rawValue:))
            mergeVerification = c.optional(.mergeVerification); restartFrom = c.value(.restartFrom, or: [])
        }
    }
    public struct Risk: Decodable, Sendable, Hashable { public var final: Int?; public var reason: String? }

    public var runId: String
    public var title: String?
    public var repo: String
    public var issue: Int?
    public var issueTitle: String?
    public var status: String
    public var current: String
    public var waiting: Waiting?
    public var pr: PullRequest?
    public var by: Origin?
    public var recovery: Recovery?
    /// Only on the run's own page (`/workflows/:id`).
    public var guidance: Guidance?
    public var reason: String?
    public var risk: Risk?
    public var id: String { runId }

    enum CodingKeys: String, CodingKey { case runId, title, repo, issue, issueTitle, status, current, waiting, pr, by, recovery, guidance, reason, risk }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        runId = try c.decode(String.self, forKey: .runId)
        title = c.optional(.title); repo = c.value(.repo, or: ""); issue = c.optional(.issue); issueTitle = c.optional(.issueTitle)
        status = c.value(.status, or: ""); current = c.value(.current, or: ""); waiting = c.optional(.waiting); pr = c.optional(.pr)
        by = c.optional(.by); recovery = c.optional(.recovery); guidance = c.optional(.guidance); reason = c.optional(.reason); risk = c.optional(.risk)
    }

    /// Parked on a person, as opposed to running or finished.
    public var needsPerson: Bool { status == "waiting" || status == "needs_decision" }
}

public struct WorkflowsOverview: Decodable, Sendable {
    public var runs: [WorkflowRun]
    enum CodingKeys: String, CodingKey { case runs }
    public init(from decoder: Decoder) throws { runs = try decoder.container(keyedBy: CodingKeys.self).value(.runs, or: []) }
    public init(runs: [WorkflowRun] = []) { self.runs = runs }
}

public struct WorkflowRunPage: Decodable, Sendable { public var run: WorkflowRun }

/// One thing waiting on a person: what it is, what it affects, and where it is decided.
public struct DecisionCard: Sendable, Hashable, Identifiable {
    public enum Kind: String, Sendable, Hashable {
        /// A merge waits for an approver.
        case merge
        case deploy
        /// Review used its rounds; someone decides whether it gets more.
        case rounds
        /// The work asked a question.
        case question
        /// A stage failed or was interrupted, and someone picks retry, skip or stop.
        case recovery
        /// A conversation the harness will not carry on by itself.
        case blocked
    }
    public var id: String
    public var kind: Kind
    /// The exact thing being asked, in the harness's words where it gave them.
    public var title: String
    /// The work it belongs to.
    public var work: String
    public var explanation: String?
    /// The reviewed revision the decision is about, when there is one.
    public var revision: String?
    /// Ways to carry it on, from the harness. Shown as text.
    public var ways: [String]
    public var since: Date?
    public var threadKey: String?
    /// The pull request or issue, only when it is an https address.
    public var link: URL?
    /// The run the actions apply to.
    public var runId: String?
    /// What the harness says may be done to the run now, in a fixed order. Empty when it offers nothing to this app.
    public var actions: [RunAction] = []
    public var verification: WorkflowRun.MergeVerification?
    /// Earlier stages a failed run can go back to.
    public var restartStages: [String] = []
    /// The earlier blocked records of the same work this one stands for (a scheduled job that keeps hitting the same wall).
    /// A dismissal names exactly these, so a record that turns up after the person looked is never taken with them.
    public var earlierIds: [String] = []
    public var earlier: Int { earlierIds.count }
    /// The task record behind a blocked card, when the harness will take a dismissal of it.
    public var dismissTaskId: String?

    /// Whether it has waited so long that it is shown apart from what just came up. The harness still counts it.
    public func isLongWaiting(now: Date = Date()) -> Bool {
        guard let since else { return false }
        return now.timeIntervalSince(since) > 14 * 24 * 60 * 60
    }

    /// Whether replying in the thread is how this one is answered.
    public var answeredByReply: Bool { kind == .question && !actions.contains(.answer) }

    /// Whether anything about it can be decided from this app right now.
    public var canDecideHere: Bool { runId != nil && !actions.isEmpty }

    /// Where the decision is made, and what this app can and cannot do about it.
    public var whereDecided: String {
        if kind == .merge, canDecideHere || verification?.state == "pending" {
            switch verification?.state {
            case "verified": return "You are verified as an approver for this run. Approving authorizes merging the reviewed commit only; the merge gate checks it again."
            case "pending":
                return "Waiting for you in Slack: confirm challenge \(verification?.challenge ?? "shown there") in the run's thread, and only if it matches this one. That does not approve the merge."
            case "unverified": return "Approving needs a Slack approver. Verify first: the harness posts a challenge in the run's Slack thread for you to confirm."
            default: return "Merge approval is decided in Slack. This app can only stop the run."
            }
        }
        if canDecideHere {
            switch kind {
            case .deploy, .rounds: return "Decided by an approver in Slack. This app can only stop the run."
            default: return "You can decide this here, in Slack or in the web console. The harness records the decision."
            }
        }
        switch kind {
        case .merge, .deploy, .rounds: return "Decided by an approver in Slack. This app cannot approve it."
        case .question: return "Answer by replying in its thread."
        case .recovery: return "Decided in Slack or the web console. This app cannot retry, skip or stop a run."
        case .blocked:
            return dismissTaskId == nil ? "Reply in its thread to carry on, or resolve it in Slack."
                : "Reply in its thread to carry on. If it no longer matters, dismiss it: the harness marks it abandoned and stops counting it."
        }
    }
}

public enum Attention {
    static func httpsURL(_ text: String?) -> URL? {
        guard let text, let url = URL(string: text), url.scheme?.lowercased() == "https", url.host != nil else { return nil }
        return url
    }

    private static func kind(of run: WorkflowRun) -> DecisionCard.Kind {
        switch run.waiting?.kind {
        case "merge": return .merge
        case "deploy": return .deploy
        case "rounds": return .rounds
        case "info": return .question
        default: return .recovery
        }
    }

    private static func title(of run: WorkflowRun, _ kind: DecisionCard.Kind) -> String {
        switch kind {
        case .merge: return run.pr.map { "Approve merging pull request \($0.number)" } ?? "Approve the merge"
        case .deploy: return "Approve the deployment"
        case .rounds: return "Allow more review rounds, or stop"
        case .question: return "Answer a question"
        case .recovery: return "\(run.recovery?.stage ?? run.current) stopped: retry, skip or stop"
        case .blocked: return "Conversation stopped"
        }
    }

    private static func workName(of run: WorkflowRun) -> String {
        if let title = run.issueTitle ?? run.title, !title.isEmpty { return title }
        if let issue = run.issue, issue > 0 { return run.repo.isEmpty ? "Issue \(issue)" : "\(run.repo) issue \(issue)" }
        return run.repo.isEmpty ? "Run \(run.runId)" : run.repo
    }

    /// The cards for a project, the longest-waiting first. `details` are the runs' own pages, by run id, where they
    /// could be read; a run without one still gets a card, with less explanation.
    public static func cards(work: WorkOverview, workflows: WorkflowsOverview, details: [String: WorkflowRun] = [:]) -> [DecisionCard] {
        var cards: [DecisionCard] = []
        var coveredThreads: Set<String> = []
        for summary in workflows.runs where summary.needsPerson {
            let run = details[summary.runId] ?? summary
            let kind = kind(of: run)
            var revision: String?
            if let pr = run.pr {
                revision = "Pull request \(pr.number)" + (run.risk?.final.map { ", reviewed risk \($0) of 5" } ?? "")
            }
            cards.append(DecisionCard(
                id: "run:\(run.runId)", kind: kind, title: title(of: run, kind), work: workName(of: run),
                explanation: [run.guidance?.summary, run.reason].compactMap { $0?.isEmpty == false ? $0 : nil }.joined(separator: " ").nilIfEmpty,
                revision: revision, ways: run.guidance?.elsewhere ?? [], since: DisplayText.date(run.waiting?.since),
                threadKey: run.by?.threadKey, link: httpsURL(run.pr?.url), runId: run.runId,
                actions: RunAction.allCases.filter { action in
                    guard run.guidance?.actions.contains(action) == true else { return false }
                    return action != .restartFrom || !(run.guidance?.restartFrom.isEmpty ?? true)
                },
                verification: run.guidance?.mergeVerification, restartStages: run.guidance?.restartFrom ?? []))
            if let key = run.by?.threadKey { coveredThreads.insert(key) }
        }
        for job in work.jobs where job.status == "needs_decision" {
            cards.append(DecisionCard(
                id: "job:\(job.runId)", kind: .recovery, title: "\(job.currentPhase ?? job.job) stopped: it needs a decision", work: job.job,
                explanation: job.reason, revision: nil, ways: [], since: DisplayText.date(job.startedAt), threadKey: job.by?.threadKey, link: nil))
            if let key = job.by?.threadKey { coveredThreads.insert(key) }
        }
        for entry in work.blocked where !coveredThreads.contains(entry.threadKey) {
            cards.append(DecisionCard(
                id: "blocked:\(entry.threadKey)", kind: .blocked, title: "Conversation stopped", work: entry.threadKey == "main" ? "Main conversation" : "Thread",
                explanation: entry.reason.nilIfEmpty, revision: nil, ways: [], since: DisplayText.date(entry.since), threadKey: entry.threadKey, link: nil))
            coveredThreads.insert(entry.threadKey)
        }
        for task in work.active where task.status == "blocked" {
            if let key = task.threadKey, coveredThreads.contains(key) { continue }
            var card = DecisionCard(
                id: "task:\(task.id)", kind: .blocked, title: "Work is blocked", work: task.summary.nilIfEmpty ?? "Task",
                explanation: task.detail, revision: nil, ways: [], since: DisplayText.date(task.updatedAt), threadKey: task.threadKey, link: nil)
            if task.dismissable { card.dismissTaskId = task.id }
            cards.append(card)
        }
        // A scheduled job that blocks every run leaves one record per run. Show the newest and say how many came before.
        var newest: [String: Int] = [:]
        var folded: [DecisionCard] = []
        for card in cards.sorted(by: { ($0.since ?? .distantPast) > ($1.since ?? .distantPast) }) {
            guard card.id.hasPrefix("task:") else { folded.append(card); continue }
            if let index = newest[card.work] { folded[index].earlierIds.append(String(card.id.dropFirst("task:".count))) } else { newest[card.work] = folded.count; folded.append(card) }
        }
        cards = folded
        for index in cards.indices {
            cards[index].title = DisplayText.slack(cards[index].title)
            cards[index].work = DisplayText.slack(cards[index].work)
            cards[index].explanation = cards[index].explanation.map(DisplayText.slack)
        }
        return cards.sorted { ($0.since ?? .distantFuture, $0.id) < ($1.since ?? .distantFuture, $1.id) }
    }
}

private extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}

/// What is waiting on a person in one project. Reading it changes nothing in the harness.
@MainActor
@Observable
public final class ProjectAttention {
    public let channelId: String
    public private(set) var cards: [DecisionCard] = []
    public private(set) var loadedOnce = false
    /// Set when the last read failed. The last good cards stay on screen, marked as possibly out of date.
    public private(set) var error: HarnessError?

    /// Cards with an action on its way to the harness. A card takes one action at a time.
    public private(set) var acting: Set<String> = []
    /// What became of the last action, until dismissed or replaced.
    public private(set) var outcome: ActionOutcome?

    @ObservationIgnored private let api: HarnessAPI
    @ObservationIgnored private let verificationPoll: Duration
    @ObservationIgnored private var verificationWatch: Task<Void, Never>?
    @ObservationIgnored private var loading = false
    @ObservationIgnored private var again = false
    /// How many runs' own pages are read for their explanation. More than this still get cards, with less detail.
    static let detailLimit = 6

    public init(channelId: String, api: HarnessAPI, verificationPoll: Duration = .seconds(5)) {
        self.channelId = channelId; self.api = api; self.verificationPoll = verificationPoll
    }

    public struct ActionOutcome: Sendable, Equatable {
        public enum Result: Sendable, Equatable {
            case done
            /// The harness refused: the run moved on, someone else decided, or it is not allowed.
            case refused
            /// No answer came back. It may or may not have happened; the app does not send it again.
            case unknown
        }
        public var cardId: String
        public var threadKey: String?
        public var action: RunAction
        public var result: Result
        public var message: String
        /// Set when the action was dismissing a blocked record and not a run action.
        public var dismissal = false
        public var label: String { dismissal ? (result == .done ? "Dismissed" : "Dismiss") : action.label }
    }

    public func dismissOutcome() { outcome = nil }

    /// Carry out one action a person confirmed. It is sent once. Whatever comes back, the cards are read again, so
    /// what is on screen is what the harness says now and not what the app expects.
    ///
    /// A merge decision is for what the person confirmed: `card` is the card as it was when they asked, and its approval
    /// snapshot goes to the harness. If the card has since changed to another commit or wait, nothing is sent.
    public func perform(_ action: RunAction, on card: DecisionCard, text: String? = nil, stage: String? = nil) async {
        // Only what the harness offered for this card as last read, and never two at once on one card.
        guard let runId = card.runId, let current = cards.first(where: { $0.id == card.id }), current.actions.contains(action), !acting.contains(card.id) else { return }
        var body: [String: String] = [:]
        switch action {
        case .answer:
            guard let text = text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return }
            body["text"] = String(text.prefix(4000))
        case .restartFrom:
            guard let stage, current.restartStages.contains(stage) else { return }
            body["stage"] = stage
        case .approve, .decline:
            let confirmed = card.verification?.snapshot
            guard confirmed == current.verification?.snapshot, card.revision == current.revision else {
                outcome = ActionOutcome(cardId: card.id, threadKey: card.threadKey, action: action, result: .refused,
                    message: "This run moved on since you looked: it has a new reviewed commit or a new approval wait. Nothing was sent. Look at it again before deciding.")
                return
            }
            if let confirmed { body["snapshot"] = confirmed }
        default: break
        }
        acting.insert(card.id)
        defer { acting.remove(card.id) }
        var result = ActionOutcome(cardId: card.id, threadKey: card.threadKey, action: action, result: .done, message: "")
        do {
            result.message = try await api.workflowAction(channelId: channelId, runId: runId, action: action, body: body).message
        } catch let failure as HarnessError {
            if failure.isUncertain {
                result.result = .unknown
                result.message = "No answer came back, so this may or may not have happened. It was not sent again. The cards show what the harness says now."
            } else {
                result.result = .refused
                result.message = failure.userMessage
            }
        } catch { return }
        outcome = result
        await refresh()
        if action == .verifyApprover, result.result == .done { watchVerification(cardId: card.id) }
    }

    /// Retire a blocked record a person confirmed they no longer need, with the earlier records the card stood for when
    /// they confirmed. `card` is the card as confirmed: the records it names are the only ones sent, whatever has arrived since.
    /// Sent once, like every action; the cards are read again whatever comes back.
    public func dismiss(_ card: DecisionCard) async {
        guard let current = cards.first(where: { $0.id == card.id }), let taskId = card.dismissTaskId, current.dismissTaskId == taskId, !acting.contains(card.id) else { return }
        acting.insert(card.id)
        defer { acting.remove(card.id) }
        var result = ActionOutcome(cardId: card.id, threadKey: card.threadKey, action: .abort, result: .done, message: "", dismissal: true)
        do {
            let said = try await api.dismissTask(channelId: channelId, taskId: taskId, alike: card.earlierIds).message
            result.message = said == "Dismissed." ? "The harness no longer counts it as waiting on you." : said
        } catch let failure as HarnessError {
            if failure.isUncertain {
                result.result = .unknown
                result.message = "No answer came back, so this may or may not have happened. It was not sent again. The cards show what the harness says now."
            } else {
                result.result = .refused
                result.message = failure.userMessage
            }
        } catch { return }
        outcome = result
        await refresh()
    }

    /// After asking for verification, look again a bounded number of times so the card notices the Slack confirmation.
    /// Reads only; it stops when the card is no longer pending, and after two minutes regardless.
    private func watchVerification(cardId: String) {
        verificationWatch?.cancel()
        verificationWatch = Task { [weak self, verificationPoll] in
            for _ in 0..<24 {
                try? await Task.sleep(for: verificationPoll)
                guard !Task.isCancelled, let self else { return }
                guard self.cards.first(where: { $0.id == cardId })?.verification?.state == "pending" else { return }
                await self.refresh()
            }
        }
    }

    public func cards(forThread key: String) -> [DecisionCard] { cards.filter { $0.threadKey == key } }

    /// Read again. Calls that arrive while one is running are folded into one more read afterwards.
    public func refresh() async {
        if loading { again = true; return }
        loading = true
        defer { loading = false }
        repeat {
            again = false
            await load()
        } while again
    }

    private func load() async {
        do {
            let work = try await api.workOverview(channelId: channelId)
            // A harness without workflows, or a channel that has none, is not an error.
            let workflows = (try? await api.workflows(channelId: channelId)) ?? WorkflowsOverview()
            var details: [String: WorkflowRun] = [:]
            for run in workflows.runs.filter(\.needsPerson).prefix(Self.detailLimit) {
                if let page = try? await api.workflowRun(channelId: channelId, runId: run.runId) { details[run.runId] = page.run }
            }
            cards = Attention.cards(work: work, workflows: workflows, details: details)
            error = nil
        } catch let failure as HarnessError { error = failure
        } catch {}
        loadedOnce = true
    }
}
