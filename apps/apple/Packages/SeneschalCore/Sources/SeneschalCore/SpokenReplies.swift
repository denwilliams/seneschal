import Foundation
import Observation

public enum SpeechOutputError: Error, Equatable, Sendable {
    case unavailable
    case failed

    public var userMessage: String {
        switch self {
        case .unavailable: return "Spoken replies are unavailable. Install a system voice in macOS System Settings, Accessibility, Spoken Content (or Read & Speak), then try again."
        case .failed: return "This reply could not be spoken. You can still read it and send messages."
        }
    }
}

/// Output only. Implementations must stop immediately and discard their entire queue in `stop`.
@MainActor
public protocol SpeechOutput: AnyObject {
    func speak(_ text: String, completion: @escaping @MainActor (Result<Void, SpeechOutputError>) -> Void) throws
    func stop()
}

/// Opt-in, ephemeral output for ONE conversation. History is authoritative; only a message start/end observed
/// after a fresh baseline can authorize speech. No audio queue survives dismissal, recording or reconnect.
@Observable @MainActor
public final class SpokenRepliesModel {
    public private(set) var enabled = false
    public private(set) var isSpeaking = false
    public private(set) var error: SpeechOutputError?
    public private(set) var epoch = 0

    @ObservationIgnored private let output: SpeechOutput
    @ObservationIgnored private weak var dictation: DictationModel?
    @ObservationIgnored private let canSpeak: () -> Bool
    @ObservationIgnored private var ready = false
    @ObservationIgnored private var newest = Position(id: 0, sequence: -1)
    @ObservationIgnored private var baseline: Position?
    @ObservationIgnored private var completed = false
    @ObservationIgnored private var completionSuppressed = false
    @ObservationIgnored private var delivered = Position(id: 0, sequence: -1)
    @ObservationIgnored private var playback = 0

    public init(output: SpeechOutput, dictation: DictationModel? = nil, canSpeak: @escaping () -> Bool = { true }) {
        self.output = output; self.dictation = dictation; self.canSpeak = canSpeak
    }

    public func setEnabled(_ enabled: Bool) {
        guard self.enabled != enabled else { return }
        resetConnection()
        self.enabled = enabled
        error = nil
        if enabled {
            // One microphone/output owner across all windows. Enabling another does not inherit this preference.
            if dictation?.spokenReplies !== self { dictation?.spokenReplies?.setEnabled(false) }
            dictation?.spokenReplies = self
        } else if dictation?.spokenReplies === self {
            dictation?.spokenReplies = nil
        }
    }

    /// Both Escape and the visible stop button use this. It does NOT disable future spoken replies or agent work.
    public func stop() {
        playback += 1
        output.stop()
        isSpeaking = false
    }

    /// Recording discards pending completion authorization too, even if history has not arrived yet.
    func beginDictation() {
        if completed { completionSuppressed = true }
        stop()
    }

    public func dismissError() { error = nil }

    public func resetConnection() {
        epoch += 1
        ready = false; baseline = nil; completed = false; completionSuppressed = false
        stop()
    }

    public func observe(_ event: ThreadLiveEvent) {
        guard enabled, ready else { return }
        switch event.kind {
        case .messageStart:
            // A duplicate start must not move the baseline after history catches up.
            if baseline == nil || completed {
                baseline = newest; completed = false; completionSuppressed = false
            }
        case .messageEnd:
            if baseline != nil {
                completed = true
                // Live completion can precede authoritative history or turn-idle by an arbitrary delay.
                // Latch this decision now; ending dictation must never resurrect the reply.
                completionSuppressed = completionSuppressed || dictation?.isBusy == true
            }
        case .toolStart, .retry, .compaction:
            // Tool/progress prose isn't a final reply. A later assistant start can arm the final answer.
            baseline = nil; completed = false; completionSuppressed = false
        default: break
        }
    }

