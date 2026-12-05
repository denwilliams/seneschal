import XCTest
@testable import SeneschalCore

final class ConversationStateTests: XCTestCase {
    func testReadingTheSamePageTwiceShowsEachEntryOnce() {
        var state = ConversationState()
        let entries = [entry(1, .user, "hi"), entry(2, .assistant, "hello"), entry(2, .assistant, "and more", key: "2.1")]
        state.applyNewest(page(entries))
        state.applyNewest(page(entries))
        XCTAssertEqual(state.entries.map(\.key), ["1", "2", "2.1"])
    }

    func testAToolCallSettlesInPlace() {
        var state = ConversationState()
        state.applyNewest(page([entry(2, .assistant, "", tools: [ToolCallCard(callId: "c1", name: "bash", status: .pending)])], running: true))
        state.applyNewest(page([entry(2, .assistant, "", tools: [ToolCallCard(callId: "c1", name: "bash", status: .ok)])]))
        XCTAssertEqual(state.entries.count, 1)
        XCTAssertEqual(state.entries[0].toolCalls?.first?.status, .ok)
    }

    func testPagingOlderKeepsOrderAndCursor() {
        var state = ConversationState()
        state.applyNewest(page([entry(5, .user, "e"), entry(6, .assistant, "f")], nextBefore: 5))
        XCTAssertEqual(state.olderCursor, 5)
        state.applyOlder(page([entry(3, .user, "c"), entry(4, .assistant, "d")], nextBefore: 3))
        XCTAssertEqual(state.entries.map(\.entryId), [3, 4, 5, 6])
        XCTAssertEqual(state.olderCursor, 3)
        // A later re-read of the newest page must not reset the cursor to the newest page's own.
        state.applyNewest(page([entry(5, .user, "e"), entry(6, .assistant, "f"), entry(7, .user, "g")], nextBefore: 5))
        XCTAssertEqual(state.entries.map(\.entryId), [3, 4, 5, 6, 7])
        XCTAssertEqual(state.olderCursor, 3)
        state.applyOlder(page([entry(1, .user, "a"), entry(2, .assistant, "b")]))
        XCTAssertNil(state.olderCursor)
    }

    func testHistoryInMemoryIsBounded() {
        var state = ConversationState(maxEntries: 4)
        state.applyNewest(page((1...10).map { entry($0, .user, "m\($0)") }))
        XCTAssertEqual(state.entries.map(\.entryId), [7, 8, 9, 10])
        XCTAssertEqual(state.olderCursor, 7, "what was dropped can be paged in again")
        state.applyOlder(page((3...6).map { entry($0, .user, "m\($0)") }, nextBefore: 3))
        XCTAssertEqual(state.entries.count, 4)
        XCTAssertEqual(state.entries.first?.entryId, 3)
    }

    func testTrimNeverSplitsADurableEntry() {
        var state = ConversationState(maxEntries: 2)
        state.applyNewest(page([entry(1, .user, "a"), entry(2, .assistant, "b"), entry(2, .assistant, "c", key: "2.1"), entry(2, .assistant, "d", key: "2.2")]))
        XCTAssertEqual(state.entries.map(\.key), ["2", "2.1", "2.2"])
        XCTAssertEqual(state.olderCursor, 2)
    }

    func testAStreamedResponseSettlesIntoHistoryWithoutASecondCopy() {
        var state = ConversationState()
        state.applyNewest(page([entry(1, .user, "question")], running: true))
        state.apply(ThreadLiveEvent(kind: .messageStart))
        state.apply(ThreadLiveEvent(kind: .textDelta, delta: "The ans"))
        state.apply(ThreadLiveEvent(kind: .toolStart, callId: "c1", name: "read"))
        state.apply(ThreadLiveEvent(kind: .toolEnd, callId: "c1", name: "read", isError: false))
        state.apply(ThreadLiveEvent(kind: .textDelta, delta: "wer"))
        XCTAssertEqual(state.draft?.text, "The answer")
        XCTAssertEqual(state.draft?.tools.map(\.status), [.ok])
        state.apply(ThreadLiveEvent(kind: .messageEnd))
        // History read before the store persisted the message: the preview stays, so the answer does not blink out.
        state.applyNewest(page([entry(1, .user, "question")], running: true))
        XCTAssertEqual(state.draft?.text, "The answer")
        // History now has it: exactly one copy remains, the durable one.
        state.applyNewest(page([entry(1, .user, "question"), entry(2, .assistant, "The answer")], running: false))
        XCTAssertNil(state.draft)
        XCTAssertEqual(state.entries.filter { $0.text == "The answer" }.count, 1)
    }

