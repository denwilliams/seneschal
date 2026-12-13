import SwiftUI
import SeneschalCore

@main
struct SeneschalMacApp: App {
    @State private var app = DevelopmentHooks.makeAppModel()
    @State private var dictation = DevelopmentHooks.makeDictation()

    var body: some Scene {
        WindowGroup("Seneschal") {
            MacRootView()
                .environment(app)
                .environment(dictation)
                .frame(minWidth: 900, minHeight: 560)
                .task {
                    DevelopmentHooks.applyAppearance()
                    await DevelopmentHooks.connect(app)
                    DevelopmentHooks.runScript(app, dictation: dictation)
                }
        }
        .defaultSize(width: 1240, height: 780)
        .commands {
            CommandGroup(replacing: .newItem) {}
            CommandGroup(after: .toolbar) {
                Button("Refresh Projects") { app.requestTreeRefresh() }.keyboardShortcut("r", modifiers: .command)
                if app.signedInAs != nil { Button("Sign Out of Cloudflare Access") { app.signOut() } }
            }
        }
    }
}

struct MacRootView: View {
    @Environment(AppModel.self) private var app
    @State private var showsPanel = true
    @State private var speech = MacReplySpeechSession()

    var body: some View {
        root
            .environment(speech)
            .background(SpeechWindowBridge(session: speech).frame(width: 0, height: 0))
            .onChange(of: app.selectedProjectId) { _, _ in speech.disable() }
            .onChange(of: app.openThreadKey) { _, _ in speech.disable() }
            .onChange(of: app.serverURL) { _, _ in speech.disable() }
            .onChange(of: app.signedInAs) { _, _ in speech.disable() }
            .onChange(of: app.phase) { _, _ in speech.disable() }
            .onChange(of: showsPanel) { _, _ in speech.disable() }
    }

    @ViewBuilder private var root: some View {
        switch app.phase {
        case .connected:
            NavigationSplitView {
                Sidebar()
                    .navigationSplitViewColumnWidth(min: 200, ideal: 230, max: 320)
            } detail: {
                ProjectDetail(showsPanel: $showsPanel)
            }
        case .needsSignIn:
            SignInView()
        case .needsConnection, .connecting, .failed:
            ConnectView()
        }
    }
}

private struct Sidebar: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        List(selection: Binding(get: { app.selectedProjectId }, set: { app.select(project: $0) })) {
            Section("Projects") {
                ForEach(app.projects) { project in
                    ProjectRow(project: project).tag(project.id)
                }
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(alignment: .leading, spacing: 2) {
                Divider()
                HStack(spacing: 6) {
                    Circle().fill(app.treeError == nil ? Color.green : Theme.attention).frame(width: 7, height: 7)
                    VStack(alignment: .leading, spacing: 0) {
                        Text(app.harnessName).font(.caption).lineLimit(1)
                        Text(app.treeError == nil ? (app.serverURL?.host() ?? "") : (app.projects.isEmpty ? "Not reachable. Trying again." : "Not reachable. Showing the last list."))
                            .font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                    }
                    Spacer()
                    Menu {
                        Button("Refresh Projects") { app.requestTreeRefresh() }
                        Button("Disconnect") { app.disconnect() }
                    } label: { Image(systemName: "ellipsis.circle") }
                    .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
                    .accessibilityLabel("Harness options")
                }
                .padding(.horizontal, 12).padding(.vertical, 8)
            }
            // Opaque, so the last projects scroll under it instead of showing through.
            .background(.bar)
        }
    }
}

private struct ProjectDetail: View {
    @Environment(AppModel.self) private var app
    @Binding var showsPanel: Bool

    var body: some View {
        if let project = app.selectedProject, let main = app.mainConversation {
            HStack(spacing: 0) {
                VStack(spacing: 0) {
                    PaneHeader(title: "Main conversation", systemImage: "bubble.left", state: project.nodes.first { $0.kind == .main }?.state ?? .idle)
                    Divider()
                    ConversationView(model: main, target: ConversationTarget(project: project.displayName), sendUnavailableReason: app.sendUnavailableReason)
                        .id(main.channelId)
                }
                .frame(minWidth: 380)
                if showsPanel {
                    Divider()
                    ThreadPanel(project: project)
                        .frame(minWidth: 300, idealWidth: 400, maxWidth: 460)
                }
            }
            // A thread reference anywhere opens it in the detail pane, showing the pane if it was hidden.
            .environment(\.openThread, OpenThreadAction { key in
                app.open(thread: key)
                showsPanel = true
            })
            .navigationTitle(project.displayName)
            .navigationSubtitle(subtitle(project))
            .toolbar {
                ToolbarItem(placement: .primaryAction) {
                    Button { showsPanel.toggle() } label: { Label("Details", systemImage: "sidebar.trailing") }
                        .help(showsPanel ? "Hide the detail pane" : "Show threads, workflows, context, workspace and schedules")
                }
            }
        } else {
            ContentUnavailableView("No project selected", systemImage: "square.stack.3d.up", description: Text("Choose a project to open its main conversation."))
        }
    }

