import XCTest
@testable import SeneschalCore

final class ThreadTitleWireTests: XCTestCase {
    func testCanonicalMetadataAndLegacyFallbackDecode() throws {
        let json = #"{"id":"1700.1","kind":"thread","label":"old date","state":"idle","title":{"text":"Garden timer repair","source":"auto","revision":7},"canRename":true}"#
        let node = try JSONDecoder().decode(TreeNode.self, from: Data(json.utf8))
        XCTAssertEqual(DisplayText.threadTitle(node), "Garden timer repair")
        XCTAssertEqual(node.title?.revision, 7)
        XCTAssertEqual(node.canRename, true)
        let legacy = try JSONDecoder().decode(TreeNode.self, from: Data(#"{"id":"1700000000.1","kind":"thread","label":"1700000000.1","state":"idle"}"#.utf8))
        XCTAssertNil(legacy.title); XCTAssertNil(legacy.canRename)
        XCTAssertTrue(DisplayText.threadTitle(legacy).hasPrefix("Thread from "))
    }

    func testRenameUsesAuthorizedPrefixedMetadataRouteAndCapturedRevision() async throws {
        var transport = StubTransport()
        transport.respond = { _ in (200, #"{"title":{"text":"Garden timer repair","source":"manual","revision":8}}"#) }
        let api = HTTPHarnessAPI(endpoint: HarnessEndpoint(baseURL: URL(string: "https://h/prefix")!, token: "synthetic"), transport: transport)
        let title = try await api.renameThread(channelId: "C1", threadKey: "1700.1", title: "Garden timer repair", revision: 7)
        XCTAssertEqual(title, ThreadTitle(text: "Garden timer repair", source: "manual", revision: 8))
        let request = try XCTUnwrap(transport.log.requests.first)
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url?.absoluteString, "https://h/prefix/console2/api/v1/channels/C1/threads/1700.1/title")
        XCTAssertEqual(request.value(forHTTPHeaderField: "x-console-action"), "1")
        XCTAssertEqual(request.value(forHTTPHeaderField: "cf-access-token"), "synthetic")
        let body = try JSONSerialization.jsonObject(with: request.httpBody!) as! [String: Any]
        XCTAssertEqual(body["title"] as? String, "Garden timer repair")
        XCTAssertEqual(body["revision"] as? Int, 7)
        XCTAssertEqual(body.count, 2)
    }

    func testOlderSnapshotMetadataAndRedaction() throws {
        let page = try JSONDecoder().decode(TranscriptResponse.self, from: Data(#"{"channelId":"C1","threadKey":"1700.1","kind":"thread","available":true,"redacted":false,"running":false,"entries":[],"title":{"text":"Older garden plan","source":"manual","revision":3},"canRename":true}"#.utf8))
        var state = ConversationState(); state.applyNewest(page)
        XCTAssertEqual(state.title?.text, "Older garden plan"); XCTAssertEqual(state.canRename, true)
        var hidden = page; hidden.redacted = true; state.applyNewest(hidden)
        XCTAssertNil(state.title); XCTAssertNil(state.canRename)
    }

    func testStaleAndForbiddenRenameErrorsAreNotRetried() async {
        for status in [403, 409] {
            var transport = StubTransport()
            transport.respond = { _ in (status, #"{"error":"Refresh the title"}"#) }
            let api = HTTPHarnessAPI(endpoint: HarnessEndpoint(baseURL: URL(string: "https://h")!), transport: transport)
            do { _ = try await api.renameThread(channelId: "C1", threadKey: "1700.1", title: "A stale title", revision: 1); XCTFail("must fail") }
            catch { XCTAssertEqual(error as? HarnessError, status == 409 ? .conflict("Refresh the title") : .forbidden("Refresh the title")) }
            XCTAssertEqual(transport.log.requests.count, 1)
        }
    }
}

@MainActor
final class ThreadTitleModelTests: XCTestCase {
    private func tree(title: String = "Garden timer repair", source: String = "auto", revision: Int = 1, writable: Bool = true, dm: Bool = false) -> TreeResponse {
        TreeResponse(generatedAt: "now", harnessName: "test", channels: [TreeChannel(id: "C1", isDm: dm, nodes: [
            TreeNode(id: "main", kind: .main, label: "main", state: .idle),
            TreeNode(id: "1700.1", kind: .thread, label: "old date", state: .idle, title: ThreadTitle(text: title, source: source, revision: revision), canRename: writable)
        ])])
    }

    func testSharedHeaderAndNavigationTitleSurvivesRenameRefreshAndReconnect() async throws {
        let api = StubAPI(); api.treeValue = tree()
        let app = AppModel(settings: InMemorySettings(), timing: .immediate, pollInterval: nil, makeAPI: { _ in api })
        await app.connect(to: "http://h")
        XCTAssertEqual(app.threadTitle("1700.1"), "Garden timer repair")
        XCTAssertEqual(app.selectedProject?.threads.first.map(DisplayText.threadTitle), "Garden timer repair")
        let renamedTree = tree(title: "Monday garden schedule", source: "manual", revision: 2)
        api.onRename = { [api] call in
            guard call.revision == 1 else { throw HarnessError.conflict("Stale title") }
            api.treeValue = renamedTree
            return ThreadTitle(text: call.title, source: "manual", revision: 2)
        }
        try await app.renameThread("1700.1", title: "Monday garden schedule", revision: 1)
        XCTAssertEqual(api.renameCalls, [.init(channelId: "C1", threadKey: "1700.1", title: "Monday garden schedule", revision: 1)])
        XCTAssertEqual(app.threadTitle("1700.1"), "Monday garden schedule")
        await app.connect(to: "http://h")
        XCTAssertEqual(app.threadTitle("1700.1"), "Monday garden schedule")
        XCTAssertTrue(api.sendAttempts.isEmpty, "renaming never submits a conversation turn")
    }

    func testHeaderUsesOwnSnapshotWhenThreadAgesOutOfNavigation() async {
        let api = StubAPI(); var initial = tree(); initial.channels[0].nodes.removeLast(); api.treeValue = initial
        api.transcriptTitle = ThreadTitle(text: "Older garden plan", source: "manual", revision: 3); api.transcriptCanRename = true
        let app = AppModel(settings: InMemorySettings(), pollInterval: nil, makeAPI: { _ in api })
        await app.connect(to: "http://h")
        let model = app.conversation(channelId: "C1", threadKey: "1700.1")!
        await model.refresh()
        XCTAssertNotNil(app.threadNode("1700.1"), "a loaded older snapshot remains a routable header")
        XCTAssertEqual(app.threadTitle("1700.1"), "Older garden plan")
        XCTAssertEqual(app.threadNode("1700.1")?.canRename, true)
    }

    func testReadonlyMainAndDmCannotRenameEvenIfAskedProgrammatically() async {
        for (writable, dm, key) in [(false, false, "1700.1"), (true, true, "1700.1"), (true, false, "main")] {
            let api = StubAPI(); api.treeValue = tree(writable: writable, dm: dm)
            let app = AppModel(settings: InMemorySettings(), pollInterval: nil, makeAPI: { _ in api })
            await app.connect(to: "http://h")
            do { try await app.renameThread(key, title: "Not allowed", revision: 1); XCTFail("must fail") }
            catch { XCTAssertTrue(api.renameCalls.isEmpty) }
        }
    }
}
