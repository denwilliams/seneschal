import SwiftUI
import SeneschalCore

@main
struct SeneschalPhoneApp: App {
    @State private var app = PhoneHooks.makeAppModel()
    @State private var dictation = Speech.makeDictation()

    var body: some Scene {
        WindowGroup {
            PhoneRootView()
                .environment(app)
                .environment(dictation)
                .task { await PhoneHooks.connect(app) }
        }
    }
}

/// The same domain as the Mac app, laid out as screens: projects, then a project's main conversation, then its threads.
struct PhoneRootView: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        switch app.phase {
        case .connected:
            NavigationStack {
                List {
                    Section {
                        ForEach(app.projects) { project in
                            NavigationLink(value: project.id) { ProjectRow(project: project) }
                        }
                    } footer: {
                        Text(app.treeError == nil ? app.harnessName : (app.projects.isEmpty ? "The harness is not reachable. Trying again." : "The harness is not reachable. Showing the last list."))
                    }
                }
                .navigationTitle("Projects")
                .navigationDestination(for: String.self) { id in PhoneProjectScreen(projectId: id) }
                .refreshable { await app.refreshTree() }
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        Menu {
                            if let who = app.signedInAs { Section("Signed in as \(who)") { Button("Sign Out") { app.signOut() } } }
                            Button("Disconnect", role: .destructive) { app.disconnect() }
                        } label: { Image(systemName: "ellipsis.circle") }
                    }
                }
            }
        case .needsSignIn:
            SignInView()
        case .needsConnection, .connecting, .failed:
            ConnectView()
        }
    }
}

private struct PhoneProjectScreen: View {
    @Environment(AppModel.self) private var app
    let projectId: String
    @State private var showsThreads = false
    @State private var surface: ProjectPane?
    /// A thread opened from a reference in the main conversation.
    @State private var referencedThread: String?

    var body: some View {
        Group {
            if let project = app.selectedProject, project.id == projectId, let main = app.mainConversation {
                ConversationView(model: main, target: ConversationTarget(project: project.displayName), sendUnavailableReason: app.sendUnavailableReason)
                    .navigationTitle(project.displayName)
                    .toolbar {
                        ToolbarItem(placement: .topBarTrailing) {
                            Menu {
                                Button { showsThreads = true } label: { Label(project.attentionCount > 0 ? "Threads (\(project.attentionCount) need you)" : "Threads", systemImage: ProjectPane.threads.systemImage) }
                                ForEach([ProjectPane.workflows, .context, .workspace, .scheduled]) { pane in
                                    Button { surface = pane } label: { Label(pane.title, systemImage: pane.systemImage) }
                                }
                            } label: { Label("Project", systemImage: "list.bullet.indent") }
                            .tint(project.attentionCount > 0 ? Theme.attention : nil)
                            .accessibilityLabel(project.attentionCount > 0 ? "Project, \(project.attentionCount) threads need you" : "Project")
                        }
                    }
                    .navigationDestination(item: $surface) { pane in
                        if let surfaces = app.surfaces {
                            Group {
                                switch pane {
                                case .context: ContextView(surfaces: surfaces)
                                case .workspace: WorkspaceView(surfaces: surfaces)
                                case .scheduled: ScheduledView(surfaces: surfaces)
                                case .workflows: if let workflows = app.workflows { WorkflowBrowser(model: workflows).id(workflows.channelId) }
                                case .threads: EmptyView()
                                }
                            }
                            .navigationTitle(pane.title).navigationBarTitleDisplayMode(.inline)
                        }
                    }
                    .navigationDestination(isPresented: $showsThreads) { PhoneThreadsScreen(project: project) }
                    .navigationDestination(item: $referencedThread) { key in PhoneThreadScreen(project: project, threadKey: key) }
                    .environment(\.openThread, OpenThreadAction { key in
                        app.open(thread: key)
                        referencedThread = key
                    })
                    .onChange(of: referencedThread) { _, key in if key == nil && !showsThreads { app.open(thread: nil) } }
            } else {
                ProgressView()
            }
        }
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { app.select(project: projectId) }
    }
}

private struct PhoneThreadsScreen: View {
    @Environment(AppModel.self) private var app
    let project: TreeChannel
    @State private var openKey: String?

    var body: some View {
        ThreadList(project: app.selectedProject ?? project) { key in
            app.open(thread: key)
            openKey = key
        }
        .navigationTitle("Threads")
        .navigationDestination(item: $openKey) { key in PhoneThreadScreen(project: project, threadKey: key) }
        .environment(\.openThread, OpenThreadAction { key in
            app.open(thread: key)
            openKey = key
        })
        .onChange(of: openKey) { _, key in if key == nil { app.open(thread: nil) } }
    }
}

/// One thread's conversation, with whatever is waiting on a person in it shown above.
private struct PhoneThreadScreen: View {
    @Environment(AppModel.self) private var app
    let project: TreeChannel
    let threadKey: String

    var body: some View {
        if let thread = app.threadConversation, thread.threadKey == threadKey {
            let title = app.threadTitle(threadKey)
            VStack(spacing: 0) {
                ThreadAttentionBanner(threadKey: threadKey)
                ConversationView(model: thread, target: ConversationTarget(project: project.displayName, thread: title), sendUnavailableReason: app.sendUnavailableReason)
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
        }
    }
}

@MainActor
enum PhoneHooks {
    static func makeAppModel() -> AppModel {
        #if DEBUG
        if ProcessInfo.processInfo.environment["SENESCHAL_SERVER"] != nil { return AppModel(settings: InMemorySettings(), credentials: InMemoryCredentials()) }
        #endif
        return AppModel(credentials: KeychainCredentials())
    }

    static func connect(_ app: AppModel) async {
        #if DEBUG
        if let server = ProcessInfo.processInfo.environment["SENESCHAL_SERVER"] { await app.connect(to: server); return }
        #endif
        await app.restore()
    }
}
