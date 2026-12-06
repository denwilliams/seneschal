import Foundation
import Observation

/// Shared, read-only workflow presentation. Task steps retain their parent-review model; factory stages retain gates.
public struct WorkflowRun: Decodable, Sendable, Hashable, Identifiable {
    public struct Waiting: Decodable, Sendable, Hashable { public var kind: String; public var since: String? }
    public struct PullRequest: Decodable, Sendable, Hashable { public var number: Int; public var url: String?; public var merged: Bool? }
    public struct Origin: Decodable, Sendable, Hashable { public var threadKey: String? }
    public struct WorkItem: Decodable, Sendable, Hashable { public var key: String; public var url: String? }
    public struct Recovery: Decodable, Sendable, Hashable {
        public var stage: String; public var attempt: Int?; public var ended: Bool?; public var answers: [String]?; public var restartFrom: [String]?
    }
    public struct MergeVerification: Decodable, Sendable, Hashable {
        public var state: String
        public var challenge: String?
        public var snapshot: String?
        public init(state: String, challenge: String? = nil, snapshot: String? = nil) { self.state = state; self.challenge = challenge; self.snapshot = snapshot }
    }
    public struct Guidance: Decodable, Sendable, Hashable {
        public var summary: String
        public var elsewhere: [String]
        public var actions: [RunAction]
        public var mergeVerification: MergeVerification?
        public var restartFrom: [String]
        enum CodingKeys: String, CodingKey { case summary, elsewhere, actions, mergeVerification, restartFrom }
        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            summary = try c.decodeIfPresent(String.self, forKey: .summary) ?? ""
            elsewhere = try c.decodeIfPresent([String].self, forKey: .elsewhere) ?? []
            actions = try (c.decodeIfPresent([String].self, forKey: .actions) ?? []).compactMap(RunAction.init(rawValue:))
            mergeVerification = try c.decodeIfPresent(MergeVerification.self, forKey: .mergeVerification)
            restartFrom = try c.decodeIfPresent([String].self, forKey: .restartFrom) ?? []
        }
    }
    public struct Risk: Decodable, Sendable, Hashable { public var final: Int?; public var reason: String? }
    public struct MergeRule: Decodable, Sendable, Hashable { public var autoMergeMaxRisk: Int; public var method: String }
    public struct Progress: Decodable, Sendable, Hashable {
        public struct Activity: Decodable, Sendable, Hashable { public var stage: String; public var attempt: Int; public var at: String }
        public struct Entry: Decodable, Sendable, Hashable, Identifiable {
            public var sequence: Int; public var at: String; public var stage: String; public var attempt: Int
            public var agent: String?; public var text: String?; public var important: Bool
            public var id: Int { sequence }
        }
        public var firstSequence: Int; public var lastSequence: Int; public var truncated: Bool
        public var deliveryUncertain: Bool?; public var lastActivity: Activity?; public var entries: [Entry]
    }
    public var progress: Progress?
    public struct TaskActivity: Decodable, Sendable, Hashable {
        public var state: String; public var summary: String; public var lastAt: String?; public var diagnostic: String?
    }
    public struct Attempt: Decodable, Sendable, Hashable {
        public var entry: Int; public var role: String; public var status: String
        public var verdict: String?; public var summary: String?; public var reask: Bool?
        public var startedAt: String?; public var endedAt: String?; public var runKey: String?
    }
    public struct Stage: Decodable, Sendable, Hashable {
        public struct Result: Decodable, Sendable, Hashable {
            public var available: Bool; public var summary: String?; public var truncated: Bool?; public var feedback: String?
        }
        public var name: String; public var kind: String; public var role: String?; public var status: String
        public var taskStatus: String?; public var entries: Int?; public var attempts: [Attempt]; public var result: Result?
        enum CodingKeys: String, CodingKey { case name, kind, role, status, taskStatus, entries, attempts, result }
        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            name = try c.decode(String.self, forKey: .name); kind = try c.decode(String.self, forKey: .kind)
            status = try c.decode(String.self, forKey: .status); role = try c.decodeIfPresent(String.self, forKey: .role)
            taskStatus = try c.decodeIfPresent(String.self, forKey: .taskStatus); entries = try c.decodeIfPresent(Int.self, forKey: .entries)
            attempts = try c.decodeIfPresent([Attempt].self, forKey: .attempts) ?? []
            result = try c.decodeIfPresent(Result.self, forKey: .result)
        }
    }

    public var runId: String
    public var kind: String?
    public var title: String?
    public var repo: String
    public var issue: Int?
    public var issueTitle: String?
    public var issueUrl: String?
    public var workItem: WorkItem?
    public var status: String
    public var current: String
    public var waiting: Waiting?
    public var pr: PullRequest?
    public var by: Origin?
    public var recovery: Recovery?
    public var guidance: Guidance?
    public var reason: String?
    public var risk: Risk?
    public var stages: [Stage]
    public var startedAt: String?
    public var endedAt: String?
    public var taskActivity: TaskActivity?
    public var mergeRule: MergeRule?
    public var id: String { runId }

    enum CodingKeys: String, CodingKey {
        case runId, kind, title, repo, issue, issueTitle, issueUrl, workItem, status, current, waiting, pr, by, recovery, guidance, reason, risk
        case stages, startedAt, endedAt, taskActivity, mergeRule, progress
    }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        runId = try c.decode(String.self, forKey: .runId)
        kind = try c.decodeIfPresent(String.self, forKey: .kind); title = try c.decodeIfPresent(String.self, forKey: .title)
        repo = try c.decodeIfPresent(String.self, forKey: .repo) ?? ""; issue = try c.decodeIfPresent(Int.self, forKey: .issue)
        issueTitle = try c.decodeIfPresent(String.self, forKey: .issueTitle); issueUrl = try c.decodeIfPresent(String.self, forKey: .issueUrl)
        workItem = try c.decodeIfPresent(WorkItem.self, forKey: .workItem)
        status = try c.decodeIfPresent(String.self, forKey: .status) ?? "unknown"; current = try c.decodeIfPresent(String.self, forKey: .current) ?? ""
        waiting = try c.decodeIfPresent(Waiting.self, forKey: .waiting); pr = try c.decodeIfPresent(PullRequest.self, forKey: .pr)
        by = try c.decodeIfPresent(Origin.self, forKey: .by); recovery = try c.decodeIfPresent(Recovery.self, forKey: .recovery)
        guidance = try c.decodeIfPresent(Guidance.self, forKey: .guidance); reason = try c.decodeIfPresent(String.self, forKey: .reason)
        risk = try c.decodeIfPresent(Risk.self, forKey: .risk); stages = try c.decodeIfPresent([Stage].self, forKey: .stages) ?? []
        startedAt = try c.decodeIfPresent(String.self, forKey: .startedAt); endedAt = try c.decodeIfPresent(String.self, forKey: .endedAt)
        progress = try c.decodeIfPresent(Progress.self, forKey: .progress)
        taskActivity = try c.decodeIfPresent(TaskActivity.self, forKey: .taskActivity); mergeRule = try c.decodeIfPresent(MergeRule.self, forKey: .mergeRule)
    }

    public var isTask: Bool { kind == "task" }
    public var typeLabel: String { isTask ? "Custom workflow" : "Software factory" }
    public var needsPerson: Bool { status == "waiting" || status == "needs_decision" }
    public var displayTitle: String {
        if let title = issueTitle ?? title, !title.isEmpty { return DisplayText.slack(title) }
        if let key = workItem?.key { return key }
        if let issue, issue > 0 { return "\(repo) issue \(issue)" }
        return "Run \(runId)"
    }
    public var statusLabel: String { status.replacingOccurrences(of: "_", with: " ") }
    public var attentionLabel: String? {
        guard needsPerson else { return nil }
        return isTask ? "Parent review required" : "Needs you"
    }
    public var issueLink: URL? { Attention.httpsURL(workItem?.url ?? issueUrl) }
    public var prLink: URL? { Attention.httpsURL(pr?.url) }
}

