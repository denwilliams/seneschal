import XCTest
@testable import SeneschalCore

private func fixtureJSON() throws -> String {
    try String(contentsOf: XCTUnwrap(Bundle.module.url(forResource: "workflows", withExtension: "json", subdirectory: "Fixtures")), encoding: .utf8)
}
private func workflowDecode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    try JSONDecoder().decode(type, from: Data(json.utf8))
}

final class WorkflowWireTests: XCTestCase {
    func testRealAdaptersProvideFactoryAndTaskStatesAndDifferentProgressModels() throws {
        let page = try workflowDecode(WorkflowsOverview.self, fixtureJSON())
        XCTAssertEqual(page.runs.count, 6)
        let factory = page.runs[0], custom = page.runs[1]
        XCTAssertEqual(factory.typeLabel, "Software factory")
        XCTAssertEqual(factory.status, "running")
        XCTAssertNil(factory.by?.threadKey, "a run without a conversation node is still discoverable")
        XCTAssertEqual(factory.stages.first { $0.name == "implement" }?.attempts.first?.summary, "Building the shared browser and tests.")
        XCTAssertTrue(factory.stages.contains { $0.kind == "gate" && $0.name == "merge" })
        XCTAssertEqual(custom.typeLabel, "Custom workflow")
        XCTAssertEqual(custom.current, "Draft")
        XCTAssertEqual(custom.taskActivity?.state, "executing")
        XCTAssertEqual(custom.stages.map(\.taskStatus), ["approved", "working", "ready"])
        XCTAssertEqual(custom.stages[0].result?.summary, "Found three primary sources.")
        XCTAssertEqual(custom.stages[1].result?.feedback, "Include citations.")
        XCTAssertEqual(page.runs[3].attentionLabel, "Parent review required")
        XCTAssertEqual(page.runs[3].stages[1].result?.summary, "Draft with three cited sources, awaiting parent review.")
        XCTAssertEqual(page.runs.suffix(2).map(\.status), ["completed", "completed"])
        XCTAssertNotNil(page.runs.last?.endedAt)
        XCTAssertTrue(page.historyMessage.contains("Older runs may be omitted"))
        let cards = Attention.cards(work: WorkOverview(), workflows: page)
        XCTAssertEqual(Set(cards.compactMap(\.runId)), ["frun_native_waiting", "workflow_native_waiting"])
        XCTAssertEqual(cards.first { $0.runId == "workflow_native_waiting" }?.kind, .parentReview)
        XCTAssertEqual(page.runs[2].prLink?.absoluteString, "https://github.com/example/demo/pull/43")
        XCTAssertTrue(cards.allSatisfy { $0.actions.isEmpty }, "visibility is not approval authority")
    }

