import Foundation

/// How a transcript entry's text is shown. The harness frames a person's message as `<@U123> says:\n\n…` so the
/// model can tell speakers apart; the app shows the words and keeps the speaker as a label.
public enum DisplayText {
    public struct UserMessage: Equatable, Sendable {
        public var speaker: String?
        public var body: String
    }

    public static func userMessage(_ text: String) -> UserMessage {
        guard text.hasPrefix("<@"), let close = text.firstIndex(of: ">") else { return UserMessage(speaker: nil, body: text) }
        let speaker = String(text[text.index(text.startIndex, offsetBy: 2)..<close])
        let rest = text[text.index(after: close)...]
        guard rest.hasPrefix(" says:") else { return UserMessage(speaker: nil, body: text) }
        let body = rest.dropFirst(" says:".count).trimmingCharacters(in: .whitespacesAndNewlines)
        return UserMessage(speaker: speaker.isEmpty ? nil : speaker, body: slack(body))
    }

    /// Slack wraps links and mentions in angle brackets (`<mailto:a@b|a@b>`, `<https://x|label>`, `<@U123>`,
    /// `<#C123|name>`, `<!here>`). Show what the person saw in Slack: the label, or the bare address or name.
    public static func slack(_ text: String) -> String {
        guard text.contains("<"), let pattern = try? NSRegularExpression(pattern: #"<(mailto:|tel:|https?://|@|#|!)([^<>|\s]*)(?:\|([^<>]*))?>"#) else { return text }
        var out = ""
        var last = text.startIndex
        let whole = NSRange(text.startIndex..., in: text)
        for match in pattern.matches(in: text, range: whole) {
            guard let range = Range(match.range, in: text), let kindRange = Range(match.range(at: 1), in: text), let targetRange = Range(match.range(at: 2), in: text) else { continue }
            out += text[last..<range.lowerBound]
            let kind = String(text[kindRange]), target = String(text[targetRange])
            let label = Range(match.range(at: 3), in: text).map { String(text[$0]) }.flatMap { $0.isEmpty ? nil : $0 }
            switch kind {
            case "mailto:", "tel:": out += label ?? target
            case "@": out += "@" + (label ?? target)
            case "#": out += "#" + (label ?? target)
            case "!": out += "@" + (label ?? target.split(separator: "^").first.map(String.init) ?? target)
            default: out += label.map { $0 == kind + target ? $0 : "\($0) (\(kind)\(target))" } ?? (kind + target)
            }
            last = range.upperBound
        }
        out += text[last...]
        return out
    }

    /// The assistant sometimes writes a link the Slack way, `<https://x|label>`. In Markdown that reads as one long
    /// address with the label glued on, so turn it into a Markdown link before the text is laid out.
    public static func slackLinksAsMarkdown(_ text: String) -> String {
        guard text.contains("|"), let pattern = try? NSRegularExpression(pattern: #"<(https?://[^<>|\s]+)\|([^<>\n]+)>"#) else { return text }
        return pattern.stringByReplacingMatches(in: text, range: NSRange(text.startIndex..., in: text), withTemplate: "[$2]($1)")
    }

    /// A thread's label in the tree is its key (a timestamp) when nothing better is known.
    public static func threadTitle(_ node: TreeNode) -> String {
        let label = (node.title?.text ?? node.label).trimmingCharacters(in: .whitespaces)
        if label.isEmpty || label == node.id, let seconds = Double(node.id) {
            let formatter = DateFormatter()
            formatter.dateStyle = .medium; formatter.timeStyle = .short
            return "Thread from " + formatter.string(from: Date(timeIntervalSince1970: seconds))
        }
        return label.isEmpty ? node.id : label
    }

    public static func date(_ iso: String?) -> Date? {
        guard let iso else { return nil }
        let withFraction = ISO8601DateFormatter()
        withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = withFraction.date(from: iso) ?? ISO8601DateFormatter().date(from: iso) { return date }
        // Some routes report microseconds, which the formatter rejects. Drop the fraction and try once more.
        let trimmed = iso.replacingOccurrences(of: #"\.\d+"#, with: "", options: .regularExpression)
        return trimmed == iso ? nil : ISO8601DateFormatter().date(from: trimmed)
    }
}

/// Block structure of a message, so prose, headings, lists and code are laid out natively. Inline styling within a
/// block is left to `AttributedString(markdown:)`. Nothing here loads or executes content: images and HTML stay text.
public enum MarkdownBlock: Equatable, Sendable {
    case paragraph(String)
    case heading(level: Int, text: String)
    case code(language: String?, text: String)
    case list(ordered: Bool, items: [String])
    case quote(String)
    case rule

    public static func parse(_ source: String) -> [MarkdownBlock] {
        var blocks: [MarkdownBlock] = []
        var paragraph: [String] = []
        var list: (ordered: Bool, items: [String])?
        var quote: [String] = []
        func flush() {
            if !paragraph.isEmpty { blocks.append(.paragraph(paragraph.joined(separator: "\n"))); paragraph = [] }
            if let current = list { blocks.append(.list(ordered: current.ordered, items: current.items)); list = nil }
            if !quote.isEmpty { blocks.append(.quote(quote.joined(separator: "\n"))); quote = [] }
        }
        let lines = source.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        var index = 0
        while index < lines.count {
            let line = lines[index]
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                flush()
                let fence = String(trimmed.prefix(3))
                let language = trimmed.dropFirst(3).trimmingCharacters(in: .whitespaces)
                var body: [String] = []
                index += 1
                // An unclosed fence (a message still streaming) runs to the end.
                while index < lines.count, !lines[index].trimmingCharacters(in: .whitespaces).hasPrefix(fence) {
                    body.append(lines[index]); index += 1
                }
                index += 1
                blocks.append(.code(language: language.isEmpty ? nil : language, text: body.joined(separator: "\n")))
                continue
            }
            if trimmed.isEmpty { flush(); index += 1; continue }
            if trimmed == "---" || trimmed == "***" || trimmed == "___" { flush(); blocks.append(.rule); index += 1; continue }
            if let heading = headingOf(trimmed) { flush(); blocks.append(heading); index += 1; continue }
            if trimmed.hasPrefix(">") {
                if !paragraph.isEmpty || list != nil { flush() }
                quote.append(trimmed.dropFirst().trimmingCharacters(in: .whitespaces)); index += 1; continue
            }
            if let item = listItem(trimmed) {
                if !paragraph.isEmpty || !quote.isEmpty { flush() }
                if list != nil && list!.ordered != item.ordered { flush() }
                if list == nil { list = (item.ordered, []) }
                list!.items.append(item.text); index += 1; continue
            }
            if list != nil, line.hasPrefix("  ") || line.hasPrefix("\t") {
                // A continuation line of the last list item.
                list!.items[list!.items.count - 1] += "\n" + trimmed; index += 1; continue
            }
            if list != nil || !quote.isEmpty { flush() }
            paragraph.append(line); index += 1
        }
        flush()
        return blocks
    }

    private static func headingOf(_ line: String) -> MarkdownBlock? {
        let hashes = line.prefix { $0 == "#" }.count
        guard (1...6).contains(hashes), line.dropFirst(hashes).first == " " else { return nil }
        return .heading(level: hashes, text: line.dropFirst(hashes).trimmingCharacters(in: .whitespaces))
    }

    private static func listItem(_ line: String) -> (ordered: Bool, text: String)? {
        for marker in ["- ", "* ", "• "] where line.hasPrefix(marker) { return (false, String(line.dropFirst(marker.count))) }
        let digits = line.prefix { $0.isNumber }
        guard !digits.isEmpty, digits.count <= 3 else { return nil }
        let rest = line.dropFirst(digits.count)
        guard rest.hasPrefix(". ") || rest.hasPrefix(") ") else { return nil }
        return (true, String(rest.dropFirst(2)))
    }
}
