import SwiftUI
import SeneschalCore

/// The destinations beside a project's main conversation.
enum ProjectPane: String, CaseIterable, Identifiable {
    case threads, workflows, context, workspace, scheduled
    var id: String { rawValue }
    var title: String {
        switch self {
        case .threads: return "Threads"
        case .context: return "Context"
        case .workspace: return "Workspace"
        case .workflows: return "Workflows"
        case .scheduled: return "Scheduled"
        }
    }
    var systemImage: String {
        switch self {
        case .threads: return "list.bullet.indent"
        case .context: return "brain"
        case .workspace: return "folder"
        case .workflows: return "point.3.connected.trianglepath.dotted"
        case .scheduled: return "clock"
        }
    }
}

// MARK: Shared pieces

private struct SurfaceSection<Content: View>: View {
    let title: String
    var note: String?
    @ViewBuilder var content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
            if let note { Text(note).font(.caption).foregroundStyle(.secondary) }
            content()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct SurfaceState<Value: Sendable, Content: View>: View {
    let state: Loadable<Value>
    let empty: String
    let isEmpty: (Value) -> Bool
    @ViewBuilder var content: (Value) -> Content

    var body: some View {
        switch state {
        case .idle, .loading: ProgressView().controlSize(.small).frame(maxWidth: .infinity, alignment: .leading)
        case .failed(let error): Label(error == .unsupported ? "This harness does not offer this yet." : error.userMessage, systemImage: "exclamationmark.triangle")
                .font(.callout).foregroundStyle(.secondary)
        case .loaded(let value):
            if isEmpty(value) { Text(empty).font(.callout).foregroundStyle(.secondary) } else { content(value) }
        }
    }
}

private struct ReadOnlyNote: View {
    let text: String
    var body: some View {
        Label(text, systemImage: "eye").font(.caption).foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 10).padding(.vertical, 7)
            .background(Theme.codeBackground, in: RoundedRectangle(cornerRadius: 8))
    }
}

private struct Row<Trailing: View>: View {
    let systemImage: String
    let title: String
    var detail: String?
    var tint: Color = .secondary
    @ViewBuilder var trailing: () -> Trailing

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: systemImage).foregroundStyle(tint).frame(width: 18)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).lineLimit(2)
                if let detail, !detail.isEmpty { Text(detail).font(.caption).foregroundStyle(.secondary).lineLimit(2) }
            }
            Spacer(minLength: 8)
            trailing()
        }
        .padding(.vertical, 3)
    }
}

private extension Row where Trailing == EmptyView {
    init(systemImage: String, title: String, detail: String? = nil, tint: Color = .secondary) {
        self.init(systemImage: systemImage, title: title, detail: detail, tint: tint, trailing: { EmptyView() })
    }
}

private func when(_ iso: String?) -> String? {
    DisplayText.date(iso).map { $0.formatted(date: .abbreviated, time: .shortened) }
}

private struct SurfaceScroll<Content: View>: View {
    @ViewBuilder var content: () -> Content
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) { content() }
                .padding(16)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

// MARK: Context

struct ContextView: View {
    let surfaces: ProjectSurfaces

    var body: some View {
        SurfaceScroll {
            ReadOnlyNote(text: "Read only. This shows what the assistant has to work with in this project. Secrets are never shown.")
            SurfaceSection(title: "Memory", note: "Saved memory, kept between conversations. This is separate from what the current conversation holds.") {
                SurfaceState(state: surfaces.memory, empty: "No saved memory yet.", isEmpty: \.isEmpty) { files in
                    ForEach(files) { MemoryRow(file: $0) }
                }
            }
            SurfaceState(state: surfaces.capabilities, empty: "No skills or connectors are set up for this project.", isEmpty: \.isEmpty) { caps in
                VStack(alignment: .leading, spacing: 22) {
                    if !caps.skills.isEmpty {
                        SurfaceSection(title: "Skills") {
                            ForEach(caps.skills) { skill in
                                Row(systemImage: "sparkles", title: skill.name, detail: skill.collection.map { "\(skill.source) · \($0)" } ?? skill.source)
                            }
                        }
                    }
                    if !caps.connectors.isEmpty {
                        SurfaceSection(title: "Connectors", note: "Listed for reference. The app cannot use a connector or see its credentials.") {
                            ForEach(caps.connectors) { connector in
                                Row(systemImage: "point.3.connected.trianglepath.dotted", title: connector.name,
                                    detail: connector.connectable ? "Needs sign-in, from the web console" : (connector.toolsLoaded ? "Available" : "Configured, not loaded right now"),
                                    tint: connector.connectable ? Theme.attention : .secondary)
                            }
                        }
                    }
                    if !caps.subagents.isEmpty {
                        SurfaceSection(title: "Subagents") {
                            ForEach(caps.subagents) { Row(systemImage: "person.2", title: $0.name, detail: $0.description) }
                        }
                    }
                    if !caps.jobs.isEmpty {
                        SurfaceSection(title: "Jobs this project defines") {
                            ForEach(caps.jobs) { Row(systemImage: "hammer", title: $0.name, detail: $0.description) }
                        }
                    }
                    if !(caps.knowledgeBases.isEmpty && caps.knowledgeFiles.isEmpty) {
                        SurfaceSection(title: "Knowledge") {
                            ForEach(caps.knowledgeBases) { Row(systemImage: "books.vertical", title: $0.name) }
                            ForEach(caps.knowledgeFiles) { Row(systemImage: "doc.text", title: $0.name) }
                        }
                    }
                }
            }
        }
        .task(id: surfaces.channelId) { await surfaces.loadContext() }
    }
}

