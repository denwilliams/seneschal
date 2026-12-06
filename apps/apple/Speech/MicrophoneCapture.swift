import AVFoundation
import SeneschalCore

/// Records the default input as 16 kHz mono, in memory only. Nothing is written to disk.
@MainActor
final class MicrophoneCapture: AudioCapture {
    private let engine = AVAudioEngine()
    private let samples = SampleStore(limit: DictationModel.sampleRate * 300)   // five minutes is plenty for one message
    private var wanted = false
    private var tapped = false

    func start() async throws {
        wanted = true
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized: break
        case .notDetermined:
            guard await AVCaptureDevice.requestAccess(for: .audio) else { throw DictationError.microphoneDenied }
        default: throw DictationError.microphoneDenied
        }
        guard wanted else { return }   // stopped while the permission prompt was up
        #if os(iOS)
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.record, mode: .measurement)
        try session.setActive(true)
        #endif
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0,
              let target = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Double(DictationModel.sampleRate), channels: 1, interleaved: false),
              let converter = AVAudioConverter(from: format, to: target)
        else { throw DictationError.microphoneUnavailable("No usable input device was found.") }
        samples.reset()
        Self.installTap(on: input, format: format, target: target, converter: converter, into: samples)
        tapped = true
        engine.prepare()
        try engine.start()
    }

    func stop() -> [Float] {
        wanted = false
        if tapped { engine.inputNode.removeTap(onBus: 0); tapped = false }
        if engine.isRunning { engine.stop() }
        #if os(iOS)
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        #endif
        return samples.take()
    }

    /// Not isolated to the main actor: the tap block runs on the audio thread.
    private nonisolated static func installTap(on input: AVAudioInputNode, format: AVAudioFormat, target: AVAudioFormat,
                                               converter: AVAudioConverter, into samples: SampleStore) {
        let ratio = target.sampleRate / format.sampleRate
        input.installTap(onBus: 0, bufferSize: 4096, format: format) { pcm, _ in
            let capacity = AVAudioFrameCount(Double(pcm.frameLength) * ratio) + 32
            guard let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return }
            var fed = false
            var error: NSError?
            converter.convert(to: out, error: &error) { _, status in
                if fed { status.pointee = .noDataNow; return nil }
                fed = true
                status.pointee = .haveData
                return pcm
            }
            guard error == nil, let channel = out.floatChannelData, out.frameLength > 0 else { return }
            samples.append(UnsafeBufferPointer(start: channel[0], count: Int(out.frameLength)))
        }
    }
}

private final class SampleStore: @unchecked Sendable {
    private let lock = NSLock()
    private var values: [Float] = []
    private let limit: Int
    init(limit: Int) { self.limit = limit }
    func reset() { lock.lock(); values.removeAll(keepingCapacity: true); lock.unlock() }
    func append(_ chunk: UnsafeBufferPointer<Float>) {
        lock.lock(); defer { lock.unlock() }
        guard values.count < limit else { return }
        values.append(contentsOf: chunk.prefix(limit - values.count))
    }
    func take() -> [Float] { lock.lock(); defer { lock.unlock() }; let out = values; values = []; return out }
}
