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

    func testAHarnessThatOffersNoActionsGetsNoControls() throws {
        let kinds = ["merge", "deploy", "rounds", "info", "failed", "decide"]
        let runs = kinds.enumerated().map { #"{"runId":"r\#($0.offset)","status":"waiting","current":"s","waiting":{"kind":"\#($0.element)"}}"# }.joined(separator: ",")
        let cards = Attention.cards(work: WorkOverview(), workflows: try decode(WorkflowsOverview.self, "{\"runs\":[\(runs)]}"))
        XCTAssertEqual(cards.map(\.kind), [.merge, .deploy, .rounds, .question, .recovery, .recovery])
        XCTAssertEqual(cards.filter(\.answeredByReply).map(\.kind), [.question], "only a question is answered from the app, by an ordinary reply")
        for card in cards where !card.answeredByReply { XCTAssertTrue(card.whereDecided.contains("cannot") || card.kind == .blocked) }
        XCTAssertTrue(cards.allSatisfy { !$0.canDecideHere && $0.actions.isEmpty }, "the app never assumes an action the harness did not list")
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

    func testCanonicalTitlesDoNotDependOnParentTranscriptCards() async {
        let api = StubAPI()
        api.entries = [entry(1, .user, "build it"), entry(2, .assistant, "Started.", tools: [ToolCallCard(callId: "c", name: "spawn_thread", status: .ok, thread: "1700.1", title: "Build the skeleton")])]
        let app = await connected(api)
        await waitUntil("history") { app.mainConversation?.state.entries.count == 2 }
        XCTAssertNotEqual(app.threadTitle("1700.1"), "Build the skeleton", "a parent card is not canonical metadata")
        var named = tree()
        named.channels[0].nodes[1].title = ThreadTitle(text: "Canonical garden plan", source: "explicit", revision: 1)
        api.treeValue = named
        await app.refreshTree()
        XCTAssertEqual(app.threadTitle("1700.1"), "Canonical garden plan")
        api.entries = []
        XCTAssertEqual(app.threadTitle("1700.1"), "Canonical garden plan", "unloading the parent cannot discard the title")
        XCTAssertTrue(app.threadTitle("1600.5").hasPrefix("Thread"), "an unreferenced thread falls back to its label")
    }
}

private func page(_ run: String, guidance: String) -> String { "{\"run\":" + run.dropLast() + ",\"guidance\":" + guidance + "}}" }

private func mergePage(_ state: String, _ actions: String, challenge: String = "") -> String {
    page(mergeRun, guidance: #"{"summary":"s","elsewhere":[],"actions":[\#(actions)],"mergeVerification":{"state":"\#(state)"\#(challenge.isEmpty ? "" : #","challenge":"\#(challenge)""#)}}"#)
}

@MainActor
final class DecisionActionTests: XCTestCase {
    private func model(_ api: StubAPI, runs: [String], pages: [String: String], poll: Duration = .milliseconds(10)) async -> ProjectAttention {
        api.workflowsJSON = "{\"runs\":[\(runs.joined(separator: ","))]}"
        for (id, json) in pages { api.setRunPage(id, json) }
        let model = ProjectAttention(channelId: "C1", api: api, verificationPoll: poll)
        await model.refresh()
        return model
    }

    func testACardOffersExactlyWhatTheHarnessListsForTheRun() async throws {
        let api = StubAPI()
        let model = await model(api, runs: [mergeRun, failedRun], pages: [
            "run_a": page(mergeRun, guidance: #"{"summary":"s","elsewhere":[],"actions":["verify_approver","abort","launch_missiles"],"mergeVerification":{"state":"unverified"}}"#),
            "run_b": page(failedRun, guidance: #"{"summary":"s","elsewhere":[],"actions":["retry","abort","restart_from"],"restartFrom":[]}"#),
        ])
        let merge = try XCTUnwrap(model.cards.first { $0.id == "run:run_a" })
        XCTAssertEqual(merge.actions, [.verifyApprover, .abort], "an action this app does not know is dropped; approve is not offered before verification")
        XCTAssertTrue(merge.whereDecided.contains("Verify first"))
        let failed = try XCTUnwrap(model.cards.first { $0.id == "run:run_b" })
        XCTAssertEqual(failed.actions, [.retry, .abort], "going back needs a stage to go back to")
        // Not offered means not sent, whatever a view asks for.
        await model.perform(.approve, on: merge)
        await model.perform(.skip, on: failed)
        await model.perform(.restartFrom, on: failed, stage: "build")
        XCTAssertEqual(api.actionCalls, [])
        XCTAssertNil(model.outcome)
    }

    func testAConfirmedActionIsSentOnceAndTheCardsAreReadAgain() async throws {
        let api = StubAPI()
        let model = await model(api, runs: [failedRun], pages: ["run_b": page(failedRun, guidance: #"{"summary":"s","elsewhere":[],"actions":["retry","skip","abort"]}"#)])
        let card = try XCTUnwrap(model.cards.first)
        api.onAction = { [api] _ in
            api.workflowsJSON = #"{"runs":[{"runId":"run_b","status":"running","current":"test"}]}"#
            return ActionReceipt(message: "Retrying.")
        }
        // Two taps land together: the card takes one action at a time.
        async let first: Void = model.perform(.retry, on: card)
        async let second: Void = model.perform(.retry, on: card)
        _ = await (first, second)
        XCTAssertEqual(api.actionCalls, [.init(runId: "run_b", action: .retry, body: [:])])
        XCTAssertEqual(model.outcome?.result, .done)
        XCTAssertEqual(model.outcome?.message, "Retrying.")
        XCTAssertTrue(model.cards.isEmpty, "the run moved on, so its card is gone")
        XCTAssertTrue(model.acting.isEmpty)
        // The card on screen is stale now: acting on it again sends nothing.
        await model.perform(.retry, on: card)
        XCTAssertEqual(api.actionCalls.count, 1)
        model.dismissOutcome()
        XCTAssertNil(model.outcome)
    }

    func testARefusedOrLostActionIsReportedAndNeverSentAgain() async throws {
        let api = StubAPI()
        let model = await model(api, runs: [failedRun], pages: ["run_b": page(failedRun, guidance: #"{"summary":"s","elsewhere":[],"actions":["retry","abort"]}"#)])
        let card = try XCTUnwrap(model.cards.first)
        api.onAction = { _ in throw HarnessError.conflict("Run run_b is running; that can no longer be done.") }
        await model.perform(.abort, on: card)
        XCTAssertEqual(model.outcome?.result, .refused)
        XCTAssertEqual(model.outcome?.message, "Run run_b is running; that can no longer be done.")
        api.onAction = { _ in throw HarnessError.transport("The network connection was lost.") }
        await model.perform(.retry, on: card)
        XCTAssertEqual(model.outcome?.result, .unknown)
        XCTAssertTrue(model.outcome?.message.contains("not sent again") == true)
        await settle()
        XCTAssertEqual(api.actionCalls.map(\.action), [.abort, .retry], "one request each: an uncertain outcome is not retried by the app")
        api.onAction = { _ in throw HarnessError.forbidden("Console actions are turned off. The operator turns them on with webConsole.actions.") }
        await model.perform(.retry, on: card)
        XCTAssertEqual(model.outcome?.result, .refused)
    }

    func testAnAnswerNeedsTextAndGoingBackNeedsAnOfferedStage() async throws {
        let api = StubAPI()
        let ask = #"{"runId":"run_q","repo":"o/r","issue":33,"status":"waiting","current":"plan","waiting":{"kind":"info"}}"#
        let model = await model(api, runs: [ask, failedRun], pages: [
            "run_q": page(ask, guidance: #"{"summary":"s","elsewhere":[],"actions":["answer","abort"]}"#),
            "run_b": page(failedRun, guidance: #"{"summary":"s","elsewhere":[],"actions":["retry","restart_from"],"restartFrom":["build"]}"#),
        ])
        let question = try XCTUnwrap(model.cards.first { $0.id == "run:run_q" })
        XCTAssertFalse(question.answeredByReply, "with an answer action, the answer goes on the issue and not into the thread")
        await model.perform(.answer, on: question, text: "  \n ")
        await model.perform(.answer, on: question)
        XCTAssertEqual(api.actionCalls, [])
        await model.perform(.answer, on: question, text: "  Mondays at 9.  ")
        let failed = try XCTUnwrap(model.cards.first { $0.id == "run:run_b" })
        await model.perform(.restartFrom, on: failed, stage: "deploy")
        await model.perform(.restartFrom, on: failed)
        await model.perform(.restartFrom, on: failed, stage: "build")
        XCTAssertEqual(api.actionCalls, [.init(runId: "run_q", action: .answer, body: ["text": "Mondays at 9."]), .init(runId: "run_b", action: .restartFrom, body: ["stage": "build"])])
    }

    func testMergeApprovalIsOnlyOfferedAfterSlackVerification() async throws {
        let api = StubAPI()
        let model = await model(api, runs: [mergeRun], pages: ["run_a": mergePage("unverified", #""verify_approver","abort""#)])
        let card = try XCTUnwrap(model.cards.first)
        api.onAction = { [api] call in
            if call.action == .verifyApprover { api.setRunPage("run_a", mergePage("pending", #""abort""#, challenge: "amber-otter-42")) }
            return ActionReceipt(message: "Verification requested.")
        }
        await model.perform(.verifyApprover, on: card)
        let pending = try XCTUnwrap(model.cards.first)
        XCTAssertEqual(pending.actions, [.abort])
        XCTAssertTrue(pending.whereDecided.contains("amber-otter-42"))
        await model.perform(.approve, on: pending)
        XCTAssertEqual(api.actionCalls.map(\.action), [.verifyApprover], "pending is not verified")
        // The person confirms in Slack; the card notices without being asked.
        api.setRunPage("run_a", mergePage("verified", #""approve","decline","abort""#))
        await waitUntil("the card to show the verification") { model.cards.first?.actions.contains(.approve) == true }
        let reads = api.attentionReads.count
        await settle()
        XCTAssertEqual(api.attentionReads.count, reads, "once it is no longer pending, the app stops looking")
        await model.perform(.approve, on: try XCTUnwrap(model.cards.first))
        XCTAssertEqual(api.actionCalls.map(\.action), [.verifyApprover, .approve])
    }
}

private func accessPage(_ snapshot: String) -> String {
    page(mergeRun, guidance: #"{"summary":"s","elsewhere":[],"actions":["approve","decline","abort"],"mergeVerification":{"state":"verified","snapshot":"\#(snapshot)"}}"#)
}

@MainActor
final class MergeSnapshotTests: XCTestCase {
    private func model(_ api: StubAPI, snapshot: String) async -> ProjectAttention {
        api.workflowsJSON = "{\"runs\":[\(mergeRun)]}"
        api.setRunPage("run_a", accessPage(snapshot))
        let model = ProjectAttention(channelId: "C1", api: api)
        await model.refresh()
        return model
    }

    func testADecisionCarriesTheSnapshotThePersonConfirmed() async throws {
        let api = StubAPI()
        let model = await model(api, snapshot: "abc1234@1700000460000")
        let shown = try XCTUnwrap(model.cards.first)
        XCTAssertEqual(shown.verification?.snapshot, "abc1234@1700000460000")
        await model.perform(.approve, on: shown)
        XCTAssertEqual(api.actionCalls, [.init(runId: "run_a", action: .approve, body: ["snapshot": "abc1234@1700000460000"])])
    }

    func testAConfirmationOfAnOlderCommitOrWaitSendsNothing() async throws {
        for moved in ["bbbbbbb@1700000460000", "abc1234@1700000520000"] {
            let api = StubAPI()
            let model = await model(api, snapshot: "abc1234@1700000460000")
            // The confirmation is open on this card when the run completes another round.
            let shown = try XCTUnwrap(model.cards.first)
            api.setRunPage("run_a", accessPage(moved))
            await model.refresh()
            for action in [RunAction.approve, .decline] {
                await model.perform(action, on: shown)
                XCTAssertEqual(api.actionCalls, [], "\(action) of what was shown must not become a decision on \(moved)")
                XCTAssertEqual(model.outcome?.result, .refused)
                XCTAssertTrue(model.outcome?.message.contains("Nothing was sent") == true)
            }
            // Deciding on the card as it is now is a decision on the new snapshot.
            await model.perform(.approve, on: try XCTUnwrap(model.cards.first))
            XCTAssertEqual(api.actionCalls, [.init(runId: "run_a", action: .approve, body: ["snapshot": moved])])
        }
    }

    func testAStaleSnapshotRefusedByTheHarnessIsReportedInItsWords() async throws {
        let api = StubAPI()
        let model = await model(api, snapshot: "abc1234@1700000460000")
        // The run moves on between the last read and the press: only the harness can know.
        api.onAction = { _ in throw HarnessError.conflict("This run moved on since you looked: it has a new reviewed commit or a new approval wait. Look at it again before deciding.") }
        await model.perform(.approve, on: try XCTUnwrap(model.cards.first))
        XCTAssertEqual(api.actionCalls.count, 1)
        XCTAssertEqual(model.outcome?.result, .refused)
        XCTAssertTrue(model.outcome?.message.contains("moved on") == true)
    }
}

@MainActor
final class DismissTests: XCTestCase {
    private let blocked = #"""
    {"active":[{"id":"t1","summary":"Daily review","kind":"agent","status":"blocked","updatedAt":"2026-11-01T00:00:00.000Z","dismissable":true},
               {"id":"t2","summary":"Daily review","kind":"agent","status":"blocked","updatedAt":"2026-12-02T00:00:00.000Z","dismissable":true},
               {"id":"t3","summary":"Other","kind":"agent","status":"blocked","updatedAt":"2026-11-20T00:00:00.000Z"}]}
    """#

    func testDismissIsOnlyOfferedWhereTheHarnessSaysAndTakesTheEarlierRecordsAlong() async throws {
        let api = StubAPI()
        api.workJSON = blocked
        let model = ProjectAttention(channelId: "C1", api: api)
        await model.refresh()
        let other = try XCTUnwrap(model.cards.first { $0.id == "task:t3" })
        XCTAssertNil(other.dismissTaskId)
        await model.dismiss(other)
        XCTAssertEqual(api.dismissCalls, [], "not offered means not sent")

        let daily = try XCTUnwrap(model.cards.first { $0.id == "task:t2" })
        XCTAssertEqual(daily.dismissTaskId, "t2")
        XCTAssertTrue(daily.whereDecided.contains("dismiss it"))
        api.onDismiss = { [api] _ in
            api.workJSON = #"{"active":[{"id":"t3","summary":"Other","kind":"agent","status":"blocked","updatedAt":"2026-11-20T00:00:00.000Z"}]}"#
            return ActionReceipt(message: "Dismissed, with 1 earlier record of the same work.")
        }
        async let first: Void = model.dismiss(daily)
        async let second: Void = model.dismiss(daily)
        _ = await (first, second)
        XCTAssertEqual(api.dismissCalls, [.init(taskId: "t2", alike: ["t1"])], "the newest record, once, naming the ones it stands for")
        XCTAssertEqual(model.outcome?.label, "Dismissed")
        XCTAssertEqual(model.outcome?.result, .done)
        XCTAssertEqual(model.cards.map(\.id), ["task:t3"])
        await model.dismiss(daily)
        XCTAssertEqual(api.dismissCalls.count, 1, "a stale card sends nothing")
    }

    func testADismissalNamesOnlyTheRecordsTheConfirmedCardStoodFor() async throws {
        let api = StubAPI()
        api.workJSON = blocked
        let model = ProjectAttention(channelId: "C1", api: api)
        await model.refresh()
        let confirmed = try XCTUnwrap(model.cards.first { $0.id == "task:t2" })
        XCTAssertEqual(confirmed.earlierIds, ["t1"])
        // While the confirmation is on screen, an older record of the same work turns up in the list.
        api.workJSON = blocked.replacingOccurrences(of: #"{"active":["#, with: #"{"active":[{"id":"t0","summary":"Daily review","kind":"agent","status":"blocked","updatedAt":"2026-10-01T00:00:00.000Z","dismissable":true},"#)
        await model.refresh()
        XCTAssertEqual(model.cards.first { $0.id == "task:t2" }?.earlier, 2)
        await model.dismiss(confirmed)
        XCTAssertEqual(api.dismissCalls, [.init(taskId: "t2", alike: ["t1"])], "the record that arrived after the person looked is not named")
    }

    func testARefusedDismissalKeepsTheHarnessWordsAndTheCard() async throws {
        let api = StubAPI()
        api.workJSON = blocked
        let model = ProjectAttention(channelId: "C1", api: api)
        await model.refresh()
        api.onDismiss = { _ in throw HarnessError.conflict("That task is no longer waiting on anyone, so there is nothing to dismiss.") }
        await model.dismiss(try XCTUnwrap(model.cards.first { $0.id == "task:t2" }))
        XCTAssertEqual(model.outcome?.result, .refused)
        XCTAssertEqual(model.outcome?.message, "That task is no longer waiting on anyone, so there is nothing to dismiss.")
        XCTAssertEqual(model.cards.count, 2)
    }

    func testADismissalIsAPostToTheTaskActionRoute() async throws {
        var transport = StubTransport()
        transport.respond = { _ in (200, #"{"ok":true,"message":"Dismissed."}"#) }
        let api = HTTPHarnessAPI(endpoint: HarnessEndpoint(baseURL: URL(string: "https://harness.example.test")!, token: "tok"), transport: transport)
        let receipt = try await api.dismissTask(channelId: "C1", taskId: "t2", alike: ["t1"])
        XCTAssertEqual(receipt.message, "Dismissed.")
        let request = try XCTUnwrap(transport.log.requests.first)
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url?.path, "/console2/api/v1/channels/C1/tasks/t2/actions/dismiss")
        XCTAssertEqual(request.value(forHTTPHeaderField: "x-console-action"), "1")
        XCTAssertEqual(request.value(forHTTPHeaderField: "content-type"), "application/json")
        XCTAssertEqual(try JSONDecoder().decode([String: [String]].self, from: XCTUnwrap(request.httpBody)), ["alike": ["t1"]])
    }
}

final class ActionWireTests: XCTestCase {
    func testAnActionIsAPostToTheConsolesActionRouteWithItsHeader() async throws {
        var transport = StubTransport()
        transport.respond = { _ in (200, #"{"ok":true,"message":"Retrying.","runId":"run_b"}"#) }
        let api = HTTPHarnessAPI(endpoint: HarnessEndpoint(baseURL: URL(string: "https://harness.example.test")!, token: "tok"), transport: transport)
        let receipt = try await api.workflowAction(channelId: "C1", runId: "run_b", action: .restartFrom, body: ["stage": "build"])
        XCTAssertEqual(receipt, ActionReceipt(message: "Retrying.", runId: "run_b"))
        let request = try XCTUnwrap(transport.log.requests.first)
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url?.path, "/console2/api/v1/channels/C1/workflows/run_b/actions/restart_from")
        XCTAssertEqual(request.value(forHTTPHeaderField: "x-console-action"), "1")
        XCTAssertEqual(request.value(forHTTPHeaderField: "content-type"), "application/json")
        XCTAssertEqual(request.value(forHTTPHeaderField: "cf-access-token"), "tok")
        XCTAssertNil(request.value(forHTTPHeaderField: "cookie"))
        XCTAssertEqual(try JSONDecoder().decode([String: String].self, from: XCTUnwrap(request.httpBody)), ["stage": "build"])
    }

    func testRefusalsKeepTheHarnessWords() async throws {
        for (status, expected) in [(409, HarnessError.conflict("Already decided.")), (403, .forbidden("Already decided.")), (404, .notFound("Already decided."))] {
            var transport = StubTransport()
            transport.respond = { _ in (status, #"{"error":"Already decided."}"#) }
            let api = HTTPHarnessAPI(endpoint: HarnessEndpoint(baseURL: URL(string: "http://127.0.0.1:1")!), transport: transport)
            do { _ = try await api.workflowAction(channelId: "C1", runId: "r", action: .abort, body: [:]); XCTFail("expected a refusal") } catch let error as HarnessError { XCTAssertEqual(error, expected) }
            XCTAssertEqual(transport.log.requests.count, 1, "a refused action is not sent again")
        }
    }

    func testTheMergeVerificationIsKeptOnlyFromAVerifyAnswerAndSentBack() async throws {
        let value = String(repeating: "a", count: 43)
        var transport = StubTransport()
        transport.respond = { _ in (200, #"{"ok":true,"message":"ok","run":{"runId":"r"}}"#) }
        transport.headers = { request in
            let path = request.url?.path ?? ""
            if path.hasSuffix("/actions/verify_approver") { return ["Set-Cookie": "harness-merge-verification=\(value); Path=/console2/api/v1/; HttpOnly; SameSite=Strict; Max-Age=600"] }
            // Anything else that tries to set it is ignored, as is a malformed value.
            return ["Set-Cookie": "harness-merge-verification=\(String(repeating: "b", count: 43))"]
        }
        let api = HTTPHarnessAPI(endpoint: HarnessEndpoint(baseURL: URL(string: "http://127.0.0.1:1")!), transport: transport)
        _ = try await api.workflowAction(channelId: "C1", runId: "r", action: .retry, body: [:])
        _ = try await api.workflowRun(channelId: "C1", runId: "r")
        XCTAssertTrue(transport.log.requests.allSatisfy { $0.value(forHTTPHeaderField: "cookie") == nil })
        _ = try await api.workflowAction(channelId: "C1", runId: "r", action: .verifyApprover, body: [:])
        _ = try await api.workflowRun(channelId: "C1", runId: "r")
        _ = try await api.workflowAction(channelId: "C1", runId: "r", action: .approve, body: [:])
        XCTAssertEqual(transport.log.requests.suffix(2).map { $0.value(forHTTPHeaderField: "cookie") }, ["harness-merge-verification=\(value)", "harness-merge-verification=\(value)"])

        let session = MergeVerificationSession()
        session.adopt(setCookie: "harness-merge-verification=short; Path=/")
        session.adopt(setCookie: "other=\(value)")
        session.adopt(setCookie: nil)
        XCTAssertNil(session.cookie)
    }
}

final class SlackTextTests: XCTestCase {
    func testAJobBlockedOnEveryRunIsOneCardForItsLatestRun() throws {
        let work = try JSONDecoder().decode(WorkOverview.self, from: Data(#"""
        {"active":[{"id":"t1","summary":"Daily review","kind":"agent","status":"blocked","threadKey":"1.1","detail":"old","updatedAt":"2026-11-01T00:00:00.000Z"},
                   {"id":"t2","summary":"Daily review","kind":"agent","status":"blocked","threadKey":"1.2","detail":"new","updatedAt":"2026-12-02T00:00:00.000Z"},
                   {"id":"t3","summary":"Other","kind":"agent","status":"blocked","threadKey":"1.3","updatedAt":"2026-11-20T00:00:00.000Z"}]}
        """#.utf8))
        let cards = Attention.cards(work: work, workflows: WorkflowsOverview())
        XCTAssertEqual(cards.map(\.id), ["task:t3", "task:t2"])
        XCTAssertEqual(cards[1].earlier, 1)
        XCTAssertEqual(cards[1].explanation, "new")
        XCTAssertEqual(cards[0].earlier, 0)
    }

    func testSlackLinksAndMentionsReadAsThePersonSawThem() {
        XCTAssertEqual(DisplayText.slack("mail <mailto:me@example.com|me@example.com>: U1"), "mail me@example.com: U1")
        XCTAssertEqual(DisplayText.slack("see <https://example.com/a|the doc> and <https://example.com/b>"), "see the doc (https://example.com/a) and https://example.com/b")
        XCTAssertEqual(DisplayText.slack("<https://example.com|https://example.com>"), "https://example.com")
        XCTAssertEqual(DisplayText.slack("<@U0ABC> in <#C1|general> <!here>"), "@U0ABC in #general @here")
        XCTAssertEqual(DisplayText.slack("Array<String> and a < b > c"), "Array<String> and a < b > c")
        XCTAssertEqual(DisplayText.userMessage("<@U1> says:\n\nask <mailto:a@b.co|a@b.co>").body, "ask a@b.co")
    }

    func testASlackStyleLinkInAssistantTextBecomesAMarkdownLink() {
        XCTAssertEqual(DisplayText.slackLinksAsMarkdown("Filed <https://github.com/o/r/issues/33|#33> for it"), "Filed [#33](https://github.com/o/r/issues/33) for it")
        XCTAssertEqual(DisplayText.slackLinksAsMarkdown("a | b and <https://x.io>"), "a | b and <https://x.io>")
    }

    func testACardThatHasWaitedWeeksIsToldApartFromAFreshOne() {
        let now = Date(timeIntervalSince1970: 2_000_000_000)
        var card = DecisionCard(id: "task:1", kind: .blocked, title: "Work is blocked", work: "w", explanation: nil, revision: nil, ways: [], since: now.addingTimeInterval(-3 * 86_400), threadKey: nil, link: nil)
        XCTAssertFalse(card.isLongWaiting(now: now))
        card.since = now.addingTimeInterval(-60 * 86_400)
        XCTAssertTrue(card.isLongWaiting(now: now))
        card.since = nil
        XCTAssertFalse(card.isLongWaiting(now: now))
    }
}
