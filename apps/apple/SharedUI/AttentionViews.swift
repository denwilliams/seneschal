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

/// One thing waiting on a person. It explains and points. Where the harness offers actions for the run, it shows exactly
/// those; each asks for confirmation naming the work before anything is sent.
struct DecisionCardView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.openThread) private var openThread
    @Environment(\.openURL) private var openURL
    let card: DecisionCard
    /// Hide the button when the card is already shown inside its own thread.
    var showsOpenThread = true
    var showsOpenRun = true
    @State private var showsRun = false
    @State private var confirming: PendingAction?
    @State private var answering = false
    @State private var answer = ""
    @State private var dismissing = false
    @State private var dismissed: DecisionCard?

    struct PendingAction: Identifiable, Equatable {
        var action: RunAction
        var stage: String?
        /// The card as it was when the person asked. What they confirm is this, not whatever the card has become since.
        var card: DecisionCard
        var id: String { action.rawValue + (stage ?? "") }
    }

    private var symbol: String {
        switch card.kind {
        case .merge: return "arrow.triangle.merge"
        case .deploy: return "shippingbox"
        case .rounds: return "arrow.triangle.2.circlepath"
        case .question: return "questionmark.bubble"
        case .parentReview: return "person.crop.circle.badge.checkmark"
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
            Text(card.work).font(.callout).lineLimit(4).fixedSize(horizontal: false, vertical: true)
            if let revision = card.revision { Text(revision).font(.caption).foregroundStyle(.secondary) }
            if let explanation = card.explanation {
                Text(explanation).font(.caption).foregroundStyle(.secondary).lineLimit(6).fixedSize(horizontal: false, vertical: true)
            }
            if card.earlier > 0 {
                Text("Blocked the same way \(card.earlier) earlier time\(card.earlier == 1 ? "" : "s"). This is the latest.").font(.caption).foregroundStyle(.secondary)
            }
            if !card.ways.isEmpty {
                let ways = VStack(alignment: .leading, spacing: 2) {
                    ForEach(Array(card.ways.prefix(4).enumerated()), id: \.offset) { _, way in
                        line("arrow.right", way)
                    }
                }
                // With buttons on the card, the harness's other routes are reference, not the first thing to read.
                if card.canDecideHere || card.verification != nil {
                    DisclosureGroup("Other ways to settle this") { ways.padding(.top, 2) }.font(.caption).foregroundStyle(.secondary)
                } else { ways }
            }
            line(card.answeredByReply ? "arrowshape.turn.up.left" : card.canDecideHere || card.dismissTaskId != nil ? "hand.tap" : "lock", card.whereDecided)
            if card.canDecideHere || card.verification?.state == "pending" { actionRow }
            HStack(spacing: 8) {
                if showsOpenRun, let runId = card.runId {
                    Button("View Run") { app.workflows?.select(runId: runId); showsRun = true }
                }
                if showsOpenThread, let key = card.threadKey, key != "main" {
                    Button(card.answeredByReply ? "Reply in Thread" : "Open Thread") { openThread(key) }
                }
                if card.dismissTaskId != nil {
                    Button("Dismiss", role: .destructive) { dismissed = card; dismissing = true }.disabled(isActing)
                    .confirmationDialog("Dismiss this blocked work?", isPresented: $dismissing, titleVisibility: .visible) {
                        // The card as it was when Dismiss was pressed: what the dialog says is exactly what is sent.
                        let asked = dismissed ?? card
                        Button(asked.earlier > 0 ? "Dismiss All \(asked.earlier + 1)" : "Dismiss", role: .destructive) { Task { await app.attention?.dismiss(asked) } }
                        Button("Cancel", role: .cancel) {}
                    } message: {
                        let asked = dismissed ?? card
                        Text(asked.work + "\nMarks it abandoned in the harness" + (asked.earlier > 0 ? ", with the \(asked.earlier) earlier record\(asked.earlier == 1 ? "" : "s") of the same work" : "")
                            + ". Nothing is deleted or posted to Slack.")
                    }
                    if isActing, !card.canDecideHere { ProgressView().controlSize(.small) }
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
        .confirmationDialog(confirming.map { title(of: $0) } ?? "", isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }), titleVisibility: .visible, presenting: confirming) { pending in
            Button(pending.action == .restartFrom ? "Go Back to \(pending.stage ?? "")" : pending.action.label, role: pending.action.isDestructive ? .destructive : nil) {
                Task { await app.attention?.perform(pending.action, on: pending.card, stage: pending.stage) }
            }
            Button("Cancel", role: .cancel) {}
        } message: { pending in Text(consequence(of: pending)) }
        .sheet(isPresented: $answering) { answerSheet }
        .sheet(isPresented: $showsRun) {
            if let workflows = app.workflows {
                WorkflowRunSheet(model: workflows).id(workflows.channelId)
            }
        }
    }
}

private extension DecisionCardView {
    var isActing: Bool { app.attention?.acting.contains(card.id) == true }

