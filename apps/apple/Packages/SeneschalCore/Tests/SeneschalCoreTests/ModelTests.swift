import XCTest
@testable import SeneschalCore

/// A one-shot response gate that deliberately ignores cancellation, like a read already returning a result.
private actor TranscriptReadGate {
    private var open = false
    private var waiter: CheckedContinuation<Void, Never>?

    func wait() async {
        guard !open else { return }
        await withCheckedContinuation { waiter = $0 }
    }

    func release() {
        open = true
        waiter?.resume()
        waiter = nil
    }
}

@MainActor
final class ConversationModelTests: XCTestCase {
    private func model(_ api: StubAPI, draft: String = "") -> ConversationModel {
        ConversationModel(channelId: "C1", threadKey: "main", api: api, timing: .immediate, initialDraft: draft)
    }

    func testFollowingReadsHistoryAndStreamsAResponse() async {
        let api = StubAPI()
        api.entries = [entry(1, .user, "q")]
        let model = model(api)
        model.start()
        await waitUntil("history loaded") { model.state.entries.count == 1 && model.connection == .live }
        api.running = true
        api.emit(ThreadLiveEvent(kind: .messageStart))
        api.emit(ThreadLiveEvent(kind: .textDelta, delta: "Hel"))
        api.emit(ThreadLiveEvent(kind: .textDelta, delta: "lo"))
        await waitUntil("preview streamed") { model.state.draft?.text == "Hello" }
        api.entries.append(entry(2, .assistant, "Hello"))
        api.running = false
        api.emit(ThreadLiveEvent(kind: .messageEnd))
        await waitUntil("response settled into history") { model.state.draft == nil && model.state.entries.count == 2 }
        XCTAssertEqual(model.state.entries.last?.text, "Hello")
        XCTAssertTrue(api.sendAttempts.isEmpty, "following a conversation must never submit anything")
        model.stop()
    }

    func testReconnectRereadsHistoryAndNeverShowsAResponseTwice() async {
        let api = StubAPI()
        api.entries = [entry(1, .user, "q")]
        api.running = true
        let model = model(api)
        model.start()
        await waitUntil("live") { model.connection == .live && model.state.loadedOnce }
        api.emit(ThreadLiveEvent(kind: .messageStart))
        api.emit(ThreadLiveEvent(kind: .textDelta, delta: "The whole ans"))
        await waitUntil("preview") { model.state.draft != nil }
        // The connection drops; the turn finishes on the server while the app is away.
        api.entries.append(entry(2, .assistant, "The whole answer"))
        api.running = false
        api.dropStream(error: HarnessError.transport("connection lost"))
        await waitUntil("reconnected") { api.eventsOpened == 2 && model.connection == .live }
        await waitUntil("history is the only copy") { model.state.draft == nil && model.state.entries.count == 2 }
        XCTAssertEqual(model.state.entries.filter { $0.role == .assistant }.map(\.text), ["The whole answer"])
        XCTAssertTrue(api.sendAttempts.isEmpty, "reconnecting must not resend or start anything")
        model.stop()
    }

