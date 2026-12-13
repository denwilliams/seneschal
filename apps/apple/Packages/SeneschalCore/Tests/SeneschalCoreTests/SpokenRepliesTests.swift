import XCTest
@testable import SeneschalCore

@MainActor
private final class StubSpeechOutput: SpeechOutput {
    var texts: [String] = []
    var stops = 0
    var startError: SpeechOutputError?
    var completions: [@MainActor (Result<Void, SpeechOutputError>) -> Void] = []
    func speak(_ text: String, completion: @escaping @MainActor (Result<Void, SpeechOutputError>) -> Void) throws {
        if let startError { throw startError }
        texts.append(text); completions.append(completion)
    }
    func stop() { stops += 1 }
}

private actor ReplyRecognizer: SpeechRecognizer {
    func prepare() async throws {}
    func transcribe(_ samples: [Float]) async throws -> String { "Synthetic dictated message" }
}

@MainActor
private final class ReplyCapture: AudioCapture {
    var speech: SpokenRepliesModel?
    func start() async throws { XCTAssertFalse(speech?.isSpeaking == true, "output stops BEFORE opening microphone") }
    func stop() -> [Float] { Array(repeating: 0.1, count: 16_000) }
}

@MainActor
final class SpokenRepliesTests: XCTestCase {
    private func arm(_ speech: SpokenRepliesModel, history: [TranscriptEntry] = []) {
        speech.setEnabled(true)
        speech.receive(page(history), epoch: speech.epoch)
    }
    private func complete(_ speech: SpokenRepliesModel, id: Int, text: String = "A new **answer**.") {
        speech.observe(.init(kind: .messageStart))
        speech.observe(.init(kind: .textDelta, delta: text))
        speech.observe(.init(kind: .messageEnd))
        speech.receive(page([entry(id, .assistant, text)]), epoch: speech.epoch)
    }

    func testTextOnlyDefaultEnableDisableAndHistoryStaySilent() async {
        let output = StubSpeechOutput(), speech = SpokenRepliesModel(output: StubSpeechOutput())
        XCTAssertFalse(speech.enabled)
        complete(speech, id: 1)
        XCTAssertFalse(speech.isSpeaking)
        let enabled = SpokenRepliesModel(output: output)
        arm(enabled, history: [entry(1, .assistant, "Old answer")])
        enabled.receive(page([entry(2, .assistant, "Refresh isn't permission to speak")]), epoch: enabled.epoch)
        XCTAssertTrue(output.texts.isEmpty)
        complete(enabled, id: 3)
        XCTAssertEqual(output.texts, ["A new answer."])
        enabled.setEnabled(false)
        XCTAssertFalse(enabled.isSpeaking)
        complete(enabled, id: 4)
        XCTAssertEqual(output.texts.count, 1)
    }

    func testCompletionWaitsForFinalHistoryNotChunksOrTools() async {
        let output = StubSpeechOutput()
        let model = SpokenRepliesModel(output: output)
        arm(model)
        model.observe(.init(kind: .messageStart))
        model.observe(.init(kind: .textDelta, delta: "provisional"))
        model.receive(page([entry(1, .assistant, "provisional")], running: true), epoch: model.epoch)
        XCTAssertTrue(output.texts.isEmpty)
        model.observe(.init(kind: .messageEnd))
        model.receive(page([entry(1, .assistant, "provisional")], running: true), epoch: model.epoch)
        XCTAssertTrue(output.texts.isEmpty)
        model.receive(page([entry(1, .assistant, "Final prose")]), epoch: model.epoch)
        XCTAssertEqual(output.texts, ["Final prose"])
        model.observe(.init(kind: .messageEnd))
        model.receive(page([entry(1, .assistant, "Final prose")]), epoch: model.epoch)
        // Replay of the whole start/end sequence with the same durable entry must also stay silent.
        complete(model, id: 1, text: "Final prose")
        XCTAssertEqual(output.texts.count, 1)
        model.stop()
        model.observe(.init(kind: .messageStart))
        model.observe(.init(kind: .toolStart, callId: "call", name: "read"))
        model.observe(.init(kind: .messageEnd))
        model.receive(page([entry(2, .assistant, "Working on it")]), epoch: model.epoch)
        XCTAssertEqual(output.texts.count, 1)
        complete(model, id: 3)
        XCTAssertEqual(output.texts.count, 2)
    }

