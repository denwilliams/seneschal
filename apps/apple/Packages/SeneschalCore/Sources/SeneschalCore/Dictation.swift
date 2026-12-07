import Foundation
import Observation

/// Turns speech into text on the device. Audio is 16 kHz mono samples in -1...1.
public protocol SpeechRecognizer: Sendable {
    /// Loads the speech model, fetching it on first use. Safe to call repeatedly.
    func prepare() async throws
    func transcribe(_ samples: [Float]) async throws -> String
}

/// Records from the microphone. `start` asks for permission when it has to.
@MainActor
public protocol AudioCapture: AnyObject {
    func start() async throws
    /// Stops recording and returns everything captured as 16 kHz mono samples.
    func stop() -> [Float]
}

public enum DictationError: Error, Equatable {
    case microphoneDenied
    case microphoneUnavailable(String)
    case nothingHeard
    case modelUnavailable(String)
    case failed(String)

    public var userMessage: String {
        switch self {
        case .microphoneDenied: return "Microphone access is off for Seneschal. Turn it on in System Settings, under Privacy and Security."
        case .microphoneUnavailable(let detail): return "The microphone could not be started. \(detail)"
        case .nothingHeard: return "Nothing was heard. Try again a little closer to the microphone."
        case .modelUnavailable(let detail): return "The speech model could not be loaded. \(detail)"
        case .failed(let detail): return "That could not be transcribed. \(detail)"
        }
    }
}

/// Voice input for a composer. Speech only ever becomes draft text: nothing here sends a message.
@Observable @MainActor
public final class DictationModel {
    public enum Phase: Equatable {
        case idle
        case recording
        /// Waiting on the speech model (the first use fetches it) before the recording can be transcribed.
        case preparing
        case transcribing
        case failed(DictationError)
    }

    public static let sampleRate = 16_000
    /// Shorter than this is a slip of the finger, not speech.
    static let minimumSamples = sampleRate * 3 / 10

    public private(set) var phase: Phase = .idle
    /// The composer that started the current recording. Other composers show an idle microphone.
    public private(set) var owner: String?
    public private(set) var modelReady = false
    /// The explicitly enabled output owner. Recording always wins; no synthesized audio is queued for transcription.
    @ObservationIgnored public weak var spokenReplies: SpokenRepliesModel?

    @ObservationIgnored private let recognizer: SpeechRecognizer?
    @ObservationIgnored private let capture: AudioCapture?
    @ObservationIgnored private var prepareTask: Task<Void, Error>?
    @ObservationIgnored private var work: Task<Void, Never>?
    @ObservationIgnored private var generation = 0

    public init(recognizer: SpeechRecognizer?, capture: AudioCapture?) {
        self.recognizer = recognizer; self.capture = capture
    }

    /// False where there is no microphone or recognizer, so the composer hides the control.
    public var isAvailable: Bool { recognizer != nil && capture != nil }
    public var isBusy: Bool { phase == .recording || phase == .preparing || phase == .transcribing }
    public func phase(for owner: String) -> Phase { self.owner == owner ? phase : .idle }

    /// Start recording for `owner`, or stop and transcribe if it is already recording. `insert` receives the text.
    public func toggle(owner: String, insert: @escaping @MainActor (String) -> Void) {
        guard let recognizer, let capture else { return }
        if phase == .recording {
            guard self.owner == owner else { return }
            finish(recognizer: recognizer, capture: capture, insert: insert)
            return
        }
        guard !isBusy else { return }
        spokenReplies?.beginDictation()
        generation += 1
        let run = generation
        self.owner = owner
        phase = .recording
        warmUp(recognizer)
        work = Task { [weak self] in
            do { try await capture.start() } catch {
                guard let self, self.generation == run else { return }
                _ = capture.stop()
                self.phase = .failed((error as? DictationError) ?? .microphoneUnavailable(error.localizedDescription))
            }
        }
    }

    /// Throw away the recording and any transcription in flight.
    public func cancel() {
        generation += 1
        work?.cancel(); work = nil
        if phase == .recording { _ = capture?.stop() }
        phase = .idle; owner = nil
    }

    public func dismissError() { if case .failed = phase { phase = .idle; owner = nil } }

    private func warmUp(_ recognizer: SpeechRecognizer) {
        guard prepareTask == nil else { return }
        prepareTask = Task { try await recognizer.prepare() }
    }

    private func finish(recognizer: SpeechRecognizer, capture: AudioCapture, insert: @escaping @MainActor (String) -> Void) {
        let samples = capture.stop()
        let run = generation
        guard samples.count >= Self.minimumSamples else { phase = .failed(.nothingHeard); return }
        phase = modelReady ? .transcribing : .preparing
        warmUp(recognizer)
        let preparing = prepareTask
        work = Task { [weak self] in
            do {
                do { try await preparing?.value } catch {
                    await MainActor.run { self?.prepareTask = nil }   // let the next attempt try again
                    throw DictationError.modelUnavailable(error.localizedDescription)
                }
                guard let self, self.generation == run else { return }
                self.modelReady = true
                self.phase = .transcribing
                let text = try await recognizer.transcribe(samples).trimmingCharacters(in: .whitespacesAndNewlines)
                guard self.generation == run else { return }
                guard !text.isEmpty else { self.phase = .failed(.nothingHeard); return }
                insert(text)
                self.phase = .idle; self.owner = nil
            } catch {
                guard let self, self.generation == run else { return }
                self.phase = .failed((error as? DictationError) ?? .failed(error.localizedDescription))
            }
        }
    }

    /// Adds dictated text to whatever is already in the composer, without running words together.
    public nonisolated static func merge(_ existing: String, with dictated: String) -> String {
        let dictated = dictated.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !dictated.isEmpty else { return existing }
        guard let last = existing.last else { return dictated }
        return last.isWhitespace ? existing + dictated : existing + " " + dictated
    }
}