    func testInFlightRefreshCannotRestoreTranscriptWhileReconnecting() async {
        let api = StubAPI(), stale = TranscriptReadGate()
        api.sendHello = false
        api.entries = [entry(1, .assistant, "Synthetic pre-disconnect history")]
        api.beforeTranscriptReturns = { read in if read == 2 { await stale.wait() } }
        let model = model(api)
        model.start()
        defer { model.stop() }
        await waitUntil("initial stream") { api.eventsOpened == 1 }
        api.emit(ConsoleEvent(type: .hello))
        await waitUntil("initial baseline") { model.state.loadedOnce }

        // A caller-owned refresh has no link to the model's scheduled refresh task.
        api.entries.append(entry(9, .assistant, "Synthetic entry only the old read saw"))
        let refresh = Task { await model.refresh() }
        await waitUntil("old page captured") { api.transcriptReads == 2 }
        api.dropStream()
        await waitUntil("reopened stream without hello") { api.eventsOpened == 2 }
        if case .reconnecting = model.connection {} else { XCTFail("expected reconnecting before hello") }
        XCTAssertEqual(model.state.entries.map(\.entryId), [1], "what was on screen stays readable while the stream is reopened")

        await stale.release()
        await refresh.value
        XCTAssertEqual(model.state.entries.map(\.entryId), [1], "a page read on the old stream must not be applied")

        await model.refresh()
        XCTAssertEqual(api.transcriptReads, 2, "a new read must wait for the replacement stream's hello")
        XCTAssertEqual(model.state.entries.map(\.entryId), [1])

        api.entries = [entry(2, .assistant, "Synthetic replacement baseline")]
        api.emit(ConsoleEvent(type: .hello))
        await waitUntil("replacement baseline") { model.state.entries.map(\.entryId) == [2] }
        XCTAssertTrue(model.state.loadedOnce, "the new baseline replaces the old history; it is not merged into it")
    }

    func testReconnectBaselineDoesNotWaitForStaleScheduledReadOrReuseOldPagination() async {
        let api = StubAPI(), older = TranscriptReadGate(), scheduled = TranscriptReadGate()
        api.sendHello = false
        api.pageSize = 1
        api.entries = [entry(1, .assistant, "Synthetic older entry"), entry(2, .assistant, "Synthetic newest entry")]
        api.beforeTranscriptReturns = { read in
            if read == 2 { await older.wait() }
            if read == 3 { await scheduled.wait() }
        }
        let model = model(api)
        model.start()
        defer { model.stop() }
        await waitUntil("initial stream") { api.eventsOpened == 1 }
        api.emit(ConsoleEvent(type: .hello))
        await waitUntil("initial cursor") { model.state.olderCursor == 2 }

        let pagination = Task { await model.loadOlder() }
        await waitUntil("older page captured") { api.transcriptReads == 2 }
        model.requestRefresh()
        await waitUntil("scheduled page captured") { api.transcriptReads == 3 }
        model.requestRefresh() // leave a follow-up queued on the connection that drops
        api.dropStream()
        await waitUntil("replacement stream") { api.eventsOpened == 2 }

        api.entries = [entry(3, .assistant, "Synthetic replacement baseline")]
        api.emit(ConsoleEvent(type: .hello))
        await waitUntil("fresh baseline while old reads are held") { model.state.entries.map(\.entryId) == [3] }
        XCTAssertFalse(model.isLoadingOlder)

        await older.release()
        await pagination.value
        XCTAssertEqual(model.state.entries.map(\.entryId), [3], "an old cursor cannot add entries to the new baseline")
        XCTAssertNil(model.state.olderCursor)
        await scheduled.release()
    }

    func testServerClosingTheStreamIsFollowedByAReconnect() async {
        let api = StubAPI()
        let model = model(api)
        model.start()
        await waitUntil("live") { model.connection == .live }
        api.dropStream()
        await waitUntil("reopened") { api.eventsOpened >= 2 && model.connection == .live }
        model.stop()
        XCTAssertEqual(model.connection, .idle)
    }

