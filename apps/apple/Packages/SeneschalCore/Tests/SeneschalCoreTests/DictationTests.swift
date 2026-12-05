import XCTest
@testable import SeneschalCore

private actor StubRecognizer: SpeechRecognizer {
    var prepareCalls = 0
    var transcribed: [Int] = []
    var prepareFailures: Int
    let text: String
    let gate: AsyncStream<Void>?
    init(text: String = "hello there", prepareFailures: Int = 0, gate: AsyncStream<Void>? = nil) {
        self.text = text; self.prepareFailures = prepareFailures; self.gate = gate
    }
    func prepare() async throws {
        prepareCalls += 1
        if let gate { for await _ in gate { break } }
        if prepareFailures > 0 { prepareFailures -= 1; throw URLError(.notConnectedToInternet) }
    }
    func transcribe(_ samples: [Float]) async throws -> String { transcribed.append(samples.count); return text }
}

@MainActor
private final class StubCapture: AudioCapture {
    var startError: Error?
    var samples: [Float] = Array(repeating: 0.1, count: 16_000)
    var starts = 0, stops = 0
    func start() async throws { starts += 1; if let startError { throw startError } }
    func stop() -> [Float] { stops += 1; return samples }
}

@MainActor
final class DictationTests: XCTestCase {
    private func until(_ model: DictationModel, _ done: @escaping @MainActor (DictationModel.Phase) -> Bool) async {
        for _ in 0..<400 { if done(model.phase) { return }; try? await Task.sleep(for: .milliseconds(5)) }
        XCTFail("timed out in \(model.phase)")
    }

    func testRecordsThenInsertsTextWithoutSending() async {
        let recognizer = StubRecognizer(), capture = StubCapture()
        let model = DictationModel(recognizer: recognizer, capture: capture)
        var inserted: [String] = []
        model.toggle(owner: "a") { inserted.append($0) }
        XCTAssertEqual(model.phase, .recording)
        XCTAssertEqual(model.phase(for: "b"), .idle)
        model.toggle(owner: "a") { inserted.append($0) }
        await until(model) { $0 == .idle }
        XCTAssertEqual(inserted, ["hello there"])
        XCTAssertTrue(model.modelReady)
        let counts = await recognizer.transcribed
        XCTAssertEqual(counts, [16_000])
        XCTAssertEqual(capture.starts, 1)
    }

    func testAnotherComposerCannotStopOrStartWhileRecording() async {
        let capture = StubCapture()
        let model = DictationModel(recognizer: StubRecognizer(), capture: capture)
        model.toggle(owner: "a") { _ in }
        model.toggle(owner: "b") { _ in XCTFail("must not insert into another composer") }
        XCTAssertEqual(model.phase, .recording)
        XCTAssertEqual(model.owner, "a")
        XCTAssertEqual(capture.stops, 0)
        model.cancel()
        XCTAssertEqual(model.phase, .idle)
    }

    func testMicrophoneDeniedIsReported() async {
        let capture = StubCapture(); capture.startError = DictationError.microphoneDenied
        let model = DictationModel(recognizer: StubRecognizer(), capture: capture)
        model.toggle(owner: "a") { _ in XCTFail() }
        await until(model) { $0 == .failed(.microphoneDenied) }
        model.dismissError()
        XCTAssertEqual(model.phase, .idle)
    }

    func testTooShortOrSilentRecordingInsertsNothing() async {
        let capture = StubCapture(); capture.samples = [0.1, 0.1]
        let model = DictationModel(recognizer: StubRecognizer(), capture: capture)
        model.toggle(owner: "a") { _ in XCTFail() }
        model.toggle(owner: "a") { _ in XCTFail() }
        XCTAssertEqual(model.phase, .failed(.nothingHeard))

        let silent = DictationModel(recognizer: StubRecognizer(text: "  "), capture: StubCapture())
        silent.toggle(owner: "a") { _ in XCTFail() }
        silent.toggle(owner: "a") { _ in XCTFail() }
        await until(silent) { $0 == .failed(.nothingHeard) }
    }

    func testModelFailureIsReportedAndRetriedNextTime() async {
        let recognizer = StubRecognizer(prepareFailures: 1)
        let model = DictationModel(recognizer: recognizer, capture: StubCapture())
        model.toggle(owner: "a") { _ in XCTFail() }
        model.toggle(owner: "a") { _ in XCTFail() }
        await until(model) { if case .failed(.modelUnavailable) = $0 { return true }; return false }
        model.dismissError()
        var inserted = ""
        model.toggle(owner: "a") { inserted = $0 }
        model.toggle(owner: "a") { inserted = $0 }
        await until(model) { $0 == .idle }
        XCTAssertEqual(inserted, "hello there")
        let calls = await recognizer.prepareCalls
        XCTAssertEqual(calls, 2)
    }

    func testWaitsForTheModelThenCancelDropsTheResult() async {
        let (gate, open) = AsyncStream<Void>.makeStream()
        let model = DictationModel(recognizer: StubRecognizer(gate: gate), capture: StubCapture())
        model.toggle(owner: "a") { _ in XCTFail("cancelled dictation must not insert") }
        model.toggle(owner: "a") { _ in XCTFail("cancelled dictation must not insert") }
        XCTAssertEqual(model.phase, .preparing)
        model.cancel()
        open.yield(); open.finish()
        try? await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(model.phase, .idle)
    }

    func testUnavailableWithoutMicrophone() {
        let model = DictationModel(recognizer: nil, capture: nil)
        XCTAssertFalse(model.isAvailable)
        model.toggle(owner: "a") { _ in XCTFail() }
        XCTAssertEqual(model.phase, .idle)
    }

    func testMerge() {
        XCTAssertEqual(DictationModel.merge("", with: " hi "), "hi")
        XCTAssertEqual(DictationModel.merge("Note:", with: "hi"), "Note: hi")
        XCTAssertEqual(DictationModel.merge("Note: ", with: "hi"), "Note: hi")
        XCTAssertEqual(DictationModel.merge("keep", with: "  "), "keep")
    }
}