    /// Pass the epoch captured BEFORE the read. An old in-flight read cannot re-arm output after a reconnect.
    public func receive(_ page: TranscriptResponse, epoch: Int) {
        guard enabled, epoch == self.epoch else { return }
        guard page.available, !page.redacted else { resetConnection(); return }
        for entry in page.entries { newest = max(newest, Position(entry)) }
        guard ready else { ready = true; delivered = max(delivered, newest); return }
        if completed, dictation?.isBusy == true { completionSuppressed = true }
        guard completed, let baseline, !page.running,
              let reply = page.entries.last(where: { $0.role == .assistant }),
              Position(reply) > baseline, Position(reply) > delivered else { return }
        let suppressed = completionSuppressed
        self.baseline = nil; completed = false; completionSuppressed = false
        delivered = max(delivered, Position(reply))
        guard !suppressed, reply.redacted != true, reply.inherited != true, reply.toolCalls?.isEmpty != false,
              let text = reply.text, dictation?.isBusy != true, canSpeak() else { return }
        let prose = SpeechText.prepare(text)
        guard !prose.isEmpty else { return }
        stop()
        error = nil
        isSpeaking = true
        let run = playback
        do {
            try output.speak(prose) { [weak self] result in
                guard let self, self.playback == run else { return }
                self.isSpeaking = false
                if case .failure(let error) = result { self.error = error }
            }
        } catch {
            output.stop(); isSpeaking = false
            self.error = (error as? SpeechOutputError) ?? .failed
        }
    }

    /// Durable entry keys can include multiple messages (`42.1`); lexical ordering would misorder `.10` and `.2`.
    private struct Position: Comparable {
        var id: Int
        var sequence: Int
        init(id: Int, sequence: Int) { self.id = id; self.sequence = sequence }
        init(_ entry: TranscriptEntry) {
            id = entry.entryId
            sequence = entry.key.split(separator: ".").dropFirst().first.flatMap { Int($0) } ?? 0
        }
        static func < (lhs: Self, rhs: Self) -> Bool { lhs.id == rhs.id ? lhs.sequence < rhs.sequence : lhs.id < rhs.id }
    }
}

/// A conservative spoken rendition, never a mutation of the transcript. Code blocks, JSON payloads, images and
/// link destinations are silent; ordinary prose, list labels and inline code remain readable.
public enum SpeechText {
    public static func prepare(_ markdown: String) -> String {
        if let data = markdown.data(using: .utf8), (try? JSONSerialization.jsonObject(with: data)) != nil { return "" }
        var fence: (marker: Character, length: Int)?
        var lines: [String] = []
        for line in markdown.components(separatedBy: .newlines) {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if let marker = trimmed.first, marker == "`" || marker == "~" {
                let length = trimmed.prefix(while: { $0 == marker }).count
                if length >= 3 {
                    if let open = fence {
                        if marker == open.marker, length >= open.length,
                           trimmed.dropFirst(length).trimmingCharacters(in: .whitespaces).isEmpty { fence = nil }
                    } else { fence = (marker, length) }
                    continue
                }
            }
            guard fence == nil, !line.hasPrefix("    "), !line.hasPrefix("\t") else { continue }
            lines.append(trimmed)
        }
        var text = lines.joined(separator: "\n")
        func replace(_ pattern: String, _ replacement: String) {
            text = text.replacingOccurrences(of: pattern, with: replacement, options: .regularExpression)
        }
        replace("!\\[[^\\]]*\\]\\([^)]*\\)", "")
        replace("\\[([^\\]]+)\\]\\([^)]*\\)", "$1")
        replace("https?://[^\\s<>]+", "")
        replace("<[^>]+>", "")
        replace("(?m)^\\s*(?:#{1,6}\\s+|>\\s*|[-+*]\\s+|[0-9]+[.)]\\s+)", "")
        replace("(?m)^[-*_]{3,}\\s*$", "")
        replace("[*_`~]", "")
        for (entity, value) in [("&amp;", "&"), ("&lt;", "<"), ("&gt;", ">"), ("&quot;", "\""), ("&#39;", "'")] {
            text = text.replacingOccurrences(of: entity, with: value)
        }
        replace("\\s+", " ")
        return text.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