    func testRoutineStreamRenewalIsQuietKeepsHistoryAndAnUnconfirmedMessage() async {
        let api = StubAPI()
        api.entries = [entry(1, .assistant, "Synthetic earlier reply")]
        // The first send never gets an answer while the stream renews; the message must not vanish from the screen.
        api.onSend = { attempt, _ in if attempt == 1 { throw HarnessError.transport("The request timed out.") } }
        var timing = ConversationTiming(reconnectDelay: { _ in .seconds(60) }, uncertainRetryDelay: { _ in .seconds(60) })
        timing.routineStreamLife = .zero
        let model = ConversationModel(channelId: "C1", threadKey: "main", api: api, timing: timing)
        model.start()
        defer { model.stop() }
        await waitUntil("live") { model.connection == .live && model.state.loadedOnce }
        model.composerText = "hi"
        let id = model.send()
        await waitUntil("unconfirmed") { model.state.outgoing.first?.delivery == .uncertain }

        // The harness closes every stream after a minute. That is not a fault: no backoff, no banner, nothing blanked.
        api.dropStream()
        await waitUntil("reopened at once") { api.eventsOpened == 2 && model.connection == .live }
        XCTAssertNil(model.reconnectNotice)
        await waitUntil("fresh baseline") { api.transcriptReads >= 2 }
        await settle()
        XCTAssertEqual(model.state.entries.map(\.entryId), [1])
        XCTAssertEqual(model.state.outgoing.map(\.id), [id], "a message still being delivered survives the renewal")
        XCTAssertEqual(model.composerText, "")
    }

    func testAStreamThatFailsStraightAwayBacksOffAndSaysWhy() async {
        let api = StubAPI()
        api.sendHello = false
        let model = ConversationModel(channelId: "C1", threadKey: "main", api: api, timing: ConversationTiming(reconnectDelay: { _ in .seconds(60) }))
        model.start()
        defer { model.stop() }
        await waitUntil("opened") { api.eventsOpened == 1 }
        api.dropStream(error: HarnessError.transport("offline"))
        await waitUntil("notice") { model.reconnectNotice != nil }
        await settle()
        XCTAssertEqual(api.eventsOpened, 1, "a stream that never worked is not reopened in a tight loop")
    }

    func testResyncDropsThePreviewAndRereads() async {
        let api = StubAPI()
        let model = model(api)
        model.start()
        await waitUntil("live") { model.connection == .live && model.state.loadedOnce }
        api.emit(ThreadLiveEvent(kind: .textDelta, delta: "stale"))
        await waitUntil("preview") { model.state.draft != nil }
        let reads = api.transcriptReads
        api.emit(ConsoleEvent(type: .resync))
        await waitUntil("re-read") { model.state.draft == nil && api.transcriptReads > reads }
        model.stop()
    }

    func testSendingIsConfirmedByHistoryAndClearsTheComposer() async {
        let api = StubAPI()
        let model = model(api, draft: "  ship it  ")
        model.start()
        await waitUntil("live") { model.connection == .live }
        let id = model.send()
        XCTAssertEqual(model.composerText, "")
        XCTAssertEqual(model.state.outgoing.map(\.text), ["ship it"])
        await waitUntil("confirmed by the server's record") { model.state.outgoing.isEmpty && model.state.entries.contains { $0.requestId == id } }
        XCTAssertEqual(api.admitted.count, 1)
        XCTAssertNil(model.send(), "an empty composer sends nothing")
        model.stop()
    }

    func testALostAnswerIsReconciledWithTheSameKeyAndAdmitsOnce() async {
        let api = StubAPI()
        api.loseAnswerForAttempts = [1]
        let model = model(api, draft: "run the migration")
        let id = model.send()!
        await waitUntil("delivered") { model.state.outgoing.isEmpty || model.state.outgoing.first?.delivery == .accepted(queued: false) }
        XCTAssertEqual(api.sendAttempts.map(\.key), [id, id], "the retry is the same request, not a new one")
        XCTAssertEqual(api.admitted.count, 1, "the server ran it once")
        XCTAssertEqual(api.entries.filter { $0.role == .user }.count, 1)
    }

    func testWhenDeliveryCannotBeConfirmedItSaysSoAndRetryKeepsTheKey() async {
        let api = StubAPI()
        api.onSend = { attempt, _ in if attempt <= 3 { throw HarnessError.transport("offline") } }
        let model = model(api, draft: "hello")
        let id = model.send()!
        await waitUntil("gave up for now") { if case .failed = model.state.outgoing.first?.delivery { return true } else { return false } }
        XCTAssertEqual(api.sendAttempts.count, 3)
        XCTAssertTrue(api.admitted.isEmpty)
        model.retry(id)
        await waitUntil("delivered on retry") { model.state.outgoing.first?.delivery == .accepted(queued: false) || model.state.outgoing.isEmpty }
        XCTAssertEqual(Set(api.sendAttempts.map(\.key)), [id])
        XCTAssertEqual(api.admitted.count, 1)
    }

