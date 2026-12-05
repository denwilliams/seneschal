import SwiftUI
import SeneschalCore

enum Theme {
    static let accent = Color(red: 0.36, green: 0.42, blue: 0.86)
    static let attention = Color.orange
    static let running = Color(red: 0.20, green: 0.55, blue: 0.95)
    static let readableWidth: CGFloat = 720

    static var userBubble: Color { Color.primary.opacity(0.07) }
    static var codeBackground: Color { Color.primary.opacity(0.055) }
    static var hairline: Color { Color.primary.opacity(0.12) }
}

/// What an activity state means to a person, in words and colour. Shape and label carry the meaning; colour only reinforces it.
struct StateBadge: View {
    let state: ActivityState
    var showsLabel = false

    var body: some View {
        HStack(spacing: 5) {
            icon
            if showsLabel, let label { Text(label).font(.caption).foregroundStyle(color) }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(label ?? "Idle")
    }

    @ViewBuilder private var icon: some View {
        switch state {
        case .blocked: Image(systemName: "exclamationmark.circle.fill").foregroundStyle(Theme.attention).imageScale(.small)
        case .running: RunningDot()
        case .waiting: Image(systemName: "clock").foregroundStyle(.secondary).imageScale(.small)
        case .idle, .unknown: EmptyView()
        }
    }

    private var label: String? { state == .idle || state == .unknown ? nil : Self.label(state) }

    static func label(_ state: ActivityState) -> String {
        switch state {
        case .blocked: return "Needs you"
        case .running: return "Working"
        case .waiting: return "Waiting"
        case .idle, .unknown: return "Idle"
        }
    }

    private var color: Color {
        switch state {
        case .blocked: return Theme.attention
        case .running: return Theme.running
        default: return .secondary
        }
    }
}

struct RunningDot: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var pulsing = false

    var body: some View {
        Circle()
            .fill(Theme.running)
            .frame(width: 8, height: 8)
            .opacity(pulsing ? 0.35 : 1)
            .onAppear {
                guard !reduceMotion else { return }
                withAnimation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true)) { pulsing = true }
            }
    }
}

func copyToPasteboard(_ text: String) {
    #if os(macOS)
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(text, forType: .string)
    #else
    UIPasteboard.general.string = text
    #endif
}

/// Links in a transcript are untrusted. Only web links open, and only when the person clicks one.
let safeOpenURL = OpenURLAction { url in
    guard let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http" else { return .discarded }
    return .systemAction
}
