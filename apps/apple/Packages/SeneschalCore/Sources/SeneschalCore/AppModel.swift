import Foundation
import Observation

/// The app's top-level state: which harness, which projects, what is open. Shared by the Mac and iPhone apps; each
/// lays it out its own way.
@MainActor
@Observable
public final class AppModel {
    public enum Phase: Equatable {
        /// No harness address yet.
        case needsConnection
        case connecting
        case connected
        /// The harness is behind Cloudflare Access and the app has no session, or the one it had ended.
        case needsSignIn
        case failed(HarnessError)
    }

    public private(set) var phase: Phase = .needsConnection
    public private(set) var harnessName = ""
    public private(set) var projects: [TreeChannel] = []
    public private(set) var capabilities: Capabilities = .readOnly
    public private(set) var serverURL: URL?
    /// Set when the project list could not be refreshed. The last good list stays on screen while the harness is
    /// unreachable, for at most `offlineGrace`; a refusal clears it at once.
    public private(set) var treeError: HarnessError?
    public private(set) var selectedProjectId: String?
    /// The thread open beside the selected project's main conversation.
    public private(set) var openThreadKey: String?

    /// The sign-in the app is offering or has open, while `phase` is `needsSignIn`.
    public private(set) var signIn: AccessSignIn?
    /// Why the last sign-in did not take, in words for the person.
    public private(set) var signInError: String?
    /// Who the Access session says is signed in, for display only.
    public private(set) var signedInAs: String?

    @ObservationIgnored private let settings: SettingsStore
    @ObservationIgnored private let credentials: CredentialStore
    @ObservationIgnored private let makeAPI: (HarnessEndpoint) -> HarnessAPI
    @ObservationIgnored private let timing: ConversationTiming
    @ObservationIgnored private var api: HarnessAPI?
    @ObservationIgnored private var privacySession: PrivacySession?
    @ObservationIgnored private var connectionGeneration = 0
    @ObservationIgnored private var conversations: [String: ConversationModel] = [:]
    @ObservationIgnored private var openThreads: [String: String] = [:]
    @ObservationIgnored private var surfaceModels: [String: ProjectSurfaces] = [:]
    @ObservationIgnored private var workflowModels: [String: ProjectWorkflows] = [:]
    @ObservationIgnored private var attentionModels: [String: ProjectAttention] = [:]
    /// What the selected project's tree looked like when its attention was last read, so it is read again only on a change.
    @ObservationIgnored private var attentionStamp: String?
    @ObservationIgnored private var treeTask: Task<Void, Never>?
    @ObservationIgnored private var pollTask: Task<Void, Never>?
    @ObservationIgnored private let pollInterval: Duration?
    /// How long content may stay on screen without the harness confirming this session still has access.
    @ObservationIgnored private let offlineGrace: TimeInterval
    @ObservationIgnored private let now: () -> Date
    /// When the harness last answered the project list, which is when it last confirmed what this session may see.
    @ObservationIgnored private var lastConfirmed: Date?

    public init(settings: SettingsStore = UserDefaultsSettings(), credentials: CredentialStore = InMemoryCredentials(), timing: ConversationTiming = ConversationTiming(), pollInterval: Duration? = .seconds(30),
                offlineGrace: TimeInterval = 120, now: @escaping () -> Date = Date.init,
                makeAPI: @escaping (HarnessEndpoint) -> HarnessAPI = { HTTPHarnessAPI(endpoint: $0) }) {
        self.settings = settings; self.credentials = credentials; self.makeAPI = makeAPI; self.timing = timing; self.pollInterval = pollInterval
        self.offlineGrace = offlineGrace; self.now = now
        settings.clearSensitiveState()
    }

    public var savedServerText: String { settings.string(SettingsKey.serverURL) ?? "" }
    public var selectedProject: TreeChannel? { projects.first { $0.id == selectedProjectId } }
    public var canSend: Bool { capabilities.features.sendMessage }
    /// Why the composer is off, when it is.
    public var sendUnavailableReason: String? {
        canSend ? nil : (capabilities.reason ?? "This harness does not accept messages from the app yet. You can read and follow along live.")
    }

    // MARK: Connection

    /// Reconnect to the harness used last time, if there was one.
    public func restore() async {
        guard phase == .needsConnection, let text = settings.string(SettingsKey.serverURL), !text.isEmpty else { return }
        await connect(to: text)
    }