private struct MemoryRow: View {
    let file: MemoryFile
    @State private var expanded = false

    private var scope: String {
        switch file.scope {
        case "channel": return "This project"
        case "shared": return "Shared across projects"
        case "dreams": return "Written while idle"
        default: return file.scope
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button { if file.text != nil { expanded.toggle() } } label: {
                Row(systemImage: "doc.text", title: file.name, detail: "\(scope) · \(ByteText.size(file.bytes))") {
                    if file.text != nil { Image(systemName: expanded ? "chevron.down" : "chevron.right").font(.caption).foregroundStyle(.tertiary) }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint(file.text == nil ? "" : (expanded ? "Collapse" : "Expand"))
            if file.text == nil {
                Text(file.redacted ? "Hidden for direct messages." : "The harness did not include the text.").font(.caption).foregroundStyle(.secondary).padding(.leading, 26)
            } else if expanded, let text = file.text {
                // Plain text on purpose: memory is untrusted content, so nothing in it is rendered or followed.
                Text(text.isEmpty ? "(empty)" : text).font(.callout.monospaced()).textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(10).background(Theme.codeBackground, in: RoundedRectangle(cornerRadius: 8))
                if file.truncated { Text("Shortened by the harness.").font(.caption).foregroundStyle(.secondary) }
            }
        }
    }
}

// MARK: Workspace

struct WorkspaceView: View {
    let surfaces: ProjectSurfaces
    @Environment(\.openURL) private var openURL

    var body: some View {
        SurfaceScroll {
            ReadOnlyNote(text: "Read only. You can look through the project's folder here. Opening file contents is not available yet.")
            SurfaceSection(title: "Files") {
                HStack(spacing: 6) {
                    Button { Task { await surfaces.workspaceUp() } } label: { Image(systemName: "chevron.up") }
                        .buttonStyle(.borderless).disabled(surfaces.workspacePath.isEmpty).help("Up one folder").accessibilityLabel("Up one folder")
                    Image(systemName: "folder").foregroundStyle(.secondary)
                    Text(surfaces.workspacePath.isEmpty ? "Workspace" : surfaces.workspacePath).font(.callout.monospaced()).lineLimit(1).truncationMode(.head)
                    if surfaces.workspaceState.isLoading { ProgressView().controlSize(.small) }
                }
                if let error = surfaces.workspaceState.error {
                    Label(error.userMessage, systemImage: "exclamationmark.triangle").font(.callout).foregroundStyle(.secondary)
                }
                if surfaces.workspaceEntries.isEmpty, surfaces.workspaceState.value != nil {
                    Text("This folder is empty.").font(.callout).foregroundStyle(.secondary)
                }
                ForEach(surfaces.workspaceEntries) { entry in
                    if entry.isDirectory {
                        Button { Task { await surfaces.openFolder(entry) } } label: {
                            Row(systemImage: "folder.fill", title: entry.name, detail: when(entry.modified), tint: Theme.accent) {
                                Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    } else {
                        Row(systemImage: entry.kind == "database" ? "cylinder" : "doc", title: entry.name,
                            detail: [ByteText.size(entry.size), when(entry.modified)].compactMap { $0 }.joined(separator: " · "))
                    }
                }
                if surfaces.workspaceNextOffset != nil {
                    Button("Show more") { Task { await surfaces.loadMoreWorkspace() } }.buttonStyle(.borderless).font(.callout)
                }
            }
            SurfaceSection(title: "Published files", note: "Files the assistant has published. They open in your browser, from the harness.") {
                SurfaceState(state: surfaces.published, empty: "Nothing has been published.", isEmpty: { $0.enabled && $0.entries.isEmpty }) { files in
                    if !files.enabled {
                        Text(files.reason ?? "Publishing is not turned on for this project.").font(.callout).foregroundStyle(.secondary)
                    } else {
                        ForEach(files.entries) { file in
                            Row(systemImage: "doc.richtext", title: file.path,
                                detail: [ByteText.size(file.size), when(file.modified)].compactMap { $0 }.joined(separator: " · ")) {
                                if let url = surfaces.link(for: file) {
                                    Button("Open") { openURL(url) }.buttonStyle(.borderless).font(.callout)
                                        .accessibilityLabel("Open \(file.path) in the browser")
                                }
                            }
                        }
                        if files.truncated { Text("There are more than the harness lists.").font(.caption).foregroundStyle(.secondary) }
                    }
                }
            }
        }
        .task(id: surfaces.channelId) { await surfaces.loadWorkspace() }
    }
}

// MARK: Scheduled

struct ScheduledView: View {
    let surfaces: ProjectSurfaces

    var body: some View {
        SurfaceScroll {
            ReadOnlyNote(text: "Read only. Editing a job and turning it on or off are not available from the app yet.")
            SurfaceState(state: surfaces.scheduled, empty: "Nothing is scheduled for this project.", isEmpty: { $0.schedules.isEmpty }) { overview in
                VStack(alignment: .leading, spacing: 14) {
                    ForEach(overview.schedules) { ScheduleCard(schedule: $0, runs: overview.runs(for: $0)) }
                }
            }
        }
        .task(id: surfaces.channelId) { await surfaces.loadScheduled() }
    }
}

private struct ScheduleCard: View {
    let schedule: Schedule
    let runs: [ScheduleRun]
    @State private var expanded = false
    @Environment(\.openURL) private var openURL

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button { expanded.toggle() } label: {
                HStack(alignment: .firstTextBaseline) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(schedule.displayTitle).font(.body.weight(.medium)).lineLimit(2)
                        Text(schedule.timing).font(.caption.monospaced()).foregroundStyle(.secondary)
                    }
                    Spacer()
                    if schedule.quiet { Label("Quiet", systemImage: "bell.slash").font(.caption).foregroundStyle(.secondary) }
                    Image(systemName: expanded ? "chevron.down" : "chevron.right").font(.caption).foregroundStyle(.tertiary)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            HStack(spacing: 14) {
                if let next = when(schedule.nextRun) { Label("Next: \(next)", systemImage: "arrow.forward.circle") }
                if let last = when(schedule.lastRun) { Label("Last: \(last)", systemImage: "checkmark.circle") }
            }
            .font(.caption).foregroundStyle(.secondary)
            if schedule.nextRun != nil || schedule.lastRun != nil {
                Text("Times are shown in this device's time zone.").font(.caption2).foregroundStyle(.tertiary)
            }
            if let error = schedule.lastError, !error.isEmpty {
                Label(error, systemImage: "exclamationmark.triangle.fill").font(.caption).foregroundStyle(.red).lineLimit(3)
            }

            if expanded {
                if !schedule.prompt.isEmpty {
                    Text(schedule.prompt).font(.callout).textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(10).background(Theme.codeBackground, in: RoundedRectangle(cornerRadius: 8))
                }
                Text(runs.isEmpty ? "No recent runs reported." : "Recent runs").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                ForEach(runs.prefix(10)) { run in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Image(systemName: run.status == "completed" ? "checkmark.circle" : (run.status == "failed" ? "xmark.circle" : "circle"))
                            .foregroundStyle(run.status == "failed" ? Color.red : Color.secondary)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(when(run.startedAt) ?? run.startedAt).font(.callout)
                            if let error = run.error, !error.isEmpty { Text(error).font(.caption).foregroundStyle(.secondary).lineLimit(2) }
                        }
                        Spacer()
                        if let text = run.slackOutputUrl, let url = URL(string: text), url.scheme == "https" {
                            Button("Output") { openURL(url) }.buttonStyle(.borderless).font(.caption)
                        }
                    }
                }
            }
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 10).strokeBorder(Theme.hairline))
    }
}
