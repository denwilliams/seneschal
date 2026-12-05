import SwiftUI
import SeneschalCore

/// Opens a thread from wherever a reference to it is shown. Each app supplies its own way of bringing the thread on screen.
struct OpenThreadAction {
    var open: @MainActor (String) -> Void = { _ in }
    @MainActor func callAsFunction(_ key: String) { open(key) }
}

private struct OpenThreadKey: EnvironmentKey { static let defaultValue = OpenThreadAction() }
extension EnvironmentValues {
    var openThread: OpenThreadAction {
        get { self[OpenThreadKey.self] }
        set { self[OpenThreadKey.self] = newValue }
    }
}

/// The reference left in a conversation where the assistant started a thread. It shows that thread's live state and
/// opens it. Showing it reads nothing new and starts nothing.
struct TaskCard: View {
    @Environment(AppModel.self) private var app
    @Environment(\.openThread) private var openThread
    let threadKey: String
    let title: String?

    var body: some View {
        let node = app.threadNode(threadKey)
        let waiting = app.attention?.cards(forThread: threadKey).first
        Button { openThread(threadKey) } label: {
            HStack(alignment: .center, spacing: 10) {
                Image(systemName: "arrow.turn.down.right").foregroundStyle(.secondary)
                VStack(alignment: .leading, spacing: 3) {
                    Text(title ?? app.threadTitle(threadKey)).font(.callout.weight(.medium)).lineLimit(2).multilineTextAlignment(.leading)
                    HStack(spacing: 6) {
                        if let node {
                            StateBadge(state: node.state == .unknown ? .idle : node.state, showsLabel: true)
                            if node.state == .idle { Text("Finished or idle").font(.caption).foregroundStyle(.secondary) }
                        } else {
                            Text("Older thread").font(.caption).foregroundStyle(.secondary)
                        }
                        if let waiting { Text(waiting.title).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
                    }
                }
                Spacer(minLength: 6)
                Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 12).padding(.vertical, 9)
            .frame(maxWidth: 460, alignment: .leading)
            .background(Theme.userBubble.opacity(0.6), in: RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(node?.state == .blocked ? Theme.attention.opacity(0.7) : Color.secondary.opacity(0.2)))
            .contentShape(RoundedRectangle(cornerRadius: 10))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Thread: \(title ?? app.threadTitle(threadKey)). \(node.map { StateBadge.label($0.state) } ?? "Older thread"). Opens the thread.")
    }
}

/// One thing waiting on a person. It explains and points; it has no control that decides anything.
struct DecisionCardView: View {
    @Environment(\.openThread) private var openThread
    @Environment(\.openURL) private var openURL
    let card: DecisionCard
    /// Hide the button when the card is already shown inside its own thread.
    var showsOpenThread = true

    private var symbol: String {
        switch card.kind {
        case .merge: return "arrow.triangle.merge"
        case .deploy: return "shippingbox"
        case .rounds: return "arrow.triangle.2.circlepath"
        case .question: return "questionmark.bubble"
        case .recovery: return "exclamationmark.arrow.circlepath"
        case .blocked: return "pause.circle"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: symbol).foregroundStyle(Theme.attention)
                Text(card.title).font(.callout.weight(.semibold)).fixedSize(horizontal: false, vertical: true)
            }
            Text(card.work).font(.callout).fixedSize(horizontal: false, vertical: true)
            if let revision = card.revision { Text(revision).font(.caption).foregroundStyle(.secondary) }
            if let explanation = card.explanation {
                Text(explanation).font(.caption).foregroundStyle(.secondary).lineLimit(6).fixedSize(horizontal: false, vertical: true)
            }
            if !card.ways.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(Array(card.ways.prefix(4).enumerated()), id: \.offset) { _, way in
                        line("arrow.right", way)
                    }
                }
            }
            line(card.answeredByReply ? "arrowshape.turn.up.left" : "lock", card.whereDecided)
            HStack(spacing: 8) {
                if showsOpenThread, let key = card.threadKey, key != "main" {
                    Button(card.answeredByReply ? "Reply in Thread" : "Open Thread") { openThread(key) }
                }
                if let link = card.link { Button("Pull Request") { openURL(link) }.accessibilityLabel("Open the pull request in the browser") }
                Spacer(minLength: 4)
                if let since = card.since {
                    Text(since, format: .relative(presentation: .named)).font(.caption2).foregroundStyle(.tertiary).lineLimit(1)
                }
            }
            .buttonStyle(.bordered).controlSize(.small).lineLimit(1).fixedSize(horizontal: false, vertical: true)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.attention.opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Theme.attention.opacity(0.35)))
        .accessibilityElement(children: .contain)
    }
}

private extension DecisionCardView {
    /// A line of secondary text behind a small symbol, with wrapped lines aligned under the first.
    func line(_ symbol: String, _ text: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: symbol).font(.caption2).frame(width: 14)
            Text(text).font(.caption).fixedSize(horizontal: false, vertical: true)
        }
        .foregroundStyle(.secondary)
    }
}

/// The decision cards that belong to the thread on screen, above its conversation.
struct ThreadAttentionBanner: View {
    @Environment(AppModel.self) private var app
    let threadKey: String

    var body: some View {
        let cards = app.attention?.cards(forThread: threadKey) ?? []
        if !cards.isEmpty {
            VStack(spacing: 8) {
                ForEach(cards) { DecisionCardView(card: $0, showsOpenThread: false) }
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            Divider()
        }
    }
}