    func testDuplicateToolEventsDoNotDuplicateCards() {
        var state = ConversationState()
        state.apply(ThreadLiveEvent(kind: .messageStart))
        state.apply(ThreadLiveEvent(kind: .toolStart, callId: "c1", name: "bash"))
        state.apply(ThreadLiveEvent(kind: .toolStart, callId: "c1", name: "bash"))
        XCTAssertEqual(state.draft?.tools.count, 1)
    }

    func testReconnectMidResponseDropsThePreviewAndMarksWhatFollowsAsPartial() {
        var state = ConversationState()
        state.applyNewest(page([entry(1, .user, "question")], running: true))
        state.apply(ThreadLiveEvent(kind: .messageStart))
        state.apply(ThreadLiveEvent(kind: .textDelta, delta: "Half of an ans"))
        state.connectionReset()
        XCTAssertNil(state.draft)
        // Reattached part-way through the same message: no `message_start` is replayed.
        state.apply(ThreadLiveEvent(kind: .textDelta, delta: "wer."))
        XCTAssertEqual(state.draft?.partial, true)
        XCTAssertEqual(state.draft?.text, "wer.")
        state.apply(ThreadLiveEvent(kind: .messageEnd))
        state.applyNewest(page([entry(1, .user, "question"), entry(2, .assistant, "Half of an answer.")]))
        XCTAssertNil(state.draft)
        XCTAssertEqual(state.entries.count, 2)
    }

    func testADraftSeenBeforeHistoryLoadsIsNotMistakenForOldHistory() {
        var state = ConversationState()
        state.apply(ThreadLiveEvent(kind: .textDelta, delta: "mid-turn"))
        state.applyNewest(page([entry(1, .user, "q"), entry(2, .assistant, "earlier answer"), entry(3, .user, "q2")], running: true))
        XCTAssertNotNil(state.draft, "an older assistant entry must not swallow the live preview")
        state.apply(ThreadLiveEvent(kind: .messageEnd))
        state.applyNewest(page([entry(3, .user, "q2")], running: true))
        XCTAssertNotNil(state.draft)
        state.applyNewest(page([entry(3, .user, "q2"), entry(4, .assistant, "mid-turn and the rest")], running: false))
        XCTAssertNil(state.draft)
    }

    func testAStalePreviewIsDroppedWhenTheServerSaysTheTurnIsOver() {
        var state = ConversationState()
        state.apply(ThreadLiveEvent(kind: .messageStart))
        state.apply(ThreadLiveEvent(kind: .textDelta, delta: "lost"))
        state.applyNewest(page([entry(1, .user, "q")], running: false))
        XCTAssertNil(state.draft)
    }

    func testOutgoingIsConfirmedByTheServersOwnRecord() {
        var state = ConversationState()
        state.enqueue(OutgoingMessage(id: "k1", text: "do it", createdAt: Date()))
        state.enqueue(OutgoingMessage(id: "k1", text: "do it", createdAt: Date()))
        XCTAssertEqual(state.outgoing.count, 1)
        state.setDelivery(.accepted(queued: false), for: "k1")
        XCTAssertTrue(state.isBusy)
        // Text alone is not confirmation: someone else may have said the same words.
        state.applyNewest(page([entry(1, .user, "do it")]))
        XCTAssertEqual(state.outgoing.count, 1)
        state.applyNewest(page([entry(1, .user, "do it"), entry(2, .user, "do it", requestId: "k1")]))
        XCTAssertTrue(state.outgoing.isEmpty)
        XCTAssertEqual(state.entries.count, 2)
    }

    func testAnUnavailableConversationSaysWhy() {
        var state = ConversationState()
        state.applyNewest(TranscriptResponse(channelId: "C1", threadKey: "main", available: false, reason: "The store is not open."))
        XCTAssertFalse(state.available)
        XCTAssertEqual(state.unavailableReason, "The store is not open.")
        XCTAssertTrue(state.loadedOnce)
    }
}