    func testStopCancelsQueueButNotModeAndStaleCompletionCannotStopNextReply() async {
        let output = StubSpeechOutput()
        let model = SpokenRepliesModel(output: output)
        arm(model); complete(model, id: 1)
        let stops = output.stops
        model.stop() // shared action used by Escape and the visible button
        XCTAssertGreaterThan(output.stops, stops)
        XCTAssertFalse(model.isSpeaking)
        XCTAssertTrue(model.enabled)
        model.receive(page([entry(1, .assistant, "A new **answer**.")]), epoch: model.epoch)
        XCTAssertEqual(output.texts.count, 1)
        complete(model, id: 2)
        output.completions[0](.failure(.failed))
        XCTAssertTrue(model.isSpeaking)
        XCTAssertNil(model.error)
        output.completions[1](.success(()))
        XCTAssertFalse(model.isSpeaking)
    }

    func testReconnectResyncAndOldInflightReadsCannotReplay() async {
        let output = StubSpeechOutput()
        let speech = SpokenRepliesModel(output: output)
        arm(speech); speech.observe(.init(kind: .messageStart))
        let oldEpoch = speech.epoch
        speech.resetConnection()
        speech.receive(page([entry(1, .assistant, "Missed answer")]), epoch: oldEpoch)
        complete(speech, id: 1, text: "Missed answer") // no fresh baseline yet
        XCTAssertTrue(output.texts.isEmpty)
        speech.receive(page([entry(1, .assistant, "Missed answer")]), epoch: speech.epoch)
        speech.observe(.init(kind: .messageEnd)) // joined mid-message
        speech.receive(page([entry(2, .assistant, "Partial replay")]), epoch: speech.epoch)
        XCTAssertTrue(output.texts.isEmpty)
        complete(speech, id: 3)
        speech.resetConnection()
        XCTAssertFalse(speech.isSpeaking)
        speech.receive(page([entry(3, .assistant, "A new **answer**.")]), epoch: speech.epoch)
        complete(speech, id: 3)
        XCTAssertEqual(output.texts.count, 1)
    }

    func testBackgroundAndRedactedInheritedToolRepliesAreSilent() async {
        let output = StubSpeechOutput()
        var foreground = false
        let speech = SpokenRepliesModel(output: output, canSpeak: { foreground })
        arm(speech); complete(speech, id: 1)
        foreground = true
        speech.receive(page([entry(1, .assistant, "A new **answer**.")]), epoch: speech.epoch)
        XCTAssertTrue(output.texts.isEmpty, "suppressed output is not queued for later")
        for id in 2...4 {
            speech.observe(.init(kind: .messageStart)); speech.observe(.init(kind: .messageEnd))
            var reply = entry(id, .assistant, "Do not narrate")
            if id == 2 { reply.redacted = true }
            if id == 3 { reply.inherited = true }
            if id == 4 { reply.toolCalls = [.init(callId: "c", name: "read", status: .ok)] }
            speech.receive(page([reply]), epoch: speech.epoch)
        }
        XCTAssertTrue(output.texts.isEmpty)
        complete(speech, id: 5)
        XCTAssertEqual(output.texts.count, 1)
        speech.receive(TranscriptResponse(channelId: "C1", threadKey: "main", redacted: true), epoch: speech.epoch)
        XCTAssertFalse(speech.isSpeaking)
    }

    func testNumericSuffixesAndDuplicateStarts() async {
        let output = StubSpeechOutput()
        let model = SpokenRepliesModel(output: output)
        arm(model, history: [entry(7, .assistant, "Earlier", key: "7.2")])
        model.observe(.init(kind: .messageStart))
        model.receive(page([entry(7, .assistant, "Final", key: "7.10")], running: true), epoch: model.epoch)
        model.observe(.init(kind: .messageStart))
        model.observe(.init(kind: .messageEnd))
        model.receive(page([entry(7, .assistant, "Final", key: "7.10")]), epoch: model.epoch)
        XCTAssertEqual(output.texts, ["Final"])
    }