    public func connect(to text: String) async {
        guard let url = HarnessEndpoint.parse(text) else {
            phase = .failed(.transport("That is not an http or https address."))
            return
        }
        teardown()
        let generation = connectionGeneration
        phase = .connecting
        let host = Self.credentialKey(url)
        var token = credentials.token(for: host)
        // A session that has already ended would only earn a refusal.
        if let held = token, let expiry = AccessSession.expiry(of: held), expiry <= Date() { credentials.set(nil, for: host); token = nil }
        let api = makeAPI(HarnessEndpoint(baseURL: url, token: token))
        do {
            async let tree = api.tree()
            async let caps = api.capabilities()
            let (loadedTree, loadedCaps) = try await (tree, caps)
            guard generation == connectionGeneration, !Task.isCancelled else { return }
            let session = PrivacySession { [weak self] channel, error in
                guard let self, self.connectionGeneration == generation else { return }
                // Only a refusal arrives here. A lost connection or a server error is handled by whoever made the read.
                if error == .unauthorized, let url = self.serverURL { self.requireSignIn(at: url); self.signInError = "Your session ended. Sign in again to carry on."; return }
                self.clearProjects(channel: channel)
                if channel == nil { self.treeError = error } else { self.requestTreeRefresh() }
            }
            privacySession = session
            self.api = PrivacyAPI(base: api, session: session)
            serverURL = url
            capabilities = loadedCaps
            settings.set(url.absoluteString, for: SettingsKey.serverURL)
            signedInAs = token.flatMap(AccessSession.email)
            signIn = nil; signInError = nil
            apply(loadedTree)
            phase = .connected
            startPolling()
        } catch HarnessError.unauthorized {
            guard generation == connectionGeneration else { return }
            // Remember the address, so the sign-in screen comes back after a relaunch too.
            settings.set(url.absoluteString, for: SettingsKey.serverURL)
            requireSignIn(at: url)
        } catch let error as HarnessError { if generation == connectionGeneration { phase = .failed(error) }
        } catch { if generation == connectionGeneration { phase = .failed(.transport(error.localizedDescription)) } }
    }

    // MARK: Sign-in

    static func credentialKey(_ url: URL) -> String {
        let host = url.host?.lowercased() ?? ""
        return url.port.map { "\(host):\($0)" } ?? host
    }

    private func requireSignIn(at url: URL) {
        credentials.set(nil, for: Self.credentialKey(url))
        teardown()
        signIn = AccessSignIn(baseURL: url)
        phase = .needsSignIn
    }

    /// The system sign-in sheet came back. A callback that does not answer the sign-in on offer changes nothing.
    public func completeSignIn(callback: URL) async {
        guard phase == .needsSignIn, let attempt = signIn else { return }
        do {
            let token = try attempt.token(from: callback)
            credentials.set(token, for: Self.credentialKey(attempt.baseURL))
            signInError = nil
            await connect(to: attempt.baseURL.absoluteString)
            if phase == .needsSignIn { signInError = "The harness did not accept that session. Check that your account is allowed, then try again." }
        } catch AccessSignIn.Failure.expired { signInError = "That session had already ended. Try again."
        } catch { signInError = "Sign-in did not finish. Try again." }
    }

    /// The sheet was closed or failed before returning.
    public func signInFailed(_ message: String?) { signInError = message }

    /// Forget the Access session for this harness and ask for a new one.
    public func signOut() {
        guard let url = serverURL ?? signIn?.baseURL else { return }
        signedInAs = nil
        requireSignIn(at: url)
    }

    /// Forget this harness, including all in-memory content and unsent drafts.
    public func disconnect() {
        if let url = serverURL ?? signIn?.baseURL { credentials.set(nil, for: Self.credentialKey(url)) }
        signIn = nil; signInError = nil; signedInAs = nil
        teardown()
        settings.set(nil, for: SettingsKey.serverURL)
        phase = .needsConnection
    }

    /// Stop everything as a quit would, keeping what is remembered. For tests of relaunch.
    func disconnectForRelaunch() { teardown(); phase = .needsConnection }