    /// The buttons for what the harness offers now. Nothing here sends anything without the confirmation that follows.
    var actionRow: some View {
        let gentle = card.actions.filter { !$0.isDestructive }, sharp = card.actions.filter(\.isDestructive)
        return ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) { buttons(for: card.actions); status }
            // Too many for one line: what carries the work on first, what ends or skips it underneath.
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) { buttons(for: gentle); status }
                HStack(spacing: 8) { buttons(for: sharp) }
            }
            VStack(alignment: .leading, spacing: 6) { buttons(for: card.actions); status }
        }
        .buttonStyle(.bordered).controlSize(.small).lineLimit(1)
        .disabled(isActing)
    }

    @ViewBuilder func buttons(for actions: [RunAction]) -> some View {
        ForEach(actions, id: \.self) { action in
            switch action {
            case .answer:
                Button(action.label) { answer = ""; answering = true }.buttonStyle(.borderedProminent)
            case .restartFrom:
                Menu(action.label) {
                    ForEach(card.restartStages, id: \.self) { stage in Button(stage) { confirming = PendingAction(action: action, stage: stage, card: card) } }
                }
                .fixedSize()
            case .approve, .retry, .verifyApprover:
                Button(action.label) { confirming = PendingAction(action: action, card: card) }.buttonStyle(.borderedProminent)
            default:
                Button(action.label, role: action.isDestructive ? .destructive : nil) { confirming = PendingAction(action: action, card: card) }
            }
        }
    }

    @ViewBuilder var status: some View {
        if card.verification?.state == "pending" {
            Button("Check Again") { Task { await app.attention?.refresh() } }
        }
        if isActing { ProgressView().controlSize(.small) }
    }

    func title(of pending: PendingAction) -> String {
        switch pending.action {
        case .approve: return pending.card.title + "?"
        case .restartFrom: return "Go back to \(pending.stage ?? "an earlier stage")?"
        default: return pending.action.label + "?"
        }
    }

    /// What confirming will do, and to which work.
    func consequence(of pending: PendingAction) -> String {
        let effect: String
        switch pending.action {
        case .verifyApprover: effect = "The harness posts a challenge in the run's Slack thread. Confirming it there verifies this app for this run for ten minutes. It does not approve the merge."
        case .approve: effect = "Authorizes merging the reviewed commit. The merge gate checks it again before merging."
        case .decline: effect = "Declines the merge. Nothing is merged."
        case .retry: effect = "Runs the stopped stage again."
        case .skip: effect = "Skips the stopped stage and carries on without it."
        case .restartFrom: effect = "Goes back to \(pending.stage ?? "that stage") and runs again from there."
        case .recheck: effect = "Reads the issue again for an answer."
        case .abort: effect = "Stops this run."
        case .answer: effect = "Records your answer on the issue."
        }
        return [pending.card.work, pending.card.revision, effect].compactMap { $0 }.joined(separator: "\n")
    }

    var answerSheet: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Answer the question").font(.headline)
            Text(card.work).font(.callout)
            if let explanation = card.explanation { Text(explanation).font(.caption).foregroundStyle(.secondary).lineLimit(6) }
            TextEditor(text: $answer)
                .font(.body).frame(minHeight: 110)
                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Color.secondary.opacity(0.3)))
                .accessibilityLabel("Your answer")
            Text("The answer is recorded on the issue and the run carries on.").font(.caption).foregroundStyle(.secondary)
            HStack {
                Button("Cancel", role: .cancel) { answering = false }.keyboardShortcut(.cancelAction)
                Spacer()
                Button("Send Answer") {
                    let text = answer
                    answering = false
                    Task { await app.attention?.perform(.answer, on: card, text: text) }
                }
                .buttonStyle(.borderedProminent)
                .disabled(answer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(20)
        .frame(minWidth: 320, idealWidth: 440)
        .presentationDetents([.medium, .large])
    }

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
        let outcome = app.attention?.outcome.flatMap { $0.threadKey == threadKey ? $0 : nil }
        if !cards.isEmpty || outcome != nil {
            VStack(spacing: 8) {
                if let outcome { ActionOutcomeView(outcome: outcome) { app.attention?.dismissOutcome() } }
                ForEach(cards) { DecisionCardView(card: $0, showsOpenThread: false) }
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            Divider()
        }
    }
}

/// What became of the last action a person took on a card, in the harness's own words.
struct ActionOutcomeView: View {
    let outcome: ProjectAttention.ActionOutcome
    let dismiss: () -> Void

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: outcome.result == .done ? "checkmark.circle" : outcome.result == .refused ? "xmark.octagon" : "questionmark.circle")
                .foregroundStyle(outcome.result == .done ? Color.green : Theme.attention)
            VStack(alignment: .leading, spacing: 2) {
                Text(outcome.result == .done ? outcome.label : outcome.result == .refused ? "\(outcome.label): not done" : "\(outcome.label): outcome unknown")
                    .font(.callout.weight(.medium))
                Text(outcome.message).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 4)
            Button { dismiss() } label: { Image(systemName: "xmark") }.buttonStyle(.plain).foregroundStyle(.secondary).accessibilityLabel("Dismiss")
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.secondary.opacity(0.1), in: RoundedRectangle(cornerRadius: 10))
        .accessibilityElement(children: .combine)
    }
}