    func testARefusalIsShownAndNotRetried() async {
        for refusal in [HarnessError.unauthorized, .forbidden("You are not allowed in this project."), .conflict("That thread is closed."), .unsupported] {
            let api = StubAPI()
            api.onSend = { _, _ in throw refusal }
            let model = model(api, draft: "hello")
            let id = model.send()!
            await waitUntil("refused") { model.state.outgoing.first?.delivery == .failed(refusal.userMessage) }
            await settle()
            XCTAssertEqual(api.sendAttempts.count, 1, "a refusal is an answer; it is not retried automatically")
            XCTAssertTrue(api.admitted.isEmpty)
            model.discard(id)
            XCTAssertTrue(model.state.outgoing.isEmpty)
        }
    }

    func testAnAuthorizationErrorOnReadIsSurfaced() async {
        let api = StubAPI()
        api.transcriptError = .unauthorized
        let model = model(api)
        await model.refresh()
        XCTAssertEqual(model.loadError, .unauthorized)
        api.transcriptError = nil
        await model.refresh()
        XCTAssertNil(model.loadError)
    }

    func testOlderPagesLoadOnDemand() async {
        let api = StubAPI()
        api.pageSize = 3
        api.entries = (1...8).map { entry($0, .user, "m\($0)") }
        let model = model(api)
        await model.refresh()
        XCTAssertEqual(model.state.entries.map(\.entryId), [6, 7, 8])
        await model.loadOlder()
        await model.loadOlder()
        XCTAssertEqual(model.state.entries.map(\.entryId), Array(1...8))
        XCTAssertNil(model.state.olderCursor)
        let reads = api.transcriptReads
        await model.loadOlder()
        XCTAssertEqual(api.transcriptReads, reads)
    }
}

@MainActor
final class AppModelTests: XCTestCase {
    private func tree() -> TreeResponse {
        TreeResponse(generatedAt: "now", harnessName: "seneschal", channels: [
            TreeChannel(id: "D1", isDm: true, nodes: []),
            TreeChannel(id: "C1", name: "dev", nodes: [TreeNode(id: "main", kind: .main, label: "main", state: .idle), TreeNode(id: "1700.1", kind: .thread, label: "Build it", state: .blocked)]),
            TreeChannel(id: "C2", name: "home", nodes: []),
            TreeChannel(id: "pending-name", linkable: false),
        ])
    }

    private func app(_ api: StubAPI, _ settings: InMemorySettings = InMemorySettings()) -> AppModel {
        api.treeValue = tree()
        return AppModel(settings: settings, timing: .immediate, pollInterval: nil, makeAPI: { _ in api })
    }

    func testConnectListsProjectsAndFollowsTheMainConversation() async {
        let api = StubAPI()
        let settings = InMemorySettings()
        let app = app(api, settings)
        await app.connect(to: "127.0.0.1:3012")
        XCTAssertEqual(app.phase, .connected)
        XCTAssertEqual(app.projects.map(\.id), ["D1", "C1", "C2"], "a configured name with no channel yet has nothing to open")
        XCTAssertEqual(app.selectedProjectId, "C1", "the first project that can be read, not a direct message")
        XCTAssertEqual(settings.values["serverURL"], "http://127.0.0.1:3012")
        await waitUntil("main conversation followed") { app.mainConversation?.connection == .live }
        XCTAssertEqual(api.eventsOpened, 1)
        XCTAssertTrue(api.sendAttempts.isEmpty)
    }

