import XCTest
@testable import SeneschalCore

private let mergeRun = #"{"runId":"run_a","repo":"o/r","issue":24,"issueTitle":"Show titles","status":"waiting","current":"merge","waiting":{"kind":"merge","since":"2026-12-05T07:00:00.000Z"},"pr":{"number":25,"url":"https://github.com/o/r/pull/25","merged":false},"by":{"source":"agent","threadKey":"1700.1"}}"#
private let failedRun = #"{"runId":"run_b","repo":"o/r","issue":31,"status":"needs_decision","current":"test","waiting":{"kind":"failed","since":"2026-12-05T06:00:00.000Z"},"recovery":{"stage":"test","attempt":2},"by":{"source":"intake"}}"#
private let runningRun = #"{"runId":"run_c","repo":"o/r","issue":40,"status":"running","current":"build"}"#

private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T { try JSONDecoder().decode(T.self, from: Data(json.utf8)) }

final class AttentionCardTests: XCTestCase {
    func testOnlyWorkParkedOnAPersonMakesACard() throws {
        let workflows = try decode(WorkflowsOverview.self, "{\"runs\":[\(mergeRun),\(failedRun),\(runningRun),{\"runId\":\"run_d\",\"status\":\"completed\"}]}")
        let cards = Attention.cards(work: WorkOverview(), workflows: workflows)
        XCTAssertEqual(cards.map(\.id), ["run:run_b", "run:run_a"], "longest waiting first; running and finished runs need nobody")
        XCTAssertEqual(cards[1].kind, .merge)
        XCTAssertEqual(cards[1].title, "Approve merging pull request 25")
        XCTAssertEqual(cards[1].work, "Show titles")
        XCTAssertEqual(cards[1].revision, "Pull request 25")
        XCTAssertEqual(cards[1].threadKey, "1700.1")
        XCTAssertEqual(cards[1].link?.absoluteString, "https://github.com/o/r/pull/25")
        XCTAssertEqual(cards[0].kind, .recovery)
        XCTAssertEqual(cards[0].title, "test stopped: retry, skip or stop")
        XCTAssertEqual(cards[0].work, "o/r issue 31", "a run with no title is named by its issue")
        XCTAssertNil(cards[0].threadKey)
    }

