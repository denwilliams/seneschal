import SwiftUI
import SeneschalCore

/// A project index, not a conversation list. Opening it only reads the existing workflow API.
struct WorkflowBrowser: View {
    let model: ProjectWorkflows
    @State private var olderId = ""

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                if model.selectedRunId != nil {
                    Button { model.select(runId: nil) } label: { Label("All Runs", systemImage: "chevron.left") }
                } else { Text("Workflows").font(.headline) }
                Spacer()
                if model.loading { ProgressView().controlSize(.small) }
                Button { Task { await model.refresh() } } label: { Label("Refresh", systemImage: "arrow.clockwise") }
                    .labelStyle(.iconOnly).disabled(model.loading).accessibilityIdentifier("refreshWorkflows")
            }
            .buttonStyle(.borderless).padding(12)
            Divider()
            if model.selectedRunId != nil { WorkflowDetail(model: model) }
            else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        if let error = model.error { WorkflowError(error: error, stale: model.overview != nil) }
                        if let page = model.overview {
                            if let message = page.availabilityMessage {
                                Label(message, systemImage: "exclamationmark.triangle").font(.callout).foregroundStyle(.secondary)
                                    .lineLimit(nil).fixedSize(horizontal: false, vertical: true)
                                    .accessibilityElement(children: .combine)
                                    .accessibilityLabel(message)
                                    .accessibilityIdentifier("workflowAvailability")
                            }
                            if model.runs.isEmpty && model.error == nil && page.availabilityMessage == nil {
                                Text("No workflow runs reported.").foregroundStyle(.secondary).accessibilityIdentifier("emptyWorkflows")
                            }
                            ForEach(model.runs) { run in
                                Button { model.select(runId: run.runId) } label: {
                                    WorkflowRow(run: run).contentShape(Rectangle())
                                }
                                .buttonStyle(.borderless).accessibilityIdentifier("workflow-\(run.runId)")
                            }
                            Text(page.historyMessage).font(.caption).foregroundStyle(.secondary)
                        } else if model.loading { ProgressView("Loading workflow runs…") }
                        DisclosureGroup("Find an older run by ID") {
                            Text("Older runs may not be in the bounded list. Enter a known run ID to read it; this never starts or retries work.")
                                .font(.caption).foregroundStyle(.secondary)
                            HStack {
                                TextField("Run ID", text: $olderId).textFieldStyle(.roundedBorder)
                                    .autocorrectionDisabled().onSubmit(openOlder)
                                Button("Open", action: openOlder).disabled(olderId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            }
                        }
                        .font(.callout)
                        Text("Needs you cards in Threads link to these same runs. Viewing a run grants no approval powers.")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    .padding(14).frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("workflowBrowser")
        .onAppear { model.start() }
        .onDisappear { model.stop() }
    }

    private func openOlder() {
        let id = olderId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !id.isEmpty else { return }
        model.select(runId: id)
    }
}

private struct WorkflowRow: View {
    let run: WorkflowRun
    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .firstTextBaseline) {
                Text(run.displayTitle).font(.callout.weight(.semibold)).multilineTextAlignment(.leading)
                Spacer(minLength: 4)
                Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
            }
            Text("\(run.typeLabel) · \(run.statusLabel)").font(.caption).foregroundStyle(.secondary)
            if !run.current.isEmpty { Text("\(run.isTask ? "Step" : "Stage"): \(run.current)").font(.caption) }
            if let attention = run.attentionLabel {
                Label(attention, systemImage: "person.crop.circle.badge.exclamationmark").font(.caption).foregroundStyle(Theme.attention)
            }
            if let issue = run.issue, issue > 0 {
                Text("\(run.repo) #\(issue)" + (run.pr.map { " · PR #\($0.number)" } ?? "")).font(.caption).foregroundStyle(.secondary)
            }
            // Selectable text inside a plain macOS button intercepts row clicks.
            // The detail view keeps the run ID selectable after opening it.
            Text(run.runId).font(.caption2.monospaced()).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading).padding(12)
        .background(Theme.codeBackground, in: RoundedRectangle(cornerRadius: 10))
        .contentShape(Rectangle())
    }
}

struct WorkflowRunSheet: View {
    @Environment(\.dismiss) private var dismiss
    let model: ProjectWorkflows
    var body: some View {
        VStack(spacing: 0) {
            HStack { Text("Workflow Run").font(.headline); Spacer(); Button("Done") { dismiss() } }.padding(12)
            Divider()
            WorkflowDetail(model: model)
        }
        .onAppear { model.start() }
        .onDisappear { model.stop() }
        .frame(minWidth: 320, idealWidth: 540, minHeight: 400, idealHeight: 680)
    }
}