    func testOutputFailuresAreNonblockingAndNextReplyCanSucceed() async {
        let output = StubSpeechOutput()
        output.startError = .unavailable
        let speech = SpokenRepliesModel(output: output)
        arm(speech); complete(speech, id: 1)
        XCTAssertEqual(speech.error, .unavailable)
        XCTAssertFalse(speech.isSpeaking)
        speech.dismissError(); output.startError = nil
        complete(speech, id: 2)
        output.completions[0](.failure(.failed))
        XCTAssertEqual(speech.error, .failed)
        complete(speech, id: 3)
        XCTAssertTrue(speech.isSpeaking)
        XCTAssertNil(speech.error)
    }

    func testDictationStopsOutputBeforeCaptureAndSuppressesPlaybackUntilFinished() async {
        let capture = ReplyCapture()
        let dictation = DictationModel(recognizer: ReplyRecognizer(), capture: capture)
        let output = StubSpeechOutput()
        let model = SpokenRepliesModel(output: output, dictation: dictation)
        capture.speech = model
        arm(model); complete(model, id: 1)
        var inserted = ""
        dictation.toggle(owner: "C1/main") { inserted = $0 }
        XCTAssertFalse(model.isSpeaking)
        XCTAssertTrue(model.enabled)
        complete(model, id: 2)
        XCTAssertEqual(output.texts.count, 1)
        await settle() // microphone start has run; synth was already stopped
        dictation.toggle(owner: "C1/main") { inserted = $0 }
        // Preparing/transcribing is also half-duplex; a reply now is skipped, not deferred.
        complete(model, id: 3)
        XCTAssertEqual(output.texts.count, 1)
        await waitUntil("dictated draft") { !dictation.isBusy }
        XCTAssertEqual(inserted, "Synthetic dictated message")
        model.receive(page([entry(3, .assistant, "A new **answer**.")]), epoch: model.epoch)
        XCTAssertEqual(output.texts.count, 1)
        complete(model, id: 4)
        XCTAssertEqual(output.texts.count, 2)
    }

    func testCompletionDuringDictationStaysSuppressedWhenHistoryArrivesAfterCancellation() async {
        let dictation = DictationModel(recognizer: ReplyRecognizer(), capture: ReplyCapture())
        let output = StubSpeechOutput()
        let speech = SpokenRepliesModel(output: output, dictation: dictation)
        arm(speech)
        dictation.toggle(owner: "C1/main") { _ in }
        await settle()
        speech.observe(.init(kind: .messageStart))
        speech.observe(.init(kind: .messageEnd))
        dictation.cancel()
        speech.receive(page([entry(1, .assistant, "Completed during recording")]), epoch: speech.epoch)
        XCTAssertTrue(output.texts.isEmpty, "late history must not queue a reply completed during dictation")
        // Suppressed replies are still consumed/deduplicated, including full live-event replay.
        complete(speech, id: 1, text: "Completed during recording")
        XCTAssertTrue(output.texts.isEmpty)
        complete(speech, id: 2)
        XCTAssertEqual(output.texts, ["A new answer."])
    }

    func testRunningHistoryDuringDictationCannotDeferPlaybackUntilTurnIdle() async {
        let dictation = DictationModel(recognizer: ReplyRecognizer(), capture: ReplyCapture())
        let output = StubSpeechOutput()
        let speech = SpokenRepliesModel(output: output, dictation: dictation)
        arm(speech)
        dictation.toggle(owner: "C1/main") { _ in }
        await settle()
        speech.observe(.init(kind: .messageStart))
        speech.observe(.init(kind: .messageEnd))
        let reply = entry(1, .assistant, "Complete but turn still running")
        speech.receive(page([reply], running: true), epoch: speech.epoch)
        dictation.toggle(owner: "C1/main") { _ in }
        await waitUntil("dictation finished") { !dictation.isBusy }
        speech.receive(page([reply]), epoch: speech.epoch)
        XCTAssertTrue(output.texts.isEmpty, "waiting for turn-idle must preserve dictation suppression")
        complete(speech, id: 2)
        XCTAssertEqual(output.texts, ["A new answer."])
    }

    func testStartingDictationConsumesPendingCompletionEvenWithoutHistoryWhileBusy() async {
        let dictation = DictationModel(recognizer: ReplyRecognizer(), capture: ReplyCapture())
        let output = StubSpeechOutput()
        let speech = SpokenRepliesModel(output: output, dictation: dictation)
        arm(speech)
        speech.observe(.init(kind: .messageStart))
        speech.observe(.init(kind: .messageEnd))
        dictation.toggle(owner: "C1/main") { _ in }
        await settle()
        dictation.cancel()
        speech.receive(page([entry(1, .assistant, "Pending before recording")]), epoch: speech.epoch)
        XCTAssertTrue(output.texts.isEmpty, "recording clears pending output as well as active output")
        complete(speech, id: 2)
        XCTAssertEqual(output.texts, ["A new answer."])
    }

