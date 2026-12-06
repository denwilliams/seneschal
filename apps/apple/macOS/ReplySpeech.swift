import AppKit
import AVFoundation
import SwiftUI
import Observation
import SeneschalCore

/// Uses installed system voices only. Conversation text is never sent to a speech service.
@MainActor
final class NativeSpeechOutput: NSObject, SpeechOutput, AVSpeechSynthesizerDelegate {
    private let synthesizer = AVSpeechSynthesizer()
    private var utterance: AVSpeechUtterance?
    private var completion: (@MainActor (Result<Void, SpeechOutputError>) -> Void)?
    private var timeout: Task<Void, Never>?

    override init() { super.init(); synthesizer.delegate = self }

    func speak(_ text: String, completion: @escaping @MainActor (Result<Void, SpeechOutputError>) -> Void) throws {
        stop()
        // Use the current locale, not a silently substituted foreign-language voice.
        let language = Locale.current.language.languageCode?.identifier ?? "en"
        let locale = Locale.current.region.map { "\(language)-\($0.identifier)" } ?? language
        let voices = AVSpeechSynthesisVoice.speechVoices()
        guard let voice = voices.first(where: { $0.language == locale })
                ?? voices.first(where: { $0.language.split(separator: "-").first.map(String.init) == language }) else {
            throw SpeechOutputError.unavailable
        }
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = voice
        self.utterance = utterance; self.completion = completion
        synthesizer.speak(utterance)
        // AVSpeechSynthesizer has no error delegate. Failure to start must not leave a permanent Speaking state.
        timeout = Task { [weak self] in
            try? await Task.sleep(for: .seconds(5))
            guard !Task.isCancelled, let self, self.utterance === utterance, !self.synthesizer.isSpeaking else { return }
            self.finish(utterance, result: .failure(.failed))
        }
    }

    func stop() {
        timeout?.cancel(); timeout = nil
        utterance = nil; completion = nil
        synthesizer.stopSpeaking(at: .immediate)
    }

    private func finish(_ utterance: AVSpeechUtterance, result: Result<Void, SpeechOutputError>) {
        guard self.utterance === utterance else { return }
        let callback = completion
        stop()
        callback?(result)
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor [weak self] in self?.finish(utterance, result: .success(())) }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        Task { @MainActor [weak self] in self?.finish(utterance, result: .failure(.failed)) }
    }
}

/// One window's explicitly selected speaking conversation. Not stored in UserDefaults/SceneStorage.
@Observable @MainActor
final class MacReplySpeechSession {
    private(set) var conversation: ConversationModel?
    private(set) var replies: SpokenRepliesModel?
    @ObservationIgnored private weak var window: NSWindow?
    @ObservationIgnored private var keyMonitor: Any?
    @ObservationIgnored private var observers: [NSObjectProtocol] = []

    var isForeground: Bool {
        NSApp.isActive && window?.isKeyWindow == true && window?.attachedSheet == nil && NSApp.modalWindow == nil
    }

    func isEnabled(for model: ConversationModel) -> Bool { conversation === model && replies?.enabled == true }

    func enable(for model: ConversationModel, dictation: DictationModel) {
        disable()
        guard isForeground else { return }
        let replies = SpokenRepliesModel(output: NativeSpeechOutput(), dictation: dictation, canSpeak: { [weak self] in self?.isForeground == true })
        self.conversation = model; self.replies = replies
        model.spokenReplies = replies
        replies.setEnabled(true)
        model.requestRefresh()
    }

    func disable() {
        replies?.setEnabled(false)
        if conversation?.spokenReplies === replies { conversation?.spokenReplies = nil }
        replies = nil; conversation = nil
    }

    func attach(to window: NSWindow?) {
        guard self.window !== window else { return }
        detach()
        self.window = window
        guard let window else { return }
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            MainActor.assumeIsolated {
                guard let self, self.isForeground, event.window === self.window,
                      event.keyCode == 53, event.modifierFlags.intersection([.command, .control, .option, .shift]).isEmpty,
                      self.replies?.isSpeaking == true else { return event }
                // Before the text field consumes Escape, but never steal Escape from a sheet/modal or when idle.
                self.replies?.stop()
                return nil
            }
        }
        for (name, object) in [(NSWindow.didResignKeyNotification, window as AnyObject?), (NSApplication.didResignActiveNotification, nil)] {
            observers.append(NotificationCenter.default.addObserver(forName: name, object: object, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.disable() }
            })
        }
    }

    func detach() {
        disable()
        if let keyMonitor { NSEvent.removeMonitor(keyMonitor) }
        keyMonitor = nil
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
        observers = []; window = nil
    }
}

struct SpeechWindowBridge: NSViewRepresentable {
    let session: MacReplySpeechSession
    func makeNSView(context: Context) -> Probe { let view = Probe(); view.session = session; return view }
    func updateNSView(_ nsView: Probe, context: Context) {}
    static func dismantleNSView(_ nsView: Probe, coordinator: ()) { nsView.session?.detach() }
    final class Probe: NSView {
        weak var session: MacReplySpeechSession?
        override func viewDidMoveToWindow() { super.viewDidMoveToWindow(); session?.attach(to: window) }
    }
}

struct ReplySpeechControls: View {
    let model: ConversationModel
    @Environment(MacReplySpeechSession.self) private var speech
    @Environment(DictationModel.self) private var dictation

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Toggle("Speak replies", isOn: Binding(get: { speech.isEnabled(for: model) }, set: {
                    if $0 { speech.enable(for: model, dictation: dictation) } else { speech.disable() }
                }))
                .toggleStyle(.checkbox)
                .accessibilityIdentifier("speakReplies-\(model.threadKey)")
                .accessibilityLabel(model.isMain ? "Speak replies in main conversation" : "Speak replies in this thread")
                .help("Only this conversation in this foreground window. Resets to text-only on navigation or window deactivation; not saved.")
                if speech.isEnabled(for: model), speech.replies?.isSpeaking == true {
                    Button("Stop speaking (Esc)") { speech.replies?.stop() }
                        .accessibilityLabel("Stop speaking")
                        .accessibilityIdentifier("stopSpeaking")
                        .help("Stop audio only. The written reply and running work are unchanged.")
                }
                Spacer()
            }
            if speech.isEnabled(for: model) {
                Text(dictation.isBusy ? "Replies stay silent during dictation." : "This conversation only · not saved · microphone stops speech")
                    .foregroundStyle(.secondary)
                if let error = speech.replies?.error {
                    HStack {
                        Label(error.userMessage, systemImage: "exclamationmark.triangle")
                        Button("Dismiss") { speech.replies?.dismissError() }
                    }.foregroundStyle(.secondary)
                }
            }
        }
        .font(.caption)
        .onDisappear { if speech.conversation === model { speech.disable() } }
    }
}
