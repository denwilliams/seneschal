import Foundation
import FluidAudio
import SeneschalCore

/// On-device speech to text with NVIDIA's Parakeet TDT 0.6b v3, run through Core ML by FluidAudio. Audio never leaves
/// the device. The model is not in the app bundle: the first use fetches it from Hugging Face into the app's own
/// Application Support folder, and later launches load it from there.
actor ParakeetRecognizer: SpeechRecognizer {
    private var manager: AsrManager?

    func prepare() async throws {
        guard manager == nil else { return }
        let models = try await AsrModels.downloadAndLoad(version: .v3)
        let manager = AsrManager(config: .default)
        try await manager.loadModels(models)
        self.manager = manager
    }

    func transcribe(_ samples: [Float]) async throws -> String {
        try await prepare()
        guard let manager else { throw DictationError.modelUnavailable("The model did not load.") }
        // A fresh decoder state each time: every dictation is its own utterance.
        var state = TdtDecoderState.make(decoderLayers: await manager.decoderLayerCount)
        return try await manager.transcribe(samples, decoderState: &state).text
    }
}

@MainActor
enum Speech {
    /// Parakeet needs Apple silicon. Elsewhere (an Intel Mac, the simulator on one) the composer has no microphone.
    static func makeDictation() -> DictationModel {
        #if arch(arm64)
        return DictationModel(recognizer: ParakeetRecognizer(), capture: MicrophoneCapture())
        #else
        return DictationModel(recognizer: nil, capture: nil)
        #endif
    }
}