public struct WorkflowsOverview: Decodable, Sendable {
    public var channelId: String?
    public struct History: Decodable, Sendable { public var limit: Int; public var mayHaveMore: Bool }
    public var runs: [WorkflowRun]
    public var availability: String?
    public var problems: [String]
    public var history: History?
    enum CodingKeys: String, CodingKey { case channelId, runs, availability, problems, history }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        channelId = try c.decodeIfPresent(String.self, forKey: .channelId)
        // An invalid run must be a decoding error, never a successful empty list.
        runs = try c.decode([WorkflowRun].self, forKey: .runs)
        availability = try c.decodeIfPresent(String.self, forKey: .availability)
        problems = try c.decodeIfPresent([String].self, forKey: .problems) ?? []
        history = try c.decodeIfPresent(History.self, forKey: .history)
    }
    public init(runs: [WorkflowRun] = []) { self.runs = runs; problems = [] }
    public var availabilityMessage: String? {
        if problems.contains("runtime_closed") { return "This project's workflow runtime is not open in the harness." }
        if availability == "unavailable" { return "Workflow stores could not be read. Try refreshing." }
        if availability == "partial" { return "Some workflow stores could not be read. This list is incomplete." }
        return nil
    }
    public var historyMessage: String {
        guard let history else { return "The harness returns a bounded list, not complete history. Runtime availability is not reported by older harnesses." }
        return "Up to \(history.limit) runs from server history."
            + (history.mayHaveMore ? " Older runs may be omitted." : " This is not a complete history index.")
    }
}

