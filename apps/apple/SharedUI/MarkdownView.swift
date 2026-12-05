import SwiftUI
import SeneschalCore

/// Renders a message's Markdown natively. Text only: images, HTML and embeds in a transcript are shown as written,
/// never fetched or executed.
struct MarkdownView: View {
    let text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(MarkdownBlock.parse(DisplayText.slackLinksAsMarkdown(text)).enumerated()), id: \.offset) { _, block in
                view(for: block)
            }
        }
        .environment(\.openURL, safeOpenURL)
    }

    @ViewBuilder private func view(for block: MarkdownBlock) -> some View {
        switch block {
        case .paragraph(let text):
            inline(text)
        case .heading(let level, let text):
            inline(text).font(level <= 1 ? .title2.weight(.semibold) : level == 2 ? .title3.weight(.semibold) : .headline)
                .padding(.top, 2)
        case .code(let language, let text):
            CodeBlock(language: language, code: text)
        case .list(let ordered, let items):
            VStack(alignment: .leading, spacing: 5) {
                ForEach(Array(items.enumerated()), id: \.offset) { index, item in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(ordered ? "\(index + 1)." : "•").foregroundStyle(.secondary).monospacedDigit()
                            .frame(minWidth: ordered ? 20 : 10, alignment: .trailing)
                        inline(item)
                    }
                }
            }
        case .quote(let text):
            HStack(alignment: .top, spacing: 10) {
                RoundedRectangle(cornerRadius: 1.5).fill(Theme.hairline).frame(width: 3)
                inline(text).foregroundStyle(.secondary)
            }
            .fixedSize(horizontal: false, vertical: true)
        case .rule:
            Divider()
        }
    }

    private func inline(_ source: String) -> Text {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        guard var attributed = try? AttributedString(markdown: source, options: options) else { return Text(source) }
        for run in attributed.runs where run.inlinePresentationIntent?.contains(.code) == true {
            attributed[run.range].font = .system(.body, design: .monospaced)
            attributed[run.range].backgroundColor = Theme.codeBackground
        }
        return Text(attributed)
    }
}

struct CodeBlock: View {
    let language: String?
    let code: String
    @State private var expanded = false
    @State private var copied = false

    private static let collapsedLines = 18
    private var lines: [Substring] { code.split(separator: "\n", omittingEmptySubsequences: false) }
    private var isLong: Bool { lines.count > Self.collapsedLines + 4 }
    private var shown: String { isLong && !expanded ? lines.prefix(Self.collapsedLines).joined(separator: "\n") : code }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(language ?? "code").font(.caption).foregroundStyle(.secondary)
                Spacer()
                Button {
                    copyToPasteboard(code)
                    copied = true
                    Task { try? await Task.sleep(for: .seconds(1.5)); copied = false }
                } label: {
                    Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc").font(.caption)
                }
                .buttonStyle(.borderless)
                .accessibilityLabel("Copy code")
            }
            .padding(.horizontal, 12).padding(.vertical, 6)
            Divider().opacity(0.6)
            ScrollView(.horizontal, showsIndicators: false) {
                Text(shown).font(.system(.callout, design: .monospaced)).textSelection(.enabled)
                    .padding(12).fixedSize(horizontal: true, vertical: true)
            }
            if isLong {
                Divider().opacity(0.6)
                Button(expanded ? "Show less" : "Show all \(lines.count) lines") { expanded.toggle() }
                    .buttonStyle(.borderless).font(.caption).padding(.horizontal, 12).padding(.vertical, 6)
            }
        }
        .background(Theme.codeBackground, in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Theme.hairline))
    }
}
