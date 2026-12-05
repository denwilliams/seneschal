import Foundation
import Observation

// What in a project is waiting on a person, read from the routes the web console already has (`/tasks`, `/workflows`).
// The app explains each one and says where it is decided. It decides nothing itself: approvals, retries and aborts keep
// their existing paths, so nothing here can start, repeat or cancel work.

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
    enum CodingKeys: String, CodingKey { case id, summary, kind, status, threadKey, updatedAt, detail }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        summary = c.value(.summary, or: ""); kind = c.value(.kind, or: ""); status = c.value(.status, or: "")
        threadKey = c.optional(.threadKey); updatedAt = c.optional(.updatedAt); detail = c.optional(.detail)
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
    public struct Guidance: Decodable, Sendable, Hashable {
        public var summary: String
        public var elsewhere: [String]
        enum CodingKeys: String, CodingKey { case summary, elsewhere }
        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            summary = c.value(.summary, or: ""); elsewhere = c.value(.elsewhere, or: [])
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

    /// Whether replying in the thread is how this one is answered.
    public var answeredByReply: Bool { kind == .question }

    /// Where the decision is made. The app never makes it.
    public var whereDecided: String {
        switch kind {
        case .merge, .deploy, .rounds: return "Decided by an approver in Slack. This app cannot approve it."
        case .question: return "Answer by replying in its thread."
        case .recovery: return "Decided in Slack or the web console. This app cannot retry, skip or stop a run."
        case .blocked: return "Reply in its thread to carry on, or resolve it in Slack."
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
                threadKey: run.by?.threadKey, link: httpsURL(run.pr?.url)))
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
            cards.append(DecisionCard(
                id: "task:\(task.id)", kind: .blocked, title: "Work is blocked", work: task.summary.nilIfEmpty ?? "Task",
                explanation: task.detail, revision: nil, ways: [], since: DisplayText.date(task.updatedAt), threadKey: task.threadKey, link: nil))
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

    @ObservationIgnored private let api: HarnessAPI
    @ObservationIgnored private var loading = false
    @ObservationIgnored private var again = false
    /// How many runs' own pages are read for their explanation. More than this still get cards, with less detail.
    static let detailLimit = 6

    public init(channelId: String, api: HarnessAPI) { self.channelId = channelId; self.api = api }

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
