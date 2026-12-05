import SwiftUI
import SeneschalCore

/// One confirmed entry of a conversation.
struct EntryRow: View {
    let entry: TranscriptEntry

    var body: some View {
        switch entry.role {
        case .user: userRow
        case .assistant: assistantRow
        case .system, .tool, .unknown: systemRow
        }
    }

    private var hidden: Bool { entry.redacted == true }

    private var userRow: some View {
        let message = DisplayText.userMessage(entry.text ?? "")
        return HStack {
            Spacer(minLength: 48)
            VStack(alignment: .trailing, spacing: 4) {
                Group {
                    if hidden { HiddenText() } else { Text(message.body).textSelection(.enabled) }
                }
                .padding(.horizontal, 14).padding(.vertical, 9)
                .background(Theme.userBubble, in: RoundedRectangle(cornerRadius: 14))
                if entry.inherited == true { Text("From the main conversation").font(.caption2).foregroundStyle(.tertiary) }
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("You said: \(hidden ? "hidden" : message.body)")
    }

    private var assistantRow: some View {
        VStack(alignment: .leading, spacing: 8) {
            if hidden { HiddenText() } else if let text = entry.text, !text.isEmpty {
                MarkdownView(text: text).textSelection(.enabled)
            }
            // A step that started a thread is shown as a reference to that thread, not as a tool name.
            let started = (entry.toolCalls ?? []).filter { $0.thread != nil }
            let tools = (entry.toolCalls ?? []).filter { $0.thread == nil }
            ForEach(started) { call in TaskCard(threadKey: call.thread ?? "", title: call.title) }
            if !tools.isEmpty { ToolChips(tools: tools.map { ($0.callId, $0.name, $0.status) }) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .opacity(entry.inherited == true ? 0.7 : 1)
    }

    private var systemRow: some View {
        HStack {
            VStack { Divider() }
            Text(entry.text ?? "").font(.caption).foregroundStyle(.secondary)
            VStack { Divider() }
        }
    }
}

struct HiddenText: View {
    var body: some View {
        Label("Hidden: direct message", systemImage: "eye.slash").font(.callout).foregroundStyle(.secondary)
    }
}

/// The tools a message used, by name and outcome. Arguments and results never leave the harness.
struct ToolChips: View {
    let tools: [(id: String, name: String, status: ToolCallStatus)]

    var body: some View {
        FlowLayout(spacing: 6) {
            ForEach(tools, id: \.id) { tool in
                HStack(spacing: 4) {
                    icon(tool.status)
                    Text(tool.name).font(.system(.caption, design: .monospaced))
                }
                .padding(.horizontal, 8).padding(.vertical, 3)
                .background(Theme.codeBackground, in: Capsule())
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Tool \(tool.name), \(label(tool.status))")
            }
        }
    }

    @ViewBuilder private func icon(_ status: ToolCallStatus) -> some View {
        switch status {
        case .ok: Image(systemName: "checkmark").font(.caption2.weight(.bold)).foregroundStyle(.green)
        case .error: Image(systemName: "xmark").font(.caption2.weight(.bold)).foregroundStyle(.red)
        case .pending, .unknown: ProgressView().controlSize(.mini)
        }
    }

    private func label(_ status: ToolCallStatus) -> String {
        switch status {
        case .ok: return "finished"
        case .error: return "failed"
        case .pending, .unknown: return "running"
        }
    }
}

/// The response being written right now. A preview: history replaces it when the message is durable.
struct DraftRow: View {
    let draft: StreamingDraft

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let notice = draft.notice { Label(notice, systemImage: "arrow.triangle.2.circlepath").font(.caption).foregroundStyle(.secondary) }
            if draft.partial && !draft.text.isEmpty {
                Text("Joined part-way through this message").font(.caption2).foregroundStyle(.tertiary)
            }
            if !draft.text.isEmpty { MarkdownView(text: draft.text) }
            if !draft.tools.isEmpty { ToolChips(tools: draft.tools.map { ($0.callId, $0.name, $0.status) }) }
            if !draft.ended {
                HStack(spacing: 6) { RunningDot(); Text(draft.text.isEmpty ? "Working…" : "Writing…").font(.caption).foregroundStyle(.secondary) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

/// A message sent from here that the harness has not shown back yet, with exactly where it stands.
struct OutgoingRow: View {
    let message: OutgoingMessage
    let retry: () -> Void
    let discard: () -> Void

    var body: some View {
        HStack {
            Spacer(minLength: 48)
            VStack(alignment: .trailing, spacing: 4) {
                Text(message.text)
                    .padding(.horizontal, 14).padding(.vertical, 9)
                    .background(Theme.userBubble.opacity(failed ? 1 : 0.6), in: RoundedRectangle(cornerRadius: 14))
                    .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(failed ? Color.red.opacity(0.5) : .clear))
                status
            }
        }
    }

    private var failed: Bool { if case .failed = message.delivery { return true } else { return false } }

    @ViewBuilder private var status: some View {
        switch message.delivery {
        case .sending:
            Label("Sending…", systemImage: "arrow.up.circle").font(.caption2).foregroundStyle(.secondary)
        case .accepted(let queued):
            Label(queued ? "Queued behind the current turn" : "Delivered", systemImage: queued ? "clock" : "checkmark.circle")
                .font(.caption2).foregroundStyle(.secondary)
        case .uncertain:
            Label("Checking whether this was delivered…", systemImage: "wifi.exclamationmark").font(.caption2).foregroundStyle(.secondary)
        case .failed(let reason):
            VStack(alignment: .trailing, spacing: 4) {
                Label(reason, systemImage: "exclamationmark.triangle.fill").font(.caption).foregroundStyle(.red)
                    .multilineTextAlignment(.trailing)
                HStack(spacing: 12) {
                    Button("Try again", action: retry)
                    Button("Discard", role: .destructive, action: discard)
                }
                .buttonStyle(.borderless).font(.caption)
            }
        }
    }
}

/// Wraps its children onto as many rows as the width needs.
struct FlowLayout: Layout {
    var spacing: CGFloat = 6

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        arrange(width: proposal.width ?? .infinity, subviews: subviews).size
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for (index, origin) in arrange(width: bounds.width, subviews: subviews).origins.enumerated() {
            subviews[index].place(at: CGPoint(x: bounds.minX + origin.x, y: bounds.minY + origin.y), proposal: .unspecified)
        }
    }

    private func arrange(width: CGFloat, subviews: Subviews) -> (size: CGSize, origins: [CGPoint]) {
        var origins: [CGPoint] = []
        var x: CGFloat = 0, y: CGFloat = 0, rowHeight: CGFloat = 0, widest: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > 0 && x + size.width > width { x = 0; y += rowHeight + spacing; rowHeight = 0 }
            origins.append(CGPoint(x: x, y: y))
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
            widest = max(widest, x - spacing)
        }
        return (CGSize(width: widest, height: y + rowHeight), origins)
    }
}
