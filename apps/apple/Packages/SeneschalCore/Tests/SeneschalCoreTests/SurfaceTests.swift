import XCTest
@testable import SeneschalCore

@MainActor
final class SurfaceTests: XCTestCase {
    private func surfaces(_ respond: @escaping @Sendable (URLRequest) -> (Int, String)) -> (ProjectSurfaces, StubTransport.Log) {
        var transport = StubTransport()
        transport.respond = respond
        let base = URL(string: "http://h:1")!
        let api = HTTPHarnessAPI(endpoint: HarnessEndpoint(baseURL: base), transport: transport)
        return (ProjectSurfaces(channelId: "C1", api: api, baseURL: base), transport.log)
    }

    func testContextDecodesAndToleratesMissingAndUnknownFields() async {
        let (model, log) = surfaces { request in
            request.url!.path.hasSuffix("/memory")
                ? (200, #"{"channelId":"C1","files":[{"name":"MEMORY.md","scope":"channel","bytes":12,"text":"Likes tea","future":1},{"name":"dm.md","redacted":true}]}"#)
                : (200, #"{"channelId":"C1","skills":[{"name":"deploy","source":"channel"}],"connectors":[{"name":"github","transport":"http","toolsLoaded":true,"connectable":false,"connectUrl":"/x"}],"subagents":[{"name":"reviewer","model":"m"}]}"#)
        }
        await model.loadContext()
        XCTAssertEqual(model.memory.value?.map(\.name), ["MEMORY.md", "dm.md"])
        XCTAssertEqual(model.memory.value?.first?.text, "Likes tea")
        XCTAssertNil(model.memory.value?.last?.text)
        XCTAssertEqual(model.memory.value?.last?.redacted, true)
        XCTAssertEqual(model.capabilities.value?.connectors.first?.name, "github")
        XCTAssertEqual(model.capabilities.value?.jobs.count, 0)
        XCTAssertEqual(Set(log.requests.map { $0.url!.path }), ["/console2/api/v1/channels/C1/memory", "/console2/api/v1/channels/C1/extend"])
        XCTAssertTrue(log.requests.allSatisfy { $0.httpMethod == "GET" })
    }

    func testOnePaneFailingDoesNotHideTheOther() async {
        let (model, _) = surfaces { request in
            request.url!.path.hasSuffix("/memory") ? (403, #"{"error":"Not for this project."}"#) : (200, #"{"skills":[]}"#)
        }
        await model.loadContext()
        XCTAssertEqual(model.memory.error, .forbidden("Not for this project."))
        XCTAssertNotNil(model.capabilities.value)
    }

    func testScheduledGroupsRunsUnderTheirJobNewestFirst() async {
        let (model, _) = surfaces { _ in
            (200, #"{"schedules":[{"id":"s1","title":"Morning brief","prompt":"p","cron":"0 7 * * *","timezone":"Australia/Melbourne","quiet":true,"reminder":false,"nextRun":"2026-12-06T20:00:00Z","runCount":2},{"id":"hb","title":"","prompt":"","timezone":"UTC","heartbeat":{"intervalMinutes":30,"enabled":false}}],"scheduleRuns":[{"id":"r1","taskId":"s1","startedAt":"2026-12-04T20:00:00Z","endedAt":"2026-12-04T20:00:09Z","status":"completed"},{"id":"r2","taskId":"s1","startedAt":"2026-12-05T20:00:00Z","endedAt":"2026-12-05T20:00:03Z","status":"failed","error":"boom"},{"id":"r3","taskId":"other","startedAt":"2026-12-05T20:00:00Z","status":"completed"}]}"#)
        }
        await model.loadScheduled()
        let overview = try! XCTUnwrap(model.scheduled.value)
        XCTAssertEqual(overview.schedules[0].timing, "cron 0 7 * * * · Australia/Melbourne")
        XCTAssertEqual(overview.runs(for: overview.schedules[0]).map(\.id), ["r2", "r1"])
        XCTAssertEqual(overview.schedules[1].displayTitle, "Heartbeat")
        XCTAssertEqual(overview.schedules[1].timing, "Every 30 min (off)")
    }

    func testWorkspaceBrowsesOnlyListedFoldersAndPages() async {
        let (model, log) = surfaces { request in
            let query = request.url!.query ?? ""
            if request.url!.path.hasSuffix("/artifacts") { return (200, #"{"enabled":false,"reason":"Off for this channel.","entries":[],"truncated":false}"#) }
            if query.contains("path=reports") && query.contains("offset=2") { return (200, #"{"path":"reports","entries":[{"name":"c.md","kind":"file","size":3,"modified":"2026-01-01T00:00:00Z"}]}"#) }
            if query.contains("path=reports") { return (200, #"{"path":"reports","entries":[{"name":"a.md","kind":"file","size":1},{"name":"b.md","kind":"file","size":2048}],"nextOffset":2}"#) }
            return (200, #"{"path":"","entries":[{"name":"reports","kind":"directory","size":0},{"name":"../etc","kind":"directory","size":0},{"name":"notes.txt","kind":"file","size":10}]}"#)
        }
        await model.loadWorkspace()
        XCTAssertEqual(model.workspaceEntries.map(\.name), ["reports", "../etc", "notes.txt"])
        XCTAssertEqual(model.published.value?.enabled, false)

        await model.openFolder(model.workspaceEntries[1])   // a name with a separator is never turned into a path
        await model.openFolder(model.workspaceEntries[2])   // nor is a file
        XCTAssertEqual(model.workspacePath, "")

        await model.openFolder(model.workspaceEntries[0])
        XCTAssertEqual(model.workspacePath, "reports")
        await model.loadMoreWorkspace()
        XCTAssertEqual(model.workspaceEntries.map(\.name), ["a.md", "b.md", "c.md"])
        XCTAssertNil(model.workspaceNextOffset)
        await model.workspaceUp()
        XCTAssertEqual(model.workspacePath, "")
        XCTAssertFalse(log.requests.contains { ($0.url!.query ?? "").contains("etc") })
    }

    func testWorkspaceErrorKeepsTheFolderOnScreen() async {
        let (model, _) = surfaces { request in
            (request.url!.query ?? "").contains("path=gone") ? (404, #"{"error":"No such folder."}"#) : (200, #"{"path":"","entries":[{"name":"keep","kind":"file","size":1}]}"#)
        }
        await model.openWorkspace(path: "")
        await model.openWorkspace(path: "gone")
        XCTAssertEqual(model.workspaceState.error, .notFound("No such folder."))
        XCTAssertEqual(model.workspacePath, "")
        XCTAssertEqual(model.workspaceEntries.map(\.name), ["keep"])
    }

    func testPublishedLinksStayOnTheHarness() throws {
        let (model, _) = surfaces { _ in (200, "{}") }
        func file(_ url: String) throws -> PublishedFile {
            try JSONDecoder().decode(PublishedFile.self, from: Data(#"{"path":"a.html","size":1,"url":"\#(url)"}"#.utf8))
        }
        XCTAssertEqual(model.link(for: try file("/artifacts/C1/a.html"))?.absoluteString, "http://h:1/artifacts/C1/a.html")
        XCTAssertNil(model.link(for: try file("https://elsewhere.example/a.html")))
        XCTAssertNil(model.link(for: try file("javascript:alert(1)")))
        XCTAssertNil(model.link(for: try file("file:///etc/passwd")))
        XCTAssertNil(model.link(for: try file("")))
    }

    func testAnOlderHarnessWithoutTheseRoutesIsReportedNotCrashed() async {
        let (model, _) = surfaces { _ in (404, "Not found") }
        await model.loadScheduled()
        XCTAssertNotNil(model.scheduled.error)
    }

    func testByteText() {
        XCTAssertEqual(ByteText.size(900), "900 B")
        XCTAssertEqual(ByteText.size(2048), "2.0 KB")
        XCTAssertEqual(ByteText.size(15 * 1024 * 1024), "15 MB")
    }
}