    func testProgressSnapshotDecodesWithAttemptAttributionAndRedactedText() throws {
        let run = try workflowDecode(WorkflowRun.self, #"{"runId":"p","progress":{"firstSequence":9,"lastSequence":10,"truncated":true,"deliveryUncertain":true,"lastActivity":{"stage":"implement","attempt":2,"at":"2026-01-01T00:00:00Z"},"entries":[{"sequence":9,"stage":"implement","attempt":2,"at":"2026-01-01T00:00:00Z","agent":"coder","text":"Tests passed","important":true},{"sequence":10,"stage":"Worker","attempt":2,"at":"2026-01-01T00:00:00Z","important":false}]}}"#)
        XCTAssertEqual(run.progress?.entries.map(\.id), [9, 10])
        XCTAssertEqual(run.progress?.lastActivity?.attempt, 2)
        XCTAssertEqual(run.progress?.entries.first?.text, "Tests passed")
        XCTAssertNil(run.progress?.entries.last?.text, "DM text remains absent, never inferred")
        XCTAssertEqual(run.progress?.truncated, true)
        XCTAssertEqual(run.progress?.deliveryUncertain, true)
    }

    func testUnavailableIsNotEmptyAndOldServersDiscloseUnknownAvailability() throws {
        for (availability, problems) in [("unavailable", "runtime_closed"), ("partial", "task_read_failed")] {
            let page = try workflowDecode(WorkflowsOverview.self, #"{"runs":[],"availability":"\#(availability)","problems":["\#(problems)"]}"#)
            XCTAssertNotNil(page.availabilityMessage)
        }
        let old = try workflowDecode(WorkflowsOverview.self, #"{"runs":[]}"#)
        XCTAssertTrue(old.historyMessage.contains("older harnesses"))
        XCTAssertThrowsError(try workflowDecode(WorkflowsOverview.self, #"{"runs":[{"status":"running"}]}"#))
        XCTAssertThrowsError(try workflowDecode(WorkflowsOverview.self, #"{"error":"bad API shape"}"#))
    }
}

@MainActor
final class WorkflowStateTests: XCTestCase {
    private func model(_ api: StubAPI, channel: String = "C0SENESCHAL") -> ProjectWorkflows {
        ProjectWorkflows(channelId: channel, api: api, pollInterval: .milliseconds(10))
    }

    func testRefreshFindsRunsWithoutATreeAndPollReconnectsAndSeesCompletion() async throws {
        let api = StubAPI(); api.workflowsJSON = try fixtureJSON()
        let model = model(api)
        model.start()
        await waitUntil("running factory and custom work") { model.runs.count == 6 }
        api.workflowsJSON = nil
        await waitUntil("read failure surfaced") { model.error != nil }
        XCTAssertEqual(model.runs.count, 6, "last successful rows remain marked stale")
        api.workflowsJSON = #"{"runs":[{"runId":"frun_native_running","status":"completed"},{"runId":"older","status":"aborted"}]}"#
        await waitUntil("reconnected without conversation event") { model.error == nil && model.runs.count == 2 }
        XCTAssertEqual(model.runs.first?.status, "completed")
        XCTAssertTrue(api.sendAttempts.isEmpty); XCTAssertTrue(api.actionCalls.isEmpty)
        model.stop()
        // An async API call admitted before stop may finish entering the transport afterward.
        // Let that call drain, then verify cancellation prevents any subsequent poll.
        await settle()
        let reads = api.attentionReads.count
        await settle()
        XCTAssertEqual(api.attentionReads.count, reads)
    }

    func testCancelledRefreshCannotStartIndexOrProgressReads() async {
        let api = StubAPI(); api.workflowsJSON = #"{"runs":[]}"#
        let model = model(api)
        let refresh = Task { @MainActor in
            withUnsafeCurrentTask { $0?.cancel() }
            await model.refresh()
            model.select(runId: "p")
            await model.refreshDetail()
            model.stop()
        }
        await refresh.value
        await settle()
        XCTAssertTrue(api.attentionReads.isEmpty)
        XCTAssertNil(model.overview); XCTAssertNil(model.detail)
    }

    func testDetailsSelectAnOlderRunByStableIdentityAndRefreshItsProgress() async throws {
        let api = StubAPI(); api.workflowsJSON = #"{"runs":[]}"#
        let page = try workflowDecode(WorkflowsOverview.self, fixtureJSON())
        let run = page.runs[3]
        // Use the actual server-shaped fixture's raw run as a detail response.
        let object = try JSONSerialization.jsonObject(with: Data(try fixtureJSON().utf8)) as! [String: Any]
        let raw = (object["runs"] as! [[String: Any]])[3]
        api.runPagesJSON[run.runId] = String(data: try JSONSerialization.data(withJSONObject: ["run": raw]), encoding: .utf8)
        let model = model(api)
        await model.refresh()
        model.select(runId: run.runId)
        await waitUntil("older run detail") { model.detail?.runId == run.runId }
        XCTAssertTrue(model.runs.isEmpty)
        XCTAssertEqual(model.detail?.stages[1].taskStatus, "submitted")
        api.runPagesJSON[run.runId] = #"{"run":{"runId":"workflow_native_waiting","kind":"task","status":"completed"}}"#
        await model.refresh()
        XCTAssertEqual(model.detail?.status, "completed")
        api.runPagesJSON[run.runId] = nil
        await model.refreshDetail()
        XCTAssertNotNil(model.detailError)
        XCTAssertEqual(model.detail?.status, "completed", "failed detail refresh is not an empty successful run")
        XCTAssertTrue(api.actionCalls.isEmpty)
        model.stop()
    }

    func testProgressReconnectReplacesSnapshotWithoutDuplicateNarrativeOrConversationNode() async throws {
        let api = StubAPI(); api.workflowsJSON = #"{"runs":[]}"#
        let first = #"{"run":{"runId":"p","status":"running","progress":{"firstSequence":1,"lastSequence":1,"truncated":false,"entries":[{"sequence":1,"stage":"implement","attempt":1,"at":"2026-01-01T00:00:00Z","text":"Inspecting synthetic components","important":false}]}}}"#
        api.runPagesJSON["p"] = first
        let model = model(api); model.select(runId: "p")
        await waitUntil("live progress before completion") { model.detail?.progress?.lastSequence == 1 }
        XCTAssertEqual(model.detail?.status, "running")
        api.runPagesJSON["p"] = nil; await model.refreshDetail()
        XCTAssertNotNil(model.detailError); XCTAssertEqual(model.detail?.progress?.entries.count, 1)
        api.runPagesJSON["p"] = first; await model.refreshDetail()
        XCTAssertNil(model.detailError); XCTAssertEqual(model.detail?.progress?.entries.count, 1)
        api.runPagesJSON["p"] = first.replacingOccurrences(of: "running", with: "completed")
        await model.refreshDetail(); XCTAssertEqual(model.detail?.status, "completed")
        XCTAssertTrue(api.actionCalls.isEmpty); model.stop()
    }

    func testDuplicateRowsCollapseAndProjectOrRunMismatchIsAVisibleError() async {
        let api = StubAPI(); api.workflowsJSON = #"{"runs":[{"runId":"a"},{"runId":"a"}]}"#
        let model = model(api)
        await model.refresh()
        XCTAssertEqual(model.runs.map(\.id), ["a"])
        api.workflowsJSON = #"{"channelId":"OTHER","runs":[{"runId":"other"}]}"#
        await model.refresh()
        XCTAssertNotNil(model.error)
        XCTAssertEqual(model.runs.map(\.id), ["a"])
        api.runPagesJSON["a"] = #"{"run":{"runId":"not-a"}}"#
        model.select(runId: "a")
        await waitUntil("identity error") { model.detailError != nil }
        XCTAssertNil(model.detail)
        model.stop()
    }

    func testHTTPAuthorizationAndDecodingFailuresStayDistinctFromEmpty() async {
        for (status, body, expected) in [
            (401, "{}", HarnessError.unauthorized),
            (403, #"{"error":"Project access denied"}"#, .forbidden("Project access denied")),
            (503, "{}", .server(status: 503, message: ""))
        ] {
            var transport = StubTransport(); transport.respond = { _ in (status, body) }
            let api = HTTPHarnessAPI(endpoint: HarnessEndpoint(baseURL: URL(string: "http://h")!), transport: transport)
            let model = ProjectWorkflows(channelId: "C1", api: api)
            await model.refresh()
            XCTAssertEqual(model.error, expected); XCTAssertNil(model.overview)
            XCTAssertTrue(transport.log.requests.allSatisfy { $0.httpMethod == "GET" })
        }
        let api = StubAPI(); api.workflowsJSON = #"{"runs":"not-an-array"}"#
        let model = model(api); await model.refresh()
        guard case .decoding = model.error else { return XCTFail("Decoding must not become no workflows") }
        api.onWorkflows = { _ in throw HarnessError.transport("Offline") }
        await model.refresh()
        XCTAssertEqual(model.error, .transport("Offline"))
        XCTAssertNil(model.overview, "network failure is not an empty success")
        api.onWorkflows = nil; api.workflowsJSON = #"{"runs":[]}"#
        await model.refresh()
        XCTAssertNil(model.error)
        XCTAssertNotNil(model.overview, "successful retry clears the failure")
    }

    func testConcurrentRefreshesShareOneReadAndStopRejectsLateResults() async throws {
        let api = StubAPI()
        let latch = WorkflowLatch()
        api.onWorkflows = { _ in await latch.read() }
        let model = model(api)
        let first = Task { await model.refresh() }
        await waitUntil("read started") { model.loading }
        let second = Task { await model.refresh() }
        await settle()
        let count = await latch.count
        XCTAssertEqual(count, 1)
        model.stop()
        await latch.release()
        await first.value; await second.value
        XCTAssertNil(model.overview, "a non-cooperative old request cannot update a stopped project")
        XCTAssertFalse(model.loading)
    }

    func testSwitchingProjectsKeepsIndexesAndSelectionsSeparateAndReconnectClearsCaches() async {
        let api = StubAPI()
        api.treeValue = TreeResponse(generatedAt: "now", harnessName: "test", channels: [TreeChannel(id: "C1"), TreeChannel(id: "C2")])
        api.onWorkflows = { id in try workflowDecode(WorkflowsOverview.self, #"{"channelId":"\#(id)","runs":[{"runId":"\#(id)-run"}]}"#) }
        let app = AppModel(settings: InMemorySettings(), pollInterval: nil, makeAPI: { _ in api })
        await app.connect(to: "http://h")
        let first = app.workflows!
        await first.refresh()
        first.select(runId: "C1-run")
        app.select(project: "C2")
        let second = app.workflows!
        await second.refresh()
        XCTAssertEqual(second.runs.map(\.id), ["C2-run"])
        XCTAssertNil(second.selectedRunId)
        app.select(project: "C1")
        XCTAssertTrue(app.workflows === first)
        XCTAssertEqual(first.runs.map(\.id), ["C1-run"])
        await app.connect(to: "http://h")
        XCTAssertFalse(app.workflows === first)
        XCTAssertNil(app.workflows?.selectedRunId)
        app.disconnect()
    }
}

private actor WorkflowLatch {
    var count = 0
    private var continuation: CheckedContinuation<WorkflowsOverview, Never>?
    func read() async -> WorkflowsOverview {
        count += 1
        return await withCheckedContinuation { continuation = $0 }
    }
    func release() {
        continuation?.resume(returning: WorkflowsOverview(runs: [])); continuation = nil
    }
}