    func testAnotherConversationOrWindowCannotInheritMode() async {
        let dictation = DictationModel(recognizer: nil, capture: nil)
        let oldOutput = StubSpeechOutput(), newOutput = StubSpeechOutput()
        let first = SpokenRepliesModel(output: oldOutput, dictation: dictation)
        let second = SpokenRepliesModel(output: newOutput, dictation: dictation)
        arm(first); complete(first, id: 1)
        arm(second)
        XCTAssertFalse(first.enabled)
        XCTAssertFalse(first.isSpeaking)
        XCTAssertTrue(second.enabled)
        complete(first, id: 2)
        XCTAssertEqual(oldOutput.texts.count, 1)
        XCTAssertTrue(newOutput.texts.isEmpty)
    }

    func testConversationModelConnectsOnlyLiveFinalRepliesAndStopDisables() async {
        let api = StubAPI(), output = StubSpeechOutput()
        api.entries = [entry(1, .assistant, "Historical answer")]
        let conversation = ConversationModel(channelId: "C1", threadKey: "main", api: api, timing: .immediate)
        let speech = SpokenRepliesModel(output: output)
        conversation.spokenReplies = speech; speech.setEnabled(true)
        conversation.start()
        await waitUntil("baseline") { conversation.state.loadedOnce && conversation.connection == .live }
        XCTAssertTrue(output.texts.isEmpty)
        api.emit(.init(kind: .messageStart)); api.emit(.init(kind: .textDelta, delta: "partial"))
        await waitUntil("draft") { conversation.state.draft != nil }
        api.entries.append(entry(2, .assistant, "Complete final reply"))
        api.emit(.init(kind: .messageEnd))
        await waitUntil("speech") { speech.isSpeaking }
        XCTAssertEqual(output.texts, ["Complete final reply"])
        conversation.stop() // navigation, disconnect and sign-out all stop followed models
        XCTAssertFalse(speech.isSpeaking)
        XCTAssertFalse(speech.enabled)
        XCTAssertEqual(conversation.state.entries.last?.text, "Complete final reply")
        XCTAssertTrue(api.sendAttempts.isEmpty)
    }

    func testRechecksStaleRunningTranscriptAndSpeaksExactlyOnceWithoutTreeEvent() async {
        let api = StubAPI(), output = StubSpeechOutput()
        api.entries = [entry(1, .assistant, "Historical answer")]
        var treeChanges = 0
        let conversation = ConversationModel(channelId: "C1", threadKey: "main", api: api, timing: .immediate,
                                             onTreeChanged: { treeChanges += 1 })
        let speech = SpokenRepliesModel(output: output)
        conversation.spokenReplies = speech; speech.setEnabled(true)
        conversation.start()
        defer { conversation.stop() }
        await waitUntil("baseline") { conversation.state.loadedOnce && conversation.connection == .live }

        api.emit(.init(kind: .messageStart)); api.emit(.init(kind: .textDelta, delta: "partial"))
        await waitUntil("draft") { conversation.state.draft != nil }
        api.entries.append(entry(2, .assistant, "Complete final reply"))
        api.running = true // stale busy snapshot on the read triggered by messageEnd
        api.emit(.init(kind: .messageEnd))
        await waitUntil("cached running transcript with durable reply") {
            conversation.state.running && conversation.state.entries.last?.entryId == 2
        }
        XCTAssertTrue(output.texts.isEmpty)
        let reads = api.transcriptReads
        api.running = false // cache expires; there is no tree event or manual refresh
        await waitUntil("speech from automatic idle recheck", timeout: 6) { output.texts == ["Complete final reply"] }
        XCTAssertFalse(conversation.state.running)
        XCTAssertGreaterThan(api.transcriptReads, reads)
        XCTAssertEqual(treeChanges, 0)
        await conversation.refresh()
        XCTAssertEqual(output.texts, ["Complete final reply"], "an additional refresh must not replay the reply")
    }

