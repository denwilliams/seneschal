import SwiftUI
import SeneschalCore
import FluidAudio

/// Ways to drive the app from the command line, for development and for capturing UI evidence. In a release build every
/// one of these is inert and the app only ever uses what the person entered.
///
///   SENESCHAL_SERVER=http://127.0.0.1:4031   connect here, without touching saved settings
///   SENESCHAL_APPEARANCE=dark|light
///   SENESCHAL_OPEN_PROJECT=<id>  SENESCHAL_OPEN_THREAD=<key>  SENESCHAL_PANE=workflows|context|workspace|scheduled
///   SENESCHAL_OPEN_RUN=<run id>                open a synthetic or known run without a conversation node
///   SENESCHAL_SEND="text"                     send to the main conversation once connected
///   SENESCHAL_DICTATE_FILE=name.wav           dictate this recording (read from the app's temporary directory) into the
///                                             main composer instead of using the microphone; the real speech model runs.
///                                             SENESCHAL_DICTATE_HOLD=<seconds> keeps "listening" on screen first.
///   SENESCHAL_SCREENSHOT=name.png  SENESCHAL_SCREENSHOT_AFTER=<seconds>   write the window to a PNG in the app's own
///                                             temporary directory (it is sandboxed), print the path, then quit.
///                                             SENESCHAL_SCREENSHOT_MODE=view draws the views instead, for a locked screen
@MainActor
enum DevelopmentHooks {
    private static let env = ProcessInfo.processInfo.environment

    static func makeAppModel() -> AppModel {
        #if DEBUG
        if env["SENESCHAL_SERVER"] != nil { return AppModel(settings: InMemorySettings()) }
        #endif
        return AppModel(credentials: KeychainCredentials())
    }

    static func makeDictation() -> DictationModel {
        #if DEBUG && arch(arm64)
        if let name = env["SENESCHAL_DICTATE_FILE"] {
            let url = FileManager.default.temporaryDirectory.appendingPathComponent((name as NSString).lastPathComponent)
            return DictationModel(recognizer: ParakeetRecognizer(), capture: RecordedCapture(url: url))
        }
        #endif
        return Speech.makeDictation()
    }

    /// SENESCHAL_PANE=threads|workflows|context|workspace|scheduled opens that detail pane.
    static var initialPane: String? {
        #if DEBUG
        return env["SENESCHAL_PANE"]
        #else
        return nil
        #endif
    }

    static func applyAppearance() {
        #if DEBUG
        switch env["SENESCHAL_APPEARANCE"] {
        case "dark": NSApp.appearance = NSAppearance(named: .darkAqua)
        case "light": NSApp.appearance = NSAppearance(named: .aqua)
        default: break
        }
        #endif
    }

    static func connect(_ app: AppModel) async {
        #if DEBUG
        if let server = env["SENESCHAL_SERVER"] {
            await app.connect(to: server)
            if let project = env["SENESCHAL_OPEN_PROJECT"] { app.select(project: project) }
            if let thread = env["SENESCHAL_OPEN_THREAD"] { app.open(thread: thread) }
            if let run = env["SENESCHAL_OPEN_RUN"] { app.workflows?.select(runId: run) }
            return
        }
        #endif
        await app.restore()
    }

    static func runScript(_ app: AppModel, dictation: DictationModel) {
        #if DEBUG
        if env["SENESCHAL_DICTATE_FILE"] != nil {
            Task {
                try? await Task.sleep(for: .seconds(1.5))
                guard let conversation = app.mainConversation else { return }
                let owner = "\(conversation.channelId)/\(conversation.threadKey)"
                let insert: @MainActor (String) -> Void = { text in
                    conversation.composerText = DictationModel.merge(conversation.composerText, with: text)
                    print("transcript: \(text)")
                }
                dictation.toggle(owner: owner, insert: insert)
                try? await Task.sleep(for: .seconds(Double(env["SENESCHAL_DICTATE_HOLD"] ?? "") ?? 1))
                dictation.toggle(owner: owner, insert: insert)
                while dictation.isBusy { try? await Task.sleep(for: .milliseconds(200)) }
                if case .failed(let error) = dictation.phase { print("dictation failed: \(error.userMessage)") }
                fflush(stdout)
            }
        }
        if let text = env["SENESCHAL_SEND"] {
            Task {
                try? await Task.sleep(for: .seconds(1.5))
                app.mainConversation?.composerText = text
                app.mainConversation?.send()
            }
        }
        if let path = env["SENESCHAL_SCREENSHOT"] {
            let delay = Double(env["SENESCHAL_SCREENSHOT_AFTER"] ?? "") ?? 3
            Task {
                try? await Task.sleep(for: .seconds(delay))
                capture(to: path)
                NSApp.terminate(nil)
            }
        }
        #endif
    }

    #if DEBUG
    /// Writes the app's own window to a PNG, as the window server composited it. A process may read its own windows
    /// without screen-recording permission. The call is absent from the current SDK's Swift interface, so it is looked up by name.
    private static func capture(to path: String) {
        typealias CreateImage = @convention(c) (CGRect, UInt32, UInt32, UInt32) -> Unmanaged<CGImage>?
        guard let window = NSApp.windows.first(where: { $0.isVisible && $0.contentView != nil }),
              let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGWindowListCreateImage") else { return }
        let create = unsafeBitCast(symbol, to: CreateImage.self)
        // .null bounds, this window only, its own frame without the shadow, at full resolution.
        let url = FileManager.default.temporaryDirectory.appendingPathComponent((path as NSString).lastPathComponent)
        if env["SENESCHAL_SCREENSHOT_MODE"] == "view", let view = window.contentView, let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) {
            // While the screen is locked the window server composites nothing, so draw the view tree instead. This
            // misses window chrome and some AppKit-backed lists, which is why it is not the default.
            view.cacheDisplay(in: view.bounds, to: rep)
            try? rep.representation(using: .png, properties: [:])?.write(to: url)
            print("screenshot: \(url.path)")
            return
        }
        guard let image = create(.null, 1 << 3, UInt32(window.windowNumber), 1 | (1 << 3))?.takeRetainedValue() else { print("screenshot: unavailable"); return }
        try? NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])?.write(to: url)
        print("screenshot: \(url.path)")
    }
    #endif
}

#if DEBUG
/// Stands in for the microphone with a recording, so the whole dictation path can be exercised without a person speaking.
@MainActor
private final class RecordedCapture: AudioCapture {
    let url: URL
    init(url: URL) { self.url = url }
    func start() async throws {}
    func stop() -> [Float] {
        do { return try AudioConverter().resampleAudioFile(path: url.path) } catch { print("recording unreadable: \(error)"); return [] }
    }
}
#endif