    private func teardown() {
        connectionGeneration += 1
        privacySession?.invalidate(); privacySession = nil
        clearProjects(channel: nil)
        settings.clearSensitiveState()
        pollTask?.cancel(); pollTask = nil
        treeTask?.cancel(); treeTask = nil
        for model in conversations.values { model.invalidate() }
        conversations = [:]; openThreads = [:]
        surfaceModels = [:]
        attentionModels = [:]; attentionStamp = nil
        for model in workflowModels.values { model.stop() }
        workflowModels = [:]
        signedInAs = nil
        api = nil; projects = []; harnessName = ""; capabilities = .readOnly; serverURL = nil; treeError = nil; lastConfirmed = nil
        selectedProjectId = nil; openThreadKey = nil
    }

    private func clearProjects(channel: String?) {
        let ids = Set(channel.map { [$0] } ?? projects.map(\.id))
        for id in ids { privacySession?.revoke(id); openThreads[id] = nil }
        for (key, model) in conversations where channel == nil || ids.contains(model.channelId) { model.invalidate(); conversations[key] = nil }
        for (key, model) in surfaceModels where channel == nil || ids.contains(key) { model.invalidate(); surfaceModels[key] = nil }
        for (key, model) in attentionModels where channel == nil || ids.contains(key) { model.invalidate(); attentionModels[key] = nil }
        for (key, model) in workflowModels where channel == nil || ids.contains(key) { model.invalidate(); workflowModels[key] = nil }
        projects.removeAll { channel == nil || ids.contains($0.id) }
        if channel == nil || selectedProjectId == channel { selectedProjectId = nil; openThreadKey = nil; attentionStamp = nil }
        settings.clearSensitiveState()
    }

