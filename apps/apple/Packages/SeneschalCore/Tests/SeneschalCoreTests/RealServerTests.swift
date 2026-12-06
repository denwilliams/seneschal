import XCTest
@testable import SeneschalCore

/// Runs the real client against a real harness web server. Opt-in, because it needs one listening:
///
///   node --experimental-strip-types src/console2/dev-server.ts 4020      (the real server over a fixture harness)
///   SENESCHAL_TEST_SERVER=http://127.0.0.1:4020 swift test --filter RealServerTests
///
/// It only reads, plus one POST that today's harness must refuse.
@MainActor
final class RealServerTests: XCTestCase {
    private func api() throws -> HTTPHarnessAPI {
        guard let text = ProcessInfo.processInfo.environment["SENESCHAL_TEST_SERVER"], let url = HarnessEndpoint.parse(text) else {
            throw XCTSkip("Set SENESCHAL_TEST_SERVER to run against a real harness web server.")
        }
        return HTTPHarnessAPI(endpoint: HarnessEndpoint(baseURL: url))
    }

    func testReadsProjectsAndAMainConversation() async throws {
        let api = try api()
        let tree = try await api.tree()
        let project = try XCTUnwrap(tree.channels.first { $0.live && !$0.isDm }, "the server lists no readable project")
        XCTAssertTrue(project.nodes.contains { $0.kind == .main })
        let page = try await api.transcript(channelId: project.id, threadKey: "main", before: nil, limit: 2)
        XCTAssertTrue(page.available)
        XCTAssertLessThanOrEqual(Set(page.entries.map(\.entryId)).count, 2)
        if let cursor = page.nextBefore {
            let older = try await api.transcript(channelId: project.id, threadKey: "main", before: cursor, limit: 2)
            XCTAssertTrue(older.entries.allSatisfy { $0.entryId < cursor }, "an older page never overlaps the one before it")
        }
    }

    func testReadsContextWorkspaceAndSchedules() async throws {
        let api = try api()
        let channels = try await api.tree().channels
        let project = try XCTUnwrap(channels.first { $0.live && !$0.isDm })
        let base = try XCTUnwrap(HarnessEndpoint.parse(ProcessInfo.processInfo.environment["SENESCHAL_TEST_SERVER"] ?? ""))
        let surfaces = ProjectSurfaces(channelId: project.id, api: api, baseURL: base)
        await surfaces.loadContext()
        await surfaces.loadScheduled()
        await surfaces.loadWorkspace()
        XCTAssertNotNil(surfaces.memory.value, "\(String(describing: surfaces.memory.error))")
        XCTAssertNotNil(surfaces.capabilities.value, "\(String(describing: surfaces.capabilities.error))")
        XCTAssertNotNil(surfaces.scheduled.value, "\(String(describing: surfaces.scheduled.error))")
        XCTAssertNotNil(surfaces.published.value, "\(String(describing: surfaces.published.error))")
        XCTAssertNotNil(surfaces.workspaceState.value, "\(String(describing: surfaces.workspaceState.error))")
        if let folder = surfaces.workspaceEntries.first(where: \.isDirectory) {
            await surfaces.openFolder(folder)
            XCTAssertEqual(surfaces.workspacePath, folder.name)
        }
        // A traversal path is the server's to refuse; the client reports it and keeps its place.
        let before = surfaces.workspacePath
        await surfaces.openWorkspace(path: "../outside")
        XCTAssertNotNil(surfaces.workspaceState.error)
        XCTAssertEqual(surfaces.workspacePath, before)
    }

    @MainActor
    func testWhatNeedsAPersonIsReadFromTheRealTasksAndWorkflowRoutes() async throws {
        let api = try api()
        let tree = try await api.tree()
        let project = try XCTUnwrap(tree.channels.first { $0.live && !$0.isDm })
        let work = try await api.workOverview(channelId: project.id)
        let workflows = try await api.workflows(channelId: project.id)
        let attention = ProjectAttention(channelId: project.id, api: api)
        await attention.refresh()
        XCTAssertNil(attention.error)
        let parked = workflows.runs.filter(\.needsPerson)
        XCTAssertEqual(attention.cards.filter { $0.id.hasPrefix("run:") }.count, parked.count, "one card per run parked on a person")
        for entry in work.blocked { XCTAssertTrue(attention.cards.contains { $0.threadKey == entry.threadKey }, "a blocked conversation is explained") }
        if let run = parked.first {
            let page = try await api.workflowRun(channelId: project.id, runId: run.runId)
            XCTAssertEqual(page.run.runId, run.runId)
            let card = try XCTUnwrap(attention.cards.first { $0.id == "run:\(run.runId)" })
            if let summary = page.run.guidance?.summary, !summary.isEmpty { XCTAssertTrue(card.explanation?.contains(summary) == true) }
        }
    }

    func testTodaysHarnessIsReadOnlyAndRefusesAMessage() async throws {
        let api = try api()
        let caps = try await api.capabilities()
        try XCTSkipIf(caps.features.sendMessage, "this harness accepts messages; the refusal case does not apply")
        let channels = try await api.tree().channels
        let project = try XCTUnwrap(channels.first { $0.live && !$0.isDm })
        do {
            _ = try await api.send(channelId: project.id, threadKey: "main", text: "must not be admitted", idempotencyKey: UUID().uuidString)
            XCTFail("a read-only harness admitted a message")
        } catch let error as HarnessError {
            // A harness with the companion route turned off refuses with its reason; an older one has no such route.
            switch error {
            case .unsupported, .notFound: break
            default: XCTFail("expected a refusal that says the harness takes no messages, got \(error)")
            }
            XCTAssertNotNil(caps.reason ?? (error == .unsupported ? "older harness" : nil), "the app is told why it is read only")
        }
    }

    func testTheEventStreamOpensAndAnUnknownProjectIsRefused() async throws {
        let api = try api()
        let channels = try await api.tree().channels
        let project = try XCTUnwrap(channels.first { $0.live && !$0.isDm })
        var first: ConsoleEvent?
        for try await event in api.events(channelId: project.id, threadKey: "main") { first = event; break }
        XCTAssertEqual(first?.type, .hello)
        do {
            for try await _ in api.events(channelId: "CNOSUCHCHANNEL", threadKey: "main") { XCTFail("an unknown project produced events") }
            XCTFail("the stream for an unknown project ended without an error")
        } catch let error as HarnessError { XCTAssertEqual(error, .notFound("")) }
    }

    func testTheAppModelFollowsARealConversation() async throws {
        let api = try api()
        let app = AppModel(settings: InMemorySettings(), pollInterval: nil, makeAPI: { _ in api })
        await app.connect(to: api.endpoint.baseURL.absoluteString)
        XCTAssertEqual(app.phase, .connected)
        XCTAssertFalse(app.canSend)
        let main = try XCTUnwrap(app.mainConversation)
        await waitUntil("live and loaded", timeout: 10) { main.connection == .live && main.state.loadedOnce }
        XCTAssertFalse(main.state.entries.isEmpty)
        app.disconnect()
    }
}