    func testABadAddressOrUnreachableHarnessIsReported() async {
        let api = StubAPI()
        let app = app(api)
        await app.connect(to: "ftp://nope")
        guard case .failed = app.phase else { return XCTFail("expected a failure") }
        api.capabilitiesResult = .failure(.forbidden("Origin not allowed"))
        await app.connect(to: "http://h")
        XCTAssertEqual(app.phase, .failed(.forbidden("Origin not allowed")))
        XCTAssertNil(app.mainConversation)
    }

    func testRelaunchRestoresOnlyServerWithoutPrivateDraftsOrOpenViews() async {
        let api = StubAPI()
        let settings = InMemorySettings()
        let first = app(api, settings)
        await first.connect(to: "http://h")
        first.select(project: "C1")
        first.open(thread: "1700.1")
        first.mainConversation?.composerText = "half a thought for main"
        first.threadConversation?.composerText = "a reply for the thread"
        first.disconnectForRelaunch()

        let second = AppModel(settings: settings, timing: .immediate, pollInterval: nil, makeAPI: { _ in api })
        await second.restore()
        XCTAssertEqual(second.phase, .connected)
        XCTAssertEqual(second.selectedProjectId, "C1")
        XCTAssertNil(second.openThreadKey)
        XCTAssertEqual(second.mainConversation?.composerText, "")
        XCTAssertNil(second.threadConversation)
        XCTAssertFalse(settings.values.keys.contains { $0.hasPrefix("draft.") })
        await settle()
        XCTAssertTrue(api.sendAttempts.isEmpty, "restoring must not start agent work")
    }

    func testDraftsNeverCrossProjectsOrConversations() async {
        let api = StubAPI()
        let app = app(api)
        await app.connect(to: "http://h")
        app.select(project: "C1")
        app.mainConversation?.composerText = "for dev"
        app.select(project: "C2")
        XCTAssertEqual(app.mainConversation?.composerText, "")
        XCTAssertEqual(app.mainConversation?.channelId, "C2")
        app.mainConversation?.composerText = "for home"
        app.mainConversation?.send()
        await waitUntil("sent") { api.admitted.count == 1 }
        XCTAssertEqual(api.entries.last?.text, "for home")
        app.select(project: "C1")
        XCTAssertEqual(app.mainConversation?.composerText, "for dev", "the unsent draft is still where it was typed")
    }

    func testOnlyWhatIsOnScreenIsFollowed() async {
        let api = StubAPI()
        let app = app(api)
        await app.connect(to: "http://h")
        let devMain = app.mainConversation
        app.open(thread: "1700.1")
        let thread = app.threadConversation
        XCTAssertEqual(thread?.threadKey, "1700.1")
        XCTAssertTrue(devMain?.isFollowing == true && thread?.isFollowing == true)
        app.select(project: "C2")
        XCTAssertFalse(devMain?.isFollowing ?? true)
        XCTAssertFalse(thread?.isFollowing ?? true)
        XCTAssertNil(app.openThreadKey)
        XCTAssertTrue(app.mainConversation?.isFollowing == true)
        app.select(project: "C1")
        XCTAssertEqual(app.openThreadKey, "1700.1", "each project remembers its open thread")
    }

    func testAReadOnlyHarnessExplainsWhyTheComposerIsOff() async {
        let api = StubAPI()
        api.capabilitiesResult = .success(.readOnly)
        let app = app(api)
        await app.connect(to: "http://h")
        XCTAssertFalse(app.canSend)
        XCTAssertNotNil(app.sendUnavailableReason)
    }

    func testATreeEventRefreshesTheProjectList() async {
        let api = StubAPI()
        let app = app(api)
        await app.connect(to: "http://h")
        await waitUntil("live") { app.mainConversation?.connection == .live }
        var changed = tree()
        changed.channels[1].state = .running
        api.treeValue = changed
        api.emit(ConsoleEvent(type: .tree))
        await waitUntil("project state updated") { app.selectedProject?.state == .running }
    }
}
