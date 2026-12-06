import SwiftUI
import SeneschalCore

struct ProjectRow: View {
    let project: TreeChannel

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: project.isDm ? "person.crop.circle" : project.factory != nil ? "hammer" : "number")
                .foregroundStyle(.secondary).frame(width: 18)
            Text(project.displayName).lineLimit(1)
                .foregroundStyle(project.live ? .primary : .secondary)
            Spacer(minLength: 4)
            if project.attentionCount > 0 {
                Text("\(project.attentionCount)").font(.caption2.weight(.semibold)).monospacedDigit()
                    .padding(.horizontal, 6).padding(.vertical, 1)
                    .background(Theme.attention.opacity(0.9), in: Capsule()).foregroundStyle(.white)
                    .accessibilityLabel("\(project.attentionCount) need you")
            } else if project.state == .running {
                RunningDot().accessibilityLabel("Working")
            } else if !project.live {
                Image(systemName: "moon.zzz").imageScale(.small).foregroundStyle(.tertiary).accessibilityLabel("Not open in the harness")
            }
        }
    }
}

/// The selected project's threads: what the assistant is working on, and what is waiting on a person.
struct ThreadList: View {
    @Environment(AppModel.self) private var app
    @State private var showLongWaiting = false
    let project: TreeChannel
    let open: (String) -> Void

    private var attention: [TreeNode] { project.threads.filter { $0.state == .blocked } }
    private var active: [TreeNode] { project.threads.filter { $0.state == .running || $0.state == .waiting } }
    private var recent: [TreeNode] { project.threads.filter { $0.state == .idle || $0.state == .unknown } }

    var body: some View {
        let cards = app.attention?.cards ?? []
        if project.threads.isEmpty && cards.isEmpty && app.attention?.outcome == nil {
            ContentUnavailableView("No threads", systemImage: "list.bullet.indent", description: Text(project.live
                ? "When you ask for work in the main conversation, the assistant opens a thread for it. They appear here."
                : "This project is not open in the harness, so its threads cannot be listed."))
        } else {
            List {
                if let attention = app.attention, let outcome = attention.outcome {
                    ActionOutcomeView(outcome: outcome) { attention.dismissOutcome() }.listRowSeparator(.hidden)
                }
                let fresh = cards.filter { !$0.isLongWaiting() }
                let old = cards.filter { $0.isLongWaiting() }
                if !fresh.isEmpty {
                    Section {
                        ForEach(fresh) { card in
                            DecisionCardView(card: card).listRowSeparator(.hidden)
                        }
                    } header: { Text("Needs you") } footer: {
                        if app.attention?.error != nil { Text("These could not be refreshed and may be out of date.") }
                    }
                }
                if !old.isEmpty {
                    // Still waiting as far as the harness knows, but not news: folded away so today's work leads.
                    Section {
                        DisclosureGroup("Waiting more than two weeks (\(old.count))", isExpanded: $showLongWaiting) {
                            ForEach(old) { card in
                                DecisionCardView(card: card).listRowSeparator(.hidden)
                            }
                        }
                    }
                }
                // A thread with a card above is not listed a second time as needing you.
                section(cards.isEmpty ? "Needs you" : "Also waiting", attention.filter { node in !cards.contains { $0.threadKey == node.id } })
                section("Working", active)
                section("Recent", recent)
                if let hidden = project.hiddenNodes, hidden > 0 {
                    Text("\(hidden) older conversations are not listed.").font(.caption).foregroundStyle(.secondary)
                }
            }
        }
    }

    @ViewBuilder private func section(_ title: String, _ nodes: [TreeNode]) -> some View {
        if !nodes.isEmpty {
            Section(title) {
                ForEach(nodes) { node in
                    Button { open(node.id) } label: { ThreadRow(node: node, title: app.threadTitle(node.id)) }
                        .buttonStyle(.plain)
                }
            }
        }
    }
}

struct ThreadRow: View {
    let node: TreeNode
    let title: String

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            VStack(alignment: .leading, spacing: 3) {
                Text(title).lineLimit(2)
                HStack(spacing: 6) {
                    if node.state != .idle && node.state != .unknown { StateBadge(state: node.state, showsLabel: true) }
                    if let date = DisplayText.date(node.lastActivity) {
                        Text(date, format: .relative(presentation: .named)).font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
            Spacer(minLength: 4)
            Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
        }
        .contentShape(Rectangle())
        .padding(.vertical, 3)
    }
}

struct ConnectView: View {
    @Environment(AppModel.self) private var app
    @State private var address = ""

    var body: some View {
        VStack(spacing: 18) {
            Image(systemName: "building.columns").font(.system(size: 44)).foregroundStyle(Theme.accent)
            Text("Connect to your harness").font(.title2.weight(.semibold))
            Text("Enter the address of the Seneschal web console. The app talks to the harness directly.")
                .multilineTextAlignment(.center).foregroundStyle(.secondary).frame(maxWidth: 380)
            HStack {
                TextField("http://127.0.0.1:3012", text: $address)
                    .textFieldStyle(.roundedBorder).autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never).keyboardType(.URL)
                    #endif
                    .onSubmit(connect)
                Button("Connect", action: connect).buttonStyle(.borderedProminent)
                    .disabled(address.trimmingCharacters(in: .whitespaces).isEmpty || app.phase == .connecting)
            }
            .frame(maxWidth: 420)
            if app.phase == .connecting { ProgressView().controlSize(.small) }
            if case .failed(let error) = app.phase {
                Label(error.userMessage, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.red).font(.callout)
                    .multilineTextAlignment(.center).frame(maxWidth: 420)
            }
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .onAppear { if address.isEmpty { address = app.savedServerText } }
    }

    private func connect() { Task { await app.connect(to: address) } }
}

/// Edits only harness display metadata. The captured revision never silently overwrites another editor.
struct RenameThreadButton: View {
    @Environment(AppModel.self) private var app
    let node: TreeNode
    @State private var showing = false
    @State private var name = ""
    @State private var revision = 0
    @State private var saving = false
    @State private var error: String?

    var body: some View {
        Button {
            name = app.threadTitle(node.id); revision = node.title?.revision ?? 0; error = nil; showing = true
        } label: { Label("Rename conversation", systemImage: "pencil").labelStyle(.iconOnly) }
        .buttonStyle(.borderless).help("Rename conversation")
        .sheet(isPresented: $showing) {
            VStack(alignment: .leading, spacing: 16) {
                Text("Rename conversation").font(.headline)
                Text("Shared with the web console. Slack messages and conversation history stay unchanged.").font(.callout)
                TextField("Conversation name", text: $name).textFieldStyle(.roundedBorder).disabled(saving)
                if let error { Text(error + " Close and reopen to use the latest title.").foregroundStyle(.red).font(.callout) }
                HStack {
                    Spacer()
                    Button("Cancel") { showing = false }.disabled(saving)
                    Button(saving ? "Saving…" : "Save name") {
                        saving = true
                        Task {
                            do { try await app.renameThread(node.id, title: name.trimmingCharacters(in: .whitespacesAndNewlines), revision: revision); showing = false }
                            catch let failure as HarnessError { error = failure.userMessage; await app.refreshTree() }
                            catch { self.error = "Renaming failed." }
                            saving = false
                        }
                    }.disabled(saving || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || name.utf16.count > 120 || error != nil)
                    .keyboardShortcut(.defaultAction)
                }
            }.padding(24).frame(idealWidth: 420).interactiveDismissDisabled(saving)
        }
    }
}