    private func startPolling() {
        guard let pollInterval else { return }
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                // Come back sooner while the harness is not answering.
                let unreachable = self?.treeError != nil
                try? await Task.sleep(for: unreachable ? min(pollInterval, .seconds(5)) : pollInterval)
                await self?.refreshTree()
            }
        }
    }

    // MARK: Projects

    /// Re-read the project list. Calls made while one is in flight are dropped: the one in flight is new enough.
    public func requestTreeRefresh() {
        guard treeTask == nil else { return }
        treeTask = Task { [weak self] in
            await self?.refreshTree()
            self?.treeTask = nil
        }
    }

    public func refreshTree() async {
        guard let api else { return }
        let generation = connectionGeneration
        do {
            let tree = try await api.tree()
            guard generation == connectionGeneration, !Task.isCancelled else { return }
            apply(tree)
            treeError = nil
        } catch HarnessError.unauthorized {
            // The Access session ended while the app was open.
            if let url = serverURL { requireSignIn(at: url); signInError = "Your session ended. Sign in again to carry on." }
        } catch let error as HarnessError {
            guard generation == connectionGeneration else { return }
            treeError = error
            // A refusal ends access now. No answer at all (a dropped connection, a timeout, a server error) keeps the last
            // list, but not for long: there is no offline viewer, so content goes once access has been unconfirmed too long.
            let unconfirmed = lastConfirmed.map { now().timeIntervalSince($0) } ?? .infinity
            if error.isRefusal || unconfirmed >= offlineGrace { clearProjects(channel: nil) }
        } catch {}
    }

    private func apply(_ tree: TreeResponse) {
        let visible = Set(tree.channels.filter(\.linkable).map(\.id))
        for project in projects where !visible.contains(project.id) { clearProjects(channel: project.id) }
        privacySession?.restore(visible)
        lastConfirmed = now()
        harnessName = tree.harnessName
        projects = tree.channels.filter(\.linkable)
        if selectedProjectId == nil || !projects.contains(where: { $0.id == selectedProjectId }) {
            let fallback = projects.first { $0.live && !$0.isDm } ?? projects.first
            setSelection(fallback?.id)
        } else {
            // The front door can move (the harness starts a new main conversation); follow it.
            syncFollowing()
        }
        refreshAttentionIfChanged()
    }

    // MARK: Attention

    /// What is waiting on a person in the selected project.
    public var attention: ProjectAttention? {
        guard let api, let project = selectedProjectId else { return nil }
        if let existing = attentionModels[project] { return existing }
        let model = ProjectAttention(channelId: project, api: api)
        attentionModels[project] = model
        return model
    }

    /// Read the selected project's attention again when its tree says something changed. Reading starts no work.
    private func refreshAttentionIfChanged() {
        guard let project = selectedProject, project.live, !project.isDm else { return }
        let stamp = project.id + "|" + project.state.rawValue + "|" + String(project.stateRev ?? 0) + "|" + String(project.jobVersion ?? 0) + "|"
            + project.nodes.map { "\($0.id):\($0.state.rawValue)" }.joined(separator: ",")
        guard stamp != attentionStamp, let model = attention else { return }
        attentionStamp = stamp
        Task { await model.refresh() }
    }

    /// Canonical server metadata, independent of which parent transcript pages are loaded.
    public func threadTitle(_ key: String) -> String {
        return threadNode(key).map(DisplayText.threadTitle) ?? "Thread"
    }

    public func renameThread(_ key: String, title: String, revision: Int) async throws {
        guard let api, let project = selectedProject, !project.isDm, threadNode(key)?.canRename == true else {
            throw HarnessError.forbidden("This conversation cannot be renamed.")
        }
        _ = try await api.renameThread(channelId: project.id, threadKey: key, title: title, revision: revision)
        await conversations["\(project.id)/\(key)"]?.refresh()
        await refreshTree()
    }

    public func select(project id: String?) { setSelection(id) }

    private func setSelection(_ id: String?) {
        guard id != selectedProjectId else { return }
        for model in workflowModels.values { model.stop() }
        selectedProjectId = id
        openThreadKey = id.flatMap { openThreads[$0] }
        syncFollowing()
        attentionStamp = nil
        refreshAttentionIfChanged()
    }

    public func open(thread key: String?) {
        guard let project = selectedProjectId, key != openThreadKey else { return }
        openThreadKey = key
        openThreads[project] = key
        syncFollowing()
    }

    // MARK: Conversations

    public var mainConversation: ConversationModel? {
        selectedProject.flatMap { conversation(channelId: $0.id, threadKey: $0.mainKey, isMain: true) }
    }

    public var threadConversation: ConversationModel? {
        guard let project = selectedProjectId, let key = openThreadKey else { return nil }
        return conversation(channelId: project, threadKey: key)
    }

    public func threadNode(_ key: String) -> TreeNode? {
        guard let project = selectedProject else { return nil }
        if let listed = project.nodes.first(where: { $0.id == key }) { return listed }
        // A remembered older thread can be outside the bounded tree. Use its own snapshot, never a parent transcript.
        guard !project.isDm, let state = conversations["\(project.id)/\(key)"]?.state, state.available, !state.redacted, state.loadedOnce else { return nil }
        return TreeNode(id: key, kind: .thread, label: key, state: state.running ? .running : .idle, title: state.title, canRename: state.canRename)
    }

    /// The model for a conversation. One instance per conversation per connection, so its history and its draft are
    /// never shared with, or sent to, another.
    public func conversation(channelId: String, threadKey: String, isMain: Bool? = nil) -> ConversationModel? {
        guard let api, serverURL != nil, projects.contains(where: { $0.id == channelId }) else { return nil }
        let id = "\(channelId)/\(threadKey)"
        if let existing = conversations[id] { return existing }
        let model = ConversationModel(
            channelId: channelId, threadKey: threadKey, api: api, timing: timing, isMain: isMain,
            onTreeChanged: { [weak self] in self?.requestTreeRefresh() })
        conversations[id] = model
        return model
    }

    /// The selected project's workflow index, independent of its conversation tree.
    public var workflows: ProjectWorkflows? {
        guard let api, let project = selectedProjectId else { return nil }
        if let existing = workflowModels[project] { return existing }
        let model = ProjectWorkflows(channelId: project, api: api)
        workflowModels[project] = model
        return model
    }

    /// The read-only context, workspace and schedule views of the selected project.
    public var surfaces: ProjectSurfaces? {
        guard let api, let serverURL, let project = selectedProjectId else { return nil }
        if let existing = surfaceModels[project] { return existing }
        let model = ProjectSurfaces(channelId: project, api: api, baseURL: serverURL)
        surfaceModels[project] = model
        return model
    }

    /// Follow what is on screen and nothing else: the selected project's main conversation and its open thread.
    private func syncFollowing() {
        var wanted: Set<String> = []
        let mainKey = selectedProject?.mainKey ?? "main"
        if let project = selectedProjectId {
            wanted.insert("\(project)/\(mainKey)")
            if let key = openThreadKey { wanted.insert("\(project)/\(key)") }
        }
        for (id, model) in conversations where !wanted.contains(id) { model.stop() }
        if let project = selectedProjectId {
            conversation(channelId: project, threadKey: mainKey, isMain: true)?.start()
            if let key = openThreadKey { conversation(channelId: project, threadKey: key)?.start() }
        }
    }
}
