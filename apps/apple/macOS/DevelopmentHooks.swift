import SwiftUI
import SeneschalCore

/// Ways to drive the app from the command line, for development and for capturing UI evidence. In a release build every
/// one of these is inert and the app only ever uses what the person entered.
///
///   SENESCHAL_SERVER=http://127.0.0.1:4031   connect here, without touching saved settings
///   SENESCHAL_APPEARANCE=dark|light
///   SENESCHAL_OPEN_PROJECT=<id>  SENESCHAL_OPEN_THREAD=<key>
///   SENESCHAL_SEND="text"                     send to the main conversation once connected
///   SENESCHAL_SCREENSHOT=name.png  SENESCHAL_SCREENSHOT_AFTER=<seconds>   write the window to a PNG in the app's own
///                                             temporary directory (it is sandboxed), print the path, then quit
@MainActor
enum DevelopmentHooks {
    private static let env = ProcessInfo.processInfo.environment

    static func makeAppModel() -> AppModel {
        #if DEBUG
        if env["SENESCHAL_SERVER"] != nil { return AppModel(settings: InMemorySettings()) }
        #endif
        return AppModel()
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
            return
        }
        #endif
        await app.restore()
    }

    static func runScript(_ app: AppModel) {
        #if DEBUG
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
        guard let image = create(.null, 1 << 3, UInt32(window.windowNumber), 1 | (1 << 3))?.takeRetainedValue() else { print("screenshot: unavailable"); return }
        let url = FileManager.default.temporaryDirectory.appendingPathComponent((path as NSString).lastPathComponent)
        try? NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])?.write(to: url)
        print("screenshot: \(url.path)")
    }
    #endif
}