    func testIdleRecheckExpiresAndLateRefreshCannotSpeak() async {
        let api = StubAPI(), output = StubSpeechOutput()
        var timing = ConversationTiming.immediate
        timing.speechRecheckInterval = .milliseconds(40)
        timing.speechCompletionWindow = .milliseconds(450)
        let conversation = ConversationModel(channelId: "C1", threadKey: "main", api: api, timing: timing)
        let speech = SpokenRepliesModel(output: output)
        conversation.spokenReplies = speech; speech.setEnabled(true)
        conversation.start()
        defer { conversation.stop() }
        await waitUntil("baseline") { conversation.state.loadedOnce }

        api.running = true
        api.entries = [entry(1, .assistant, "Obsolete answer")]
        api.emit(.init(kind: .messageStart)); api.emit(.init(kind: .messageEnd))
        await waitUntil("automatic check while still running") { api.transcriptReads >= 3 }
        XCTAssertNotNil(speech.completionID)
        await waitUntil("pending reply expiry") { speech.completionID == nil }
        let readsAtExpiry = api.transcriptReads
        await settle()
        XCTAssertEqual(api.transcriptReads, readsAtExpiry, "expiry ends automatic reads")
        api.running = false
        await conversation.refresh()
        XCTAssertFalse(conversation.state.running)
        XCTAssertEqual(conversation.state.entries.last?.text, "Obsolete answer")
        XCTAssertTrue(output.texts.isEmpty, "unrelated refresh after expiry cannot play the reply")

        api.emit(.init(kind: .messageStart)); api.emit(.init(kind: .textDelta, delta: "new"))
        await waitUntil("next draft") { conversation.state.draft?.text == "new" }
        api.entries.append(entry(2, .assistant, "Next answer"))
        api.emit(.init(kind: .messageEnd))
        await waitUntil("next reply") { output.texts == ["Next answer"] }
    }

    func testPendingCompletionCannotSwitchDurableReplyOrAcceptAnOldRead() async {
        let output = StubSpeechOutput(), speech = SpokenRepliesModel(output: output)
        arm(speech)
        speech.observe(.init(kind: .messageStart)); speech.observe(.init(kind: .messageEnd))
        let obsoleteRead = speech.completionID
        speech.receive(page([entry(1, .assistant, "Waiting for idle")], running: true), epoch: speech.epoch)
        speech.receive(page([entry(2, .assistant, "Unrelated answer")]), epoch: speech.epoch)
        XCTAssertNil(speech.completionID)
        XCTAssertTrue(output.texts.isEmpty, "a newer durable reply cannot replace the one waiting for idle")

        speech.observe(.init(kind: .messageStart)); speech.observe(.init(kind: .messageEnd))
        let next = page([entry(3, .assistant, "Next answer")])
        speech.receive(next, epoch: speech.epoch, completionID: obsoleteRead)
        XCTAssertTrue(output.texts.isEmpty, "an in-flight read for the old completion cannot authorize the new one")
        speech.receive(next, epoch: speech.epoch)
        XCTAssertEqual(output.texts, ["Next answer"])
    }

    func testStopDiscardsCompletedReplyWaitingForIdle() async {
        let output = StubSpeechOutput(), speech = SpokenRepliesModel(output: output)
        arm(speech); complete(speech, id: 1)
        speech.observe(.init(kind: .messageStart)); speech.observe(.init(kind: .messageEnd))
        let waiting = entry(2, .assistant, "Pending while earlier speech plays")
        speech.receive(page([waiting], running: true), epoch: speech.epoch)
        speech.stop()
        speech.receive(page([waiting]), epoch: speech.epoch)
        XCTAssertEqual(output.texts, ["A new answer."])
        XCTAssertTrue(speech.enabled)
        XCTAssertFalse(speech.isSpeaking)
        complete(speech, id: 3, text: "Next answer")
        XCTAssertEqual(output.texts, ["A new answer.", "Next answer"])
    }

