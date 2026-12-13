import Foundation
import XCTest
@testable import SeneschalCore

/// A scripted harness. Everything the app would ask a server is answered from here, and every request is recorded.
final class StubAPI: HarnessAPI, @unchecked Sendable {
    private let lock = NSLock()
    private var _entries: [TranscriptEntry] = []
    private var _running = false
    private var _streams: [AsyncThrowingStream<ConsoleEvent, Error>.Continuation] = []
    private var _eventsOpened = 0
    private var _transcriptReads = 0
    private var _sendAttempts: [(key: String, text: String)] = []
    private var _admitted: [String: String] = [:]
    private var _tree = TreeResponse(generatedAt: "2026-01-01T00:00:00Z", harnessName: "test", channels: [])
    private var _treeReads = 0

    var capabilitiesResult: Result<Capabilities, HarnessError> = .success(Capabilities(apiVersion: 1, features: .init(sendMessage: true)))
    var transcriptError: HarnessError?
    var transcriptTitle: ThreadTitle?
    var transcriptCanRename: Bool?
    /// Set before the first read to suspend selected responses after capturing their page.
    var beforeTranscriptReturns: (@Sendable (_ read: Int) async -> Void)?
    /// Called for each send attempt, before the stub admits it. Throw to fail the attempt.
    var onSend: (@Sendable (_ attempt: Int, _ key: String) throws -> Void)?
    /// When true the stub admits the message and then throws: the request reached the server, the answer was lost.
    var loseAnswerForAttempts: Set<Int> = []
    var sendHello = true
    var pageSize = 100

    func locked<T>(_ body: () -> T) -> T { lock.lock(); defer { lock.unlock() }; return body() }

    var entries: [TranscriptEntry] {
        get { locked { _entries } }
        set { locked { _entries = newValue } }
    }
    var running: Bool {
        get { locked { _running } }
        set { locked { _running = newValue } }
    }
    var treeValue: TreeResponse {
        get { locked { _tree } }
        set { locked { _tree = newValue } }
    }
    var eventsOpened: Int { locked { _eventsOpened } }
    var transcriptReads: Int { locked { _transcriptReads } }
    var treeReads: Int { locked { _treeReads } }
    var sendAttempts: [(key: String, text: String)] { locked { _sendAttempts } }
    /// Messages the server admitted, by idempotency key. A key can be admitted once.
    var admitted: [String: String] { locked { _admitted } }

    func emit(_ event: ConsoleEvent) { locked { _streams.last }?.yield(event) }
    func emit(_ live: ThreadLiveEvent) { emit(ConsoleEvent(type: .thread, event: live)) }
    func dropStream(error: Error? = nil) {
        let stream = locked { _streams.popLast() }
        if let error { stream?.finish(throwing: error) } else { stream?.finish() }
    }

    /// When set, reading the project list fails with it.
    var treeError: HarnessError?
    func tree() async throws -> TreeResponse {
        let (tree, error) = locked { _treeReads += 1; return (_tree, treeError) }
        if let error { throw error }
        return tree
    }

    func transcript(channelId: String, threadKey: String, before: Int?, limit: Int?) async throws -> TranscriptResponse {
        let (read, response): (Int, Result<TranscriptResponse, HarnessError>) = locked {
            _transcriptReads += 1
            if let transcriptError { return (_transcriptReads, .failure(transcriptError)) }
            let eligible = before.map { cursor in _entries.filter { $0.entryId < cursor } } ?? _entries
            let page = Array(eligible.suffix(pageSize))
            let more = eligible.count > page.count
            let result = TranscriptResponse(channelId: channelId, threadKey: threadKey, running: _running, entries: page, nextBefore: more ? page.first?.entryId : nil, title: transcriptTitle, canRename: transcriptCanRename)
            return (_transcriptReads, .success(result))
        }
        await beforeTranscriptReturns?(read)
        return try response.get()
    }

    struct RenameCall: Equatable { var channelId: String; var threadKey: String; var title: String; var revision: Int }
    private var _renames: [RenameCall] = []
    var renameCalls: [RenameCall] { locked { _renames } }
    var onRename: @Sendable (RenameCall) throws -> ThreadTitle = { _ in throw HarnessError.unsupported }
    func renameThread(channelId: String, threadKey: String, title: String, revision: Int) async throws -> ThreadTitle {
        let call = RenameCall(channelId: channelId, threadKey: threadKey, title: title, revision: revision)
        locked { _renames.append(call) }
        return try onRename(call)
    }

    func capabilities() async throws -> Capabilities { try capabilitiesResult.get() }

    func send(channelId: String, threadKey: String, text: String, idempotencyKey: String) async throws -> SendReceipt {
        let attempt = locked { _sendAttempts.append((idempotencyKey, text)); return _sendAttempts.count }
        try onSend?(attempt, idempotencyKey)
        let duplicate: Bool = locked {
            if _admitted[idempotencyKey] != nil { return true }
            _admitted[idempotencyKey] = text
            let id = (_entries.last?.entryId ?? 0) + 1
            _entries.append(TranscriptEntry(key: String(id), id: id, role: .user, text: text, requestId: idempotencyKey))
            return false
        }
        if loseAnswerForAttempts.contains(attempt) { throw HarnessError.transport("The network connection was lost.") }
        return SendReceipt(requestId: idempotencyKey, status: duplicate ? .duplicate : .accepted, disposition: .started)
    }