public struct WorkflowRunPage: Decodable, Sendable { public var channelId: String?; public var run: WorkflowRun }

/// One project's run browser. Polls independently of conversation nodes/events, including newly discovered and finished runs.
@MainActor @Observable
public final class ProjectWorkflows {
    public let channelId: String
    public private(set) var overview: WorkflowsOverview?
    public private(set) var error: HarnessError?
    public private(set) var loading = false
    public private(set) var selectedRunId: String?
    public private(set) var detail: WorkflowRun?
    public private(set) var detailError: HarnessError?
    public private(set) var detailLoading = false
    @ObservationIgnored private let api: HarnessAPI
    @ObservationIgnored private let pollInterval: Duration
    @ObservationIgnored private var followTask: Task<Void, Never>?
    @ObservationIgnored private var readTask: Task<Void, Never>?
    @ObservationIgnored private var detailTask: Task<Void, Never>?
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var detailGeneration = 0

    public init(channelId: String, api: HarnessAPI, pollInterval: Duration = .seconds(3)) {
        self.channelId = channelId; self.api = api; self.pollInterval = pollInterval
    }
    public var runs: [WorkflowRun] { overview?.runs ?? [] }

    @ObservationIgnored private var invalidated = false
    public func invalidate() {
        invalidated = true; stop()
        overview = nil; detail = nil; selectedRunId = nil; error = nil; detailError = nil
    }
    public func start() {
        guard !invalidated else { return }
        guard followTask == nil else { return }
        followTask = Task { [weak self, pollInterval] in
            while !Task.isCancelled {
                guard let self else { return }
                await self.refresh()
                do { try await Task.sleep(for: pollInterval) } catch { return }
            }
        }
    }
    public func stop() {
        generation += 1; detailGeneration += 1
        followTask?.cancel(); followTask = nil
        readTask?.cancel(); readTask = nil
        detailTask?.cancel(); detailTask = nil
        loading = false; detailLoading = false
    }

    /// Concurrent manual/poll refreshes share one read, rather than creating duplicate rows or overlapping polls.
    public func refresh() async {
        guard !invalidated, !Task.isCancelled else { return }
        if let readTask { await readTask.value; return }
        let token = generation
        loading = true
        let task = Task { [weak self] in
            guard let self, !Task.isCancelled, token == generation else { return }
            do {
                var page = try await api.workflows(channelId: channelId)
                guard page.channelId == nil || page.channelId == channelId else { throw HarnessError.decoding("Mismatched project identity.") }
                guard !Task.isCancelled, token == generation else { return }
                var ids: Set<String> = []
                page.runs = page.runs.filter { ids.insert($0.runId).inserted }
                overview = page; error = nil
            } catch {
                guard !Task.isCancelled, token == generation else { return }
                self.error = (error as? HarnessError) ?? .decoding(String(describing: error))
            }
            guard !Task.isCancelled, token == generation else { return }
            await refreshDetail()
        }
        readTask = task
        await task.value
        guard token == generation else { return }
        readTask = nil; loading = false
    }

    /// Also accepts a known older run id: list history has no paging API. This is a GET, never a workflow start/retry.
    public func select(runId: String?) {
        guard !invalidated else { return }
        detailGeneration += 1; detailTask?.cancel()
        selectedRunId = runId; detail = nil; detailError = nil; detailLoading = false
        guard runId != nil else { return }
        detailTask = Task { [weak self] in
            guard let self else { return }
            await self.refreshDetail()
        }
    }
    public func refreshDetail() async {
        guard !Task.isCancelled, let id = selectedRunId else { return }
        detailGeneration += 1
        let token = detailGeneration
        detailLoading = true
        defer { if token == detailGeneration { detailLoading = false } }
        do {
            let page = try await api.workflowRun(channelId: channelId, runId: id)
            guard !Task.isCancelled, token == detailGeneration, selectedRunId == id else { return }
            guard (page.channelId == nil || page.channelId == channelId), page.run.runId == id else { throw HarnessError.decoding("Mismatched workflow run identity.") }
            detail = page.run; detailError = nil
        } catch {
            guard !Task.isCancelled, token == detailGeneration, selectedRunId == id else { return }
            detailError = (error as? HarnessError) ?? .decoding(String(describing: error))
        }
    }
}