    func testTheRunsOwnPageAddsTheExplanationAndWaysToCarryOn() throws {
        let workflows = try decode(WorkflowsOverview.self, "{\"runs\":[\(mergeRun)]}")
        let page = try decode(WorkflowRunPage.self, "{\"run\":" + mergeRun.dropLast() + #","guidance":{"summary":"Waiting for a person to authorize the merge.","elsewhere":["An approver presses Approve in Slack."],"actions":["approve"]},"reason":"Reviewed at adb9423.","risk":{"scored":true,"final":2}}}"#)
        let card = try XCTUnwrap(Attention.cards(work: WorkOverview(), workflows: workflows, details: ["run_a": page.run]).first)
        XCTAssertEqual(card.explanation, "Waiting for a person to authorize the merge. Reviewed at adb9423.")
        XCTAssertEqual(card.ways, ["An approver presses Approve in Slack."])
        XCTAssertEqual(card.revision, "Pull request 25, reviewed risk 2 of 5")
    }

    func testNoCardOffersToDecide() throws {
        let kinds = ["merge", "deploy", "rounds", "info", "failed", "decide"]
        let runs = kinds.enumerated().map { #"{"runId":"r\#($0.offset)","status":"waiting","current":"s","waiting":{"kind":"\#($0.element)"}}"# }.joined(separator: ",")
        let cards = Attention.cards(work: WorkOverview(), workflows: try decode(WorkflowsOverview.self, "{\"runs\":[\(runs)]}"))
        XCTAssertEqual(cards.map(\.kind), [.merge, .deploy, .rounds, .question, .recovery, .recovery])
        XCTAssertEqual(cards.filter(\.answeredByReply).map(\.kind), [.question], "only a question is answered from the app, by an ordinary reply")
        for card in cards where !card.answeredByReply { XCTAssertTrue(card.whereDecided.contains("cannot") || card.kind == .blocked) }
    }

    func testBlockedConversationsJobsAndTasksAreCardsOncePerThread() throws {
        let work = try decode(WorkOverview.self, #"""
        {"active":[{"id":"t1","summary":"Import contacts","kind":"agent","status":"blocked","threadKey":"1700.2","detail":"Needs the export file"},
                   {"id":"t2","summary":"Same thread as the run","kind":"agent","status":"blocked","threadKey":"1700.1"},
                   {"id":"t3","summary":"Fine","kind":"agent","status":"active"}],
         "blocked":[{"threadKey":"1700.3","reason":"Stopped after a restart","since":"2026-12-05T05:00:00.000Z"},{"threadKey":"1700.1","reason":"dup"}],
         "jobs":[{"runId":"j1","job":"weekly-report","status":"needs_decision","reason":"collect failed","currentPhase":"collect","by":{"source":"agent"}},{"runId":"j2","job":"x","status":"completed"}]}
        """#)
        let workflows = try decode(WorkflowsOverview.self, "{\"runs\":[\(mergeRun)]}")
        let cards = Attention.cards(work: work, workflows: workflows)
        XCTAssertEqual(Set(cards.map(\.id)), ["run:run_a", "job:j1", "blocked:1700.3", "task:t1"])
        XCTAssertEqual(cards.filter { $0.threadKey == "1700.1" }.count, 1, "a thread already explained by its run is not listed again")
        XCTAssertEqual(cards.first?.id, "blocked:1700.3")
        XCTAssertEqual(cards.first { $0.id == "task:t1" }?.explanation, "Needs the export file")
    }

    func testOnlyHttpsLinksAreOffered() {
        XCTAssertNotNil(Attention.httpsURL("https://github.com/o/r/pull/1"))
        for bad in ["http://github.com/o/r/pull/1", "javascript:alert(1)", "file:///etc/passwd", "seneschal-companion://x", "/relative", ""] {
            XCTAssertNil(Attention.httpsURL(bad), bad)
        }
    }

    func testUnknownAndMissingFieldsStillDecode() throws {
        let workflows = try decode(WorkflowsOverview.self, #"{"runs":[{"runId":"r","status":"paused_somehow","waiting":{"kind":"new_kind"},"extra":{"a":1}}],"intake":{}}"#)
        XCTAssertTrue(Attention.cards(work: try decode(WorkOverview.self, "{}"), workflows: workflows).isEmpty, "a status this app does not know is not presented as needing a person")
        let card = try decode(ToolCallCard.self, #"{"callId":"c","name":"spawn_thread","status":"ok","thread":"1700.1","title":"Build it"}"#)
        XCTAssertEqual(card.thread, "1700.1"); XCTAssertEqual(card.title, "Build it")
        XCTAssertNil(try decode(ToolCallCard.self, #"{"callId":"c","name":"bash","status":"ok"}"#).thread)
    }
}

@MainActor
final class AttentionModelTests: XCTestCase {
    private func tree(threadState: ActivityState = .blocked, stateRev: Int = 1) -> TreeResponse {
        var channel = TreeChannel(id: "C1", name: "dev", nodes: [TreeNode(id: "main", kind: .main, label: "main", state: .idle), TreeNode(id: "1700.1", kind: .thread, label: "1700.1", state: threadState)])
        channel.stateRev = stateRev
        return TreeResponse(generatedAt: "now", harnessName: "seneschal", channels: [channel, TreeChannel(id: "D1", isDm: true)])
    }

    private func connected(_ api: StubAPI) async -> AppModel {
        api.treeValue = tree()
        let app = AppModel(settings: InMemorySettings(), timing: .immediate, pollInterval: nil, makeAPI: { _ in api })
        await app.connect(to: "http://h")
        return app
    }

    func testCardsAreReadForTheSelectedProjectAndOnlyReadAgainWhenItsTreeChanges() async {
        let api = StubAPI()
        api.workflowsJSON = "{\"runs\":[\(mergeRun)]}"
        api.runPagesJSON["run_a"] = "{\"run\":\(mergeRun)}"
        let app = await connected(api)
        await waitUntil("cards loaded") { app.attention?.cards.count == 1 }
        XCTAssertEqual(app.attention?.cards(forThread: "1700.1").map(\.id), ["run:run_a"])
        XCTAssertEqual(api.attentionReads, ["tasks", "workflows", "run:run_a"])

        await app.refreshTree()
        await settle()
        XCTAssertEqual(api.attentionReads.count, 3, "an unchanged tree reads nothing again")

        api.workflowsJSON = #"{"runs":[]}"#
        api.treeValue = tree(threadState: .idle, stateRev: 2)
        await app.refreshTree()
        await waitUntil("cards cleared after the decision") { app.attention?.cards.isEmpty == true }
        XCTAssertTrue(api.sendAttempts.isEmpty, "reading what needs a person never sends anything")
    }

    func testAHarnessWithoutWorkflowsStillShowsBlockedWorkAndAFailedReadKeepsTheLastCards() async {
        let api = StubAPI()
        api.workJSON = #"{"blocked":[{"threadKey":"1700.1","reason":"Stopped after a restart"}]}"#
        let app = await connected(api)
        await waitUntil("blocked card") { app.attention?.cards.map(\.id) == ["blocked:1700.1"] }
        XCTAssertNil(app.attention?.error)

        api.workJSON = nil
        await app.attention?.refresh()
        XCTAssertEqual(app.attention?.cards.map(\.id), ["blocked:1700.1"], "the last good cards stay")
        XCTAssertEqual(app.attention?.error, .unsupported)
    }

    func testAThreadIsNamedByTheSummaryItWasStartedWith() async {
        let api = StubAPI()
        api.entries = [entry(1, .user, "build it"), entry(2, .assistant, "Started.", tools: [ToolCallCard(callId: "c", name: "spawn_thread", status: .ok, thread: "1700.1", title: "Build the skeleton")])]
        let app = await connected(api)
        await waitUntil("history") { app.mainConversation?.state.entries.count == 2 }
        XCTAssertEqual(app.threadTitle("1700.1"), "Build the skeleton")
        XCTAssertTrue(app.threadTitle("1600.5").hasPrefix("Thread"), "an unreferenced thread falls back to its label")
    }
}