    func testRevokedConversationStopsSpeechAndCannotRefreshOrRearm() async {
        let api = StubAPI(), output = StubSpeechOutput()
        let conversation = ConversationModel(channelId: "C1", threadKey: "main", api: api, timing: .immediate)
        let speech = SpokenRepliesModel(output: output)
        conversation.spokenReplies = speech
        arm(speech); complete(speech, id: 1)
        await conversation.refresh()
        conversation.composerText = "Synthetic private draft"
        let epoch = speech.epoch
        XCTAssertTrue(speech.isSpeaking)

        conversation.invalidate() // tree revocation, sign-out and failed authorized reads share this path
        XCTAssertFalse(speech.isSpeaking)
        XCTAssertFalse(speech.enabled)
        XCTAssertTrue(conversation.state.entries.isEmpty)
        XCTAssertEqual(conversation.composerText, "")
        let reads = api.transcriptReads
        api.entries = [entry(2, .assistant, "Stale private reply")]
        await conversation.refresh()
        conversation.start()
        speech.receive(page(api.entries), epoch: epoch)
        XCTAssertEqual(api.transcriptReads, reads, "a retained invalidated view cannot read again")
        XCTAssertFalse(conversation.isFollowing)
        XCTAssertTrue(conversation.state.entries.isEmpty)
        XCTAssertEqual(output.texts.count, 1, "revocation cannot resurrect pending output")
    }

    func testStreamDropKeepsTheTranscriptReadableAndResetsSpeechBeforeReconnect() async {
        let api = StubAPI(), output = StubSpeechOutput()
        api.entries = [entry(1, .assistant, "Historical private reply")]
        var timing = ConversationTiming(reconnectDelay: { _ in .seconds(60) })
        timing.speechRecheckInterval = .milliseconds(40)
        var treeChanges = 0
        let conversation = ConversationModel(channelId: "C1", threadKey: "main", api: api, timing: timing,
                                             onTreeChanged: { treeChanges += 1 })
        let speech = SpokenRepliesModel(output: output)
        conversation.spokenReplies = speech; speech.setEnabled(true)
        conversation.start()
        defer { conversation.stop() }
        await waitUntil("baseline") { conversation.state.loadedOnce && conversation.connection == .live }
        complete(speech, id: 2)
        let epoch = speech.epoch
        XCTAssertTrue(speech.isSpeaking)
        api.entries.append(entry(3, .assistant, "Pending private reply"))
        api.running = true
        api.emit(.init(kind: .messageStart)); api.emit(.init(kind: .messageEnd))
        await waitUntil("pending reply") { speech.completionID != nil && conversation.state.running }
        api.dropStream(error: HarnessError.transport("offline"))
        await waitUntil("stream drop") { if case .reconnecting = conversation.connection { return true }; return false }
        XCTAssertEqual(conversation.state.entries.map(\.entryId), [1, 3], "a dropped connection is not lost access: what was read stays on screen")
        XCTAssertNil(conversation.state.draft, "the live preview cannot be trusted across a drop")
        XCTAssertEqual(conversation.reconnectNotice, HarnessError.transport("offline").userMessage)
        XCTAssertEqual(treeChanges, 1, "access must be rechecked on disconnect")
        XCTAssertGreaterThan(speech.epoch, epoch)
        XCTAssertFalse(speech.isSpeaking)
        XCTAssertTrue(speech.enabled, "a transport reset clears playback, not the opt-in")
        XCTAssertNil(speech.completionID, "a transport reset also discards the pending idle recheck")
        let readsAfterDrop = api.transcriptReads
        await settle()
        XCTAssertEqual(api.transcriptReads, readsAfterDrop)
        speech.receive(page([entry(3, .assistant, "Late pre-disconnect answer")]), epoch: epoch)
        complete(speech, id: 3)
        XCTAssertEqual(output.texts.count, 1, "no output until a new authorized baseline")
    }

    func testMarkdownPreparationKeepsProseNotCodeDestinationsOrPayloads() async {
        let markdown = """
        # A **short** answer
        - Read [the guide](https://example.test/private).
        ```json
        {"secret": "not spoken"}
        ```
        ~~~swift
        print("not spoken")
        ~~~
            indented code
        ![diagram](https://example.test/diagram.png)
        Keep `inline names` &amp; prose.
        """
        XCTAssertEqual(SpeechText.prepare(markdown), "A short answer Read the guide. Keep inline names & prose.")
        XCTAssertEqual(SpeechText.prepare("{\"raw\": [1, 2]}"), "")
        XCTAssertEqual(SpeechText.prepare("```swift\nunfinished code"), "")
        XCTAssertEqual(SpeechText.prepare("````markdown\n```\nsecret code\n```\n````\nProse"), "Prose")
    }
}
