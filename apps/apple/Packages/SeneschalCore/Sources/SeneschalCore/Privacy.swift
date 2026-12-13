import Foundation

/// Memory-only session boundary. Late replies cannot repopulate a signed-out/revoked view.
@MainActor final class PrivacySession {
    private var active = true
    private var revision = 0
    private var revokedChannels: Set<String> = []
    private let onFailure: (String?, HarnessError) -> Void
    init(onFailure: @escaping (String?, HarnessError) -> Void) { self.onFailure = onFailure }
    func invalidate() { active = false; revision += 1 }
    func revoke(_ channel: String) { revokedChannels.insert(channel); revision += 1 }
    func restore(_ channels: Set<String>) {
        if !revokedChannels.isDisjoint(with: channels) { revokedChannels.subtract(channels); revision += 1 }
    }
    func read<T: Sendable>(_ channel: String?, _ work: @Sendable () async throws -> T) async throws -> T {
        guard active, channel.map({ !revokedChannels.contains($0) }) ?? true else { throw CancellationError() }
        let token = revision
        do {
            let result = try await work()
            guard active, token == revision, !Task.isCancelled else { throw CancellationError() }
            return result
        } catch is CancellationError { throw CancellationError()
        } catch {
            // URLSession may wrap caller cancellation as a transport error.
            // Navigating/stopping a view is not evidence of lost authorization.
            guard active, token == revision, !Task.isCancelled else { throw CancellationError() }
            let failure = (error as? HarnessError) ?? .transport(error.localizedDescription)
            // A refusal discards sensitive state at once. A read that got no answer (a dropped connection, a timeout, a
            // server error) is not evidence of lost access: the caller shows the error and tries again, and `AppModel`
            // bounds how long content may stay on screen without the harness confirming access.
            if failure.isRefusal { revision += 1; onFailure(channel, failure) }
            throw failure
        }
    }
}

struct PrivacyAPI: HarnessAPI {
    let base: HarnessAPI
    let session: PrivacySession
    func renameThread(channelId: String, threadKey: String, title: String, revision: Int) async throws -> ThreadTitle {
        try await session.read(channelId) { try await base.renameThread(channelId: channelId, threadKey: threadKey, title: title, revision: revision) }
    }
    func tree() async throws -> TreeResponse {
        try await session.read(nil) { try await base.tree() }
    }
    func capabilities() async throws -> Capabilities {
        try await session.read(nil) { try await base.capabilities() }
    }
    func transcript(channelId: String, threadKey: String, before: Int?, limit: Int?) async throws -> TranscriptResponse {
        try await session.read(channelId) { try await base.transcript(channelId: channelId, threadKey: threadKey, before: before, limit: limit) }
    }
    func send(channelId: String, threadKey: String, text: String, idempotencyKey: String) async throws -> SendReceipt {
        try await session.read(channelId) { try await base.send(channelId: channelId, threadKey: threadKey, text: text, idempotencyKey: idempotencyKey) }
    }
    func memory(channelId: String) async throws -> MemoryResponse {
        try await session.read(channelId) { try await base.memory(channelId: channelId) }
    }
    func capabilitiesOverview(channelId: String) async throws -> CapabilitiesOverview {
        try await session.read(channelId) { try await base.capabilitiesOverview(channelId: channelId) }
    }
    func scheduled(channelId: String) async throws -> ScheduledOverview {
        try await session.read(channelId) { try await base.scheduled(channelId: channelId) }
    }
    func workspace(channelId: String, path: String, offset: Int) async throws -> WorkspaceListing {
        try await session.read(channelId) { try await base.workspace(channelId: channelId, path: path, offset: offset) }
    }
    func publishedFiles(channelId: String) async throws -> PublishedFiles {
        try await session.read(channelId) { try await base.publishedFiles(channelId: channelId) }
    }
    func workOverview(channelId: String) async throws -> WorkOverview {
        try await session.read(channelId) { try await base.workOverview(channelId: channelId) }
    }
    func workflows(channelId: String) async throws -> WorkflowsOverview {
        try await session.read(channelId) { try await base.workflows(channelId: channelId) }
    }
    func workflowRun(channelId: String, runId: String) async throws -> WorkflowRunPage {
        try await session.read(channelId) { try await base.workflowRun(channelId: channelId, runId: runId) }
    }
    func workflowAction(channelId: String, runId: String, action: RunAction, body: [String: String]) async throws -> ActionReceipt {
        try await session.read(channelId) { try await base.workflowAction(channelId: channelId, runId: runId, action: action, body: body) }
    }
    func dismissTask(channelId: String, taskId: String, alike: [String]) async throws -> ActionReceipt {
        try await session.read(channelId) { try await base.dismissTask(channelId: channelId, taskId: taskId, alike: alike) }
    }
    func events(channelId: String, threadKey: String) -> AsyncThrowingStream<ConsoleEvent, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    for try await event in base.events(channelId: channelId, threadKey: threadKey) {
                        let checked = try await session.read(channelId) { event }
                        continuation.yield(checked)
                    }
                    // The harness ends every stream after a minute by design; the reconnect verifies access again.
                    continuation.finish()
                } catch is CancellationError { continuation.finish()
                } catch {
                    _ = try? await session.read(channelId) { () async throws -> Bool in throw error }
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }
}