    /// JSON the attention routes answer with, as the harness would. `nil` answers "unsupported".
    var workJSON: String? = #"{"active":[],"blocked":[],"jobs":[]}"#
    var workflowsJSON: String?
    var onWorkflows: (@Sendable (String) async throws -> WorkflowsOverview)?
    var onWorkflowRun: (@Sendable (String, String) async throws -> WorkflowRunPage)?
    var runPagesJSON: [String: String] = [:]
    private var _attentionReads: [String] = []
    var attentionReads: [String] { locked { _attentionReads } }

    private func decode<T: Decodable>(_ type: T.Type, _ json: String?, _ what: String) throws -> T {
        locked { _attentionReads.append(what) }
        guard let json else { throw HarnessError.unsupported }
        return try JSONDecoder().decode(T.self, from: Data(json.utf8))
    }
    func workOverview(channelId: String) async throws -> WorkOverview { try decode(WorkOverview.self, workJSON, "tasks") }
    func workflows(channelId: String) async throws -> WorkflowsOverview {
        if let onWorkflows { return try await onWorkflows(channelId) }
        return try decode(WorkflowsOverview.self, workflowsJSON, "workflows")
    }
    func workflowRun(channelId: String, runId: String) async throws -> WorkflowRunPage {
        if let onWorkflowRun { return try await onWorkflowRun(channelId, runId) }
        return try decode(WorkflowRunPage.self, locked { runPagesJSON[runId] }, "run:\(runId)")
    }

    struct ActionCall: Equatable { var runId: String; var action: RunAction; var body: [String: String] }
    private var _actions: [ActionCall] = []
    var actionCalls: [ActionCall] { locked { _actions } }
    /// What an action answers. Runs after the call is recorded, so it can also change what the next read returns.
    var onAction: @Sendable (ActionCall) throws -> ActionReceipt = { _ in ActionReceipt(message: "Done.") }
    func setRunPage(_ runId: String, _ json: String?) { locked { runPagesJSON[runId] = json } }
    func workflowAction(channelId: String, runId: String, action: RunAction, body: [String: String]) async throws -> ActionReceipt {
        let call = ActionCall(runId: runId, action: action, body: body)
        locked { _actions.append(call) }
        await Task.yield()
        return try onAction(call)
    }

    struct DismissCall: Equatable { var taskId: String; var alike: [String] }
    private var _dismissals: [DismissCall] = []
    var dismissCalls: [DismissCall] { locked { _dismissals } }
    var onDismiss: @Sendable (DismissCall) throws -> ActionReceipt = { _ in ActionReceipt(message: "Dismissed.") }
    func dismissTask(channelId: String, taskId: String, alike: [String]) async throws -> ActionReceipt {
        let call = DismissCall(taskId: taskId, alike: alike)
        locked { _dismissals.append(call) }
        await Task.yield()
        return try onDismiss(call)
    }

    func events(channelId: String, threadKey: String) -> AsyncThrowingStream<ConsoleEvent, Error> {
        AsyncThrowingStream { continuation in
            locked { _eventsOpened += 1; _streams.append(continuation) }
            if sendHello { continuation.yield(ConsoleEvent(type: .hello)) }
        }
    }
}

/// A clock a test moves by hand.
final class TestClock: @unchecked Sendable {
    private let lock = NSLock()
    private var value = Date(timeIntervalSince1970: 1_800_000_000)
    var now: Date { lock.lock(); defer { lock.unlock() }; return value }
    func advance(_ seconds: TimeInterval) { lock.lock(); value += seconds; lock.unlock() }
}

func entry(_ id: Int, _ role: EntryRole, _ text: String, key: String? = nil, tools: [ToolCallCard]? = nil, requestId: String? = nil) -> TranscriptEntry {
    TranscriptEntry(key: key ?? String(id), id: id, role: role, text: text, toolCalls: tools, requestId: requestId)
}

func page(_ entries: [TranscriptEntry], running: Bool = false, nextBefore: Int? = nil) -> TranscriptResponse {
    TranscriptResponse(channelId: "C1", threadKey: "main", running: running, entries: entries, nextBefore: nextBefore)
}

extension XCTestCase {
    /// Wait for the app's state to reach a condition. Fails with what was being waited for.
    @MainActor
    func waitUntil(_ what: String, timeout: TimeInterval = 3, file: StaticString = #filePath, line: UInt = #line, _ condition: @MainActor () -> Bool) async {
        let deadline = Date().addingTimeInterval(timeout)
        while !condition() {
            if Date() > deadline { XCTFail("Timed out waiting for: \(what)", file: file, line: line); return }
            try? await Task.sleep(for: .milliseconds(5))
        }
    }

    /// Let queued main-actor work run, to show that something did NOT happen.
    @MainActor
    func settle() async { for _ in 0..<5 { try? await Task.sleep(for: .milliseconds(10)) } }
}

struct StubTransport: HTTPTransport {
    final class Log: @unchecked Sendable {
        private let lock = NSLock()
        private var _requests: [URLRequest] = []
        var requests: [URLRequest] { lock.lock(); defer { lock.unlock() }; return _requests }
        func add(_ request: URLRequest) { lock.lock(); _requests.append(request); lock.unlock() }
    }
    let log = Log()
    var respond: @Sendable (URLRequest) -> (Int, String) = { _ in (200, "{}") }
    var headers: @Sendable (URLRequest) -> [String: String] = { _ in [:] }
    var streamLines: [String] = []

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        log.add(request)
        let (status, body) = respond(request)
        return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: headers(request))!)
    }

    func lines(for request: URLRequest) -> AsyncThrowingStream<String, Error> {
        log.add(request)
        let lines = streamLines
        return AsyncThrowingStream { continuation in
            for line in lines { continuation.yield(line) }
            continuation.finish()
        }
    }
}