private struct WorkflowError: View {
    let error: HarnessError
    var stale = false
    var body: some View {
        Label(error.userMessage + (stale ? " Showing the last successful read; it may be out of date." : ""), systemImage: "exclamationmark.triangle")
            .font(.callout).foregroundStyle(Theme.attention).accessibilityIdentifier("workflowError")
    }
}

private struct WorkflowDetail: View {
    @Environment(AppModel.self) private var app
    @Environment(\.openThread) private var openThread
    let model: ProjectWorkflows

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if model.detailLoading { ProgressView("Refreshing run…").controlSize(.small) }
                if let error = model.detailError {
                    WorkflowError(error: error, stale: model.detail != nil)
                    Button("Retry Run Details") { Task { await model.refreshDetail() } }
                }
                if let run = model.detail {
                    Text(run.displayTitle).font(.title3.weight(.semibold)).accessibilityIdentifier("workflowTitle")
                    Text("\(run.typeLabel) · \(run.statusLabel)").font(.callout).foregroundStyle(.secondary)
                    Text(run.runId).font(.caption.monospaced()).textSelection(.enabled)
                    if !run.current.isEmpty { Text("Current \(run.isTask ? "step" : "stage"): \(run.current)").font(.callout) }
                    if let start = DisplayText.date(run.startedAt) { Text("Started \(start.formatted())").font(.caption).foregroundStyle(.secondary) }
                    if let end = DisplayText.date(run.endedAt) { Text("Ended \(end.formatted())").font(.caption).foregroundStyle(.secondary) }
                    if let attention = app.attention, let outcome = attention.outcome, outcome.cardId == "run:\(run.runId)" {
                        ActionOutcomeView(outcome: outcome) { attention.dismissOutcome() }
                    }
                    // Existing cards own every authorized action, confirmation and stale-action check.
                    if run.needsPerson, let card = Attention.cards(work: WorkOverview(), workflows: WorkflowsOverview(runs: [run])).first {
                        DecisionCardView(card: currentCard(card), showsOpenThread: false, showsOpenRun: false)
                    }
                    HStack {
                        if let link = run.issueLink { Link(run.workItem?.key ?? "Issue #\(run.issue ?? 0)", destination: link) }
                        if let link = run.prLink { Link("PR #\(run.pr?.number ?? 0)", destination: link) }
                        if let key = run.by?.threadKey { Button("Open Conversation") { openThread(key) } }
                    }
                    .font(.callout)
                    Text(run.isTask
                         ? "Custom workflow: the parent agent starts and reviews each step. A submitted result is not approval. This browser cannot approve steps or retry workers."
                         : "Software factory: agent stages and merge/deploy gates are distinct. Review approval is not permission to merge or deploy.")
                        .font(.caption).foregroundStyle(.secondary)
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Worker progress").font(.headline)
                        Text("Public commentary, not a stage result or approval. Elapsed time alone does not confirm forward progress.")
                            .font(.caption).foregroundStyle(.secondary)
                        if let activity = run.progress?.lastActivity, let at = DisplayText.date(activity.at) {
                            Text("Last recorded activity: \(activity.stage) · attempt \(activity.attempt) · \(at.formatted())").font(.caption)
                        } else { Text("Last recorded activity: unknown").font(.caption) }
                        if run.progress?.truncated == true { Text("Earlier updates expired; up to 100 recent updates retained.").font(.caption) }
                        if run.progress?.deliveryUncertain == true { Text("Some Slack delivery is uncertain; updates are retained here, not blindly resent.").font(.caption) }
                        if run.progress?.entries.isEmpty != false { Text("No public progress updates recorded yet.").font(.caption) }
                        ForEach(run.progress?.entries ?? []) { entry in
                            VStack(alignment: .leading, spacing: 4) {
                                Text("\(entry.stage) · attempt \(entry.attempt)" + (entry.agent.map { " · " + $0 } ?? "")).font(.caption).foregroundStyle(.secondary)
                                if let at = DisplayText.date(entry.at) { Text(at.formatted()).font(.caption2).foregroundStyle(.secondary) }
                                report(entry.text ?? "Commentary withheld for direct messages.")
                            }
                        }
                    }
                    .accessibilityIdentifier("workflowProgress")
                    if let activity = run.taskActivity {
                        Label(activity.state.replacingOccurrences(of: "_", with: " "), systemImage: "waveform.path").font(.callout.weight(.medium))
                        report(activity.summary)
                        if let diagnostic = activity.diagnostic { report(diagnostic) }
                    }
                    if let reason = run.reason { report(reason) }
                    if let guidance = run.guidance, !run.needsPerson { report(guidance.summary) }
                    if let recovery = run.recovery {
                        Text("Recovery at \(recovery.stage) · attempt \(recovery.attempt ?? 0)").font(.callout.weight(.medium))
                        if let answers = recovery.answers { Text("Available routes: " + answers.joined(separator: ", ")).font(.caption) }
                    }
                    if let risk = run.risk?.final { Text("Reviewed risk: \(risk) of 5").font(.caption) }
                    if let reason = run.risk?.reason { report(reason) }
                    if let rule = run.mergeRule {
                        Text("Merge rule: automatic up to risk \(rule.autoMergeMaxRisk); method \(rule.method). The harness rechecks the gate.").font(.caption).foregroundStyle(.secondary)
                    }
                    Divider()
                    Text(run.isTask ? "Steps & parent review" : "Stages & attempts").font(.headline)
                    if run.stages.isEmpty { Text("No stage details reported.").foregroundStyle(.secondary).font(.callout) }
                    ForEach(Array(run.stages.enumerated()), id: \.offset) { _, stage in
                        WorkflowStageView(stage: stage, isTask: run.isTask)
                    }
                    Text("Reports show only what the harness includes: factory attempt summaries are bounded; custom step results may be shortened. Direct-message reports are withheld.")
                        .font(.caption).foregroundStyle(.secondary)
                } else if !model.detailLoading && model.detailError == nil { Text("Select a workflow run.").foregroundStyle(.secondary) }
            }
            .padding(14).frame(maxWidth: .infinity, alignment: .leading)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("workflowDetail")
        .task(id: model.detail) { await app.attention?.refresh() }
        .onChange(of: app.attention?.acting.isEmpty) { _, idle in
            if idle == true { Task { await model.refresh() } }
        }
    }

    private func currentCard(_ explanation: DecisionCard) -> DecisionCard {
        if let card = app.attention?.cards.first(where: { $0.id == explanation.id }) { return card }
        // An older run outside the action-card index is inspectable, not a new source of action authority.
        var readOnly = explanation
        readOnly.actions = []; readOnly.verification = nil
        return readOnly
    }

    private func report(_ text: String) -> some View {
        Text(DisplayText.slack(text)).font(.callout).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct WorkflowStageView: View {
    let stage: WorkflowRun.Stage
    let isTask: Bool
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(stage.name).font(.callout.weight(.semibold))
            Text([isTask ? "Step" : stage.kind == "gate" ? "Gate" : "Agent stage", stage.role, stage.taskStatus ?? stage.status]
                .compactMap { $0 }.joined(separator: " · ")).font(.caption).foregroundStyle(.secondary)
            if let entries = stage.entries { Text("\(isTask ? "Attempts" : "Entries"): \(entries)").font(.caption) }
            ForEach(Array(stage.attempts.enumerated()), id: \.offset) { _, attempt in
                VStack(alignment: .leading, spacing: 5) {
                    Text("Attempt \(attempt.entry) · \(attempt.role) · \(attempt.status)").font(.caption.weight(.medium))
                    if let verdict = attempt.verdict { Text("Verdict: \(verdict)").font(.caption) }
                    if let summary = attempt.summary { Text(DisplayText.slack(summary)).font(.callout).textSelection(.enabled) }
                    if let ended = DisplayText.date(attempt.endedAt) { Text(ended.formatted()).font(.caption2).foregroundStyle(.secondary) }
                }
            }
            if let result = stage.result {
                if let summary = result.summary { Text(DisplayText.slack(summary)).font(.callout).textSelection(.enabled) }
                else { Text(result.available ? "Result available; text withheld by the harness." : "No result submitted.").font(.caption).foregroundStyle(.secondary) }
                if result.truncated == true { Text("Result shortened by the harness.").font(.caption).foregroundStyle(.secondary) }
                if let feedback = result.feedback { Text("Parent feedback: " + DisplayText.slack(feedback)).font(.callout).textSelection(.enabled) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading).padding(12)
        .background(Theme.codeBackground, in: RoundedRectangle(cornerRadius: 10))
    }
}