    private func subtitle(_ project: TreeChannel) -> String {
        if !project.live { return "Not open in the harness" }
        let needs = project.attentionCount
        let working = project.nodes.filter { $0.state == .running }.count
        var parts: [String] = []
        if needs > 0 { parts.append("\(needs) need\(needs == 1 ? "s" : "") you") }
        if working > 0 { parts.append("\(working) working") }
        return parts.isEmpty ? "Idle" : parts.joined(separator: " · ")
    }
}

/// The trailing pane: Threads, Context, Workspace or Scheduled for the selected project.
private struct ThreadPanel: View {
    @Environment(AppModel.self) private var app
    let project: TreeChannel
    @SceneStorage("projectPane") private var paneName = DevelopmentHooks.initialPane ?? ProjectPane.threads.rawValue

    private var pane: ProjectPane { ProjectPane(rawValue: paneName) ?? .threads }

    var body: some View {
        VStack(spacing: 0) {
            Picker("Show", selection: $paneName) {
                ForEach(ProjectPane.allCases) { Text($0.title).tag($0.rawValue) }
            }
            .pickerStyle(.menu).accessibilityIdentifier("projectPane")
            .padding(.horizontal, 12).frame(height: 40)
            Divider()
            switch pane {
            case .threads: threads
            case .workflows: if let workflows = app.workflows { WorkflowBrowser(model: workflows).id(workflows.channelId) }
            case .context: if let surfaces = app.surfaces { ContextView(surfaces: surfaces).id(surfaces.channelId) }
            case .workspace: if let surfaces = app.surfaces { WorkspaceView(surfaces: surfaces).id(surfaces.channelId) }
            case .scheduled: if let surfaces = app.surfaces { ScheduledView(surfaces: surfaces).id(surfaces.channelId) }
            }
        }
        .frame(maxHeight: .infinity, alignment: .top)
        .background(.background)
        .onAppear { if let pane = DevelopmentHooks.initialPane { paneName = pane } }
        // Opening a thread from a card brings the Threads pane forward.
        .onChange(of: app.openThreadKey) { _, key in if key != nil { paneName = ProjectPane.threads.rawValue } }
    }

    @ViewBuilder private var threads: some View {
        if let key = app.openThreadKey, let thread = app.threadConversation {
            let node = app.threadNode(key)
            let title = app.threadTitle(key)
            PaneHeader(title: title, systemImage: "arrow.turn.down.right", state: node?.state ?? .idle, leading: {
                Button { app.open(thread: nil) } label: { Label("Threads", systemImage: "chevron.left").labelStyle(.iconOnly) }
                    .buttonStyle(.borderless).help("Back to all threads")
                    .keyboardShortcut("[", modifiers: .command)
                if let node, node.canRename == true { RenameThreadButton(node: node).id(key) }
            })
            Divider()
            ThreadAttentionBanner(threadKey: key)
            ConversationView(model: thread, target: ConversationTarget(project: project.displayName, thread: title), sendUnavailableReason: app.sendUnavailableReason)
                .id(key)
        } else {
            ThreadList(project: project) { app.open(thread: $0) }
                .listStyle(.inset)
        }
    }
}

/// Names the conversation a pane shows, so it is always clear which one a composer below it belongs to.
private struct PaneHeader<Leading: View>: View {
    let title: String
    let systemImage: String
    let state: ActivityState
    @ViewBuilder var leading: () -> Leading

    init(title: String, systemImage: String, state: ActivityState, @ViewBuilder leading: @escaping () -> Leading = { EmptyView() }) {
        self.title = title; self.systemImage = systemImage; self.state = state; self.leading = leading
    }

    var body: some View {
        HStack(spacing: 8) {
            leading()
            Image(systemName: systemImage).foregroundStyle(.secondary)
            Text(title).font(.headline).lineLimit(1)
            Spacer()
            StateBadge(state: state, showsLabel: true)
        }
        .padding(.horizontal, 16).frame(height: 40)
    }
}
