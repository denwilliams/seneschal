import Foundation
import Observation

// Read-only views of what belongs to a project: its context, its workspace, and its scheduled work. Wire types follow
// `src/console2/api-types.ts`; every field the server might omit has a default, so an older or newer harness still decodes.

private extension KeyedDecodingContainer {
    func value<T: Decodable>(_ key: Key, or fallback: T) -> T { ((try? decodeIfPresent(T.self, forKey: key)) ?? nil) ?? fallback }
    func optional<T: Decodable>(_ key: Key) -> T? { (try? decodeIfPresent(T.self, forKey: key)) ?? nil }
}

public struct MemoryFile: Decodable, Sendable, Hashable, Identifiable {
    public var name: String
    /// `channel` (this project), `shared`, or `dreams`.
    public var scope: String
    public var bytes: Int
    public var modified: String?
    /// Absent when the server withholds it (direct messages).
    public var text: String?
    public var truncated: Bool
    public var redacted: Bool
    public var id: String { "\(scope)/\(name)" }

    enum CodingKeys: String, CodingKey { case name, scope, bytes, modified, text, truncated, redacted }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decode(String.self, forKey: .name)
        scope = c.value(.scope, or: "channel"); bytes = c.value(.bytes, or: 0); modified = c.optional(.modified)
        text = c.optional(.text); truncated = c.value(.truncated, or: false); redacted = c.value(.redacted, or: false)
    }
}

public struct MemoryResponse: Decodable, Sendable {
    public var files: [MemoryFile]
    enum CodingKeys: String, CodingKey { case files }
    public init(from decoder: Decoder) throws { files = try decoder.container(keyedBy: CodingKeys.self).value(.files, or: []) }
}

public struct SkillInfo: Decodable, Sendable, Hashable, Identifiable {
    public var name: String
    public var source: String
    public var collection: String?
    public var id: String { "\(source)/\(collection ?? "")/\(name)" }
    enum CodingKeys: String, CodingKey { case name, source, collection }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decode(String.self, forKey: .name); source = c.value(.source, or: ""); collection = c.optional(.collection)
    }
}

/// A connector the project is configured with. Listing one says nothing about its credentials, and the app never asks for them.
public struct ConnectorInfo: Decodable, Sendable, Hashable, Identifiable {
    public var name: String
    public var transport: String
    public var toolsLoaded: Bool
    /// The connector still needs its sign-in completed in the web console.
    public var connectable: Bool
    public var id: String { name }
    enum CodingKeys: String, CodingKey { case name, transport, toolsLoaded, connectable }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decode(String.self, forKey: .name); transport = c.value(.transport, or: "")
        toolsLoaded = c.value(.toolsLoaded, or: false); connectable = c.value(.connectable, or: false)
    }
}

public struct NamedItem: Decodable, Sendable, Hashable, Identifiable {
    public var name: String
    public var description: String?
    public var model: String?
    public var id: String { name }
}

public struct CapabilitiesOverview: Decodable, Sendable {
    public var skills: [SkillInfo]
    public var connectors: [ConnectorInfo]
    public var subagents: [NamedItem]
    public var jobs: [NamedItem]
    public var knowledgeBases: [NamedItem]
    public var knowledgeFiles: [NamedItem]
    enum CodingKeys: String, CodingKey { case skills, connectors, subagents, jobs, knowledgeBases, knowledgeFiles }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        skills = c.value(.skills, or: []); connectors = c.value(.connectors, or: []); subagents = c.value(.subagents, or: [])
        jobs = c.value(.jobs, or: []); knowledgeBases = c.value(.knowledgeBases, or: []); knowledgeFiles = c.value(.knowledgeFiles, or: [])
    }
    public var isEmpty: Bool { skills.isEmpty && connectors.isEmpty && subagents.isEmpty && jobs.isEmpty && knowledgeBases.isEmpty && knowledgeFiles.isEmpty }
}

public struct Schedule: Decodable, Sendable, Hashable, Identifiable {
    public struct Heartbeat: Decodable, Sendable, Hashable { public var intervalMinutes: Int; public var enabled: Bool }
    public var id: String
    public var title: String
    public var prompt: String
    public var cron: String?
    public var runAt: String?
    public var timezone: String
    public var quiet: Bool
    public var reminder: Bool
    public var nextRun: String?
    public var lastRun: String?
    public var lastError: String?
    public var runCount: Int
    public var heartbeat: Heartbeat?

    enum CodingKeys: String, CodingKey { case id, title, prompt, cron, runAt, timezone, quiet, reminder, nextRun, lastRun, lastError, runCount, heartbeat }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = c.value(.title, or: ""); prompt = c.value(.prompt, or: ""); cron = c.optional(.cron); runAt = c.optional(.runAt)
        timezone = c.value(.timezone, or: ""); quiet = c.value(.quiet, or: false); reminder = c.value(.reminder, or: false)
        nextRun = c.optional(.nextRun); lastRun = c.optional(.lastRun); lastError = c.optional(.lastError)
        runCount = c.value(.runCount, or: 0); heartbeat = c.optional(.heartbeat)
    }

    /// What to call the job when it has no title (direct messages hide the title and prompt).
    public var displayTitle: String {
        if !title.isEmpty { return title }
        if heartbeat != nil { return "Heartbeat" }
        let firstLine = prompt.split(separator: "\n").first.map(String.init) ?? ""
        return firstLine.isEmpty ? "Scheduled job" : firstLine
    }

    /// When it runs, in the server's own terms. The app does not reinterpret a cron expression.
    public var timing: String {
        if let heartbeat { return "Every \(heartbeat.intervalMinutes) min" + (heartbeat.enabled ? "" : " (off)") }
        if let cron { return timezone.isEmpty ? "cron \(cron)" : "cron \(cron) · \(timezone)" }
        if runAt != nil { return timezone.isEmpty ? "Once" : "Once · \(timezone)" }
        return "No schedule reported"
    }
}

public struct ScheduleRun: Decodable, Sendable, Hashable, Identifiable {
    public var id: String
    public var taskId: String
    public var startedAt: String
    public var endedAt: String?
    /// `completed` or `failed`. Nothing else is reported, so nothing else is shown.
    public var status: String
    public var error: String?
    /// Where the run's output was posted, when it posted anything. Quiet runs have none.
    public var slackOutputUrl: String?
}

public struct ScheduledOverview: Decodable, Sendable {
    public var schedules: [Schedule]
    public var runs: [ScheduleRun]
    enum CodingKeys: String, CodingKey { case schedules, scheduleRuns }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        schedules = c.value(.schedules, or: []); runs = c.value(.scheduleRuns, or: [])
    }
    public func runs(for schedule: Schedule) -> [ScheduleRun] {
        runs.filter { $0.taskId == schedule.id }.sorted { $0.startedAt > $1.startedAt }
    }
}

public struct WorkspaceEntry: Decodable, Sendable, Hashable, Identifiable {
    public var name: String
    /// `directory`, `file`, `database`, `symlink` or `other`.
    public var kind: String
    public var size: Int
    public var modified: String?
    public var id: String { name }
    public var isDirectory: Bool { kind == "directory" }
    enum CodingKeys: String, CodingKey { case name, kind, size, modified }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decode(String.self, forKey: .name); kind = c.value(.kind, or: "other"); size = c.value(.size, or: 0); modified = c.optional(.modified)
    }
}

public struct WorkspaceListing: Decodable, Sendable {
    public var path: String
    public var entries: [WorkspaceEntry]
    public var nextOffset: Int?
    enum CodingKeys: String, CodingKey { case path, entries, nextOffset }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        path = c.value(.path, or: ""); entries = c.value(.entries, or: []); nextOffset = c.optional(.nextOffset)
    }
}

public struct PublishedFile: Decodable, Sendable, Hashable, Identifiable {
    public var path: String
    public var size: Int
    public var modified: String?
    /// Where the harness serves it, relative to the harness address.
    public var url: String
    public var id: String { path }
    enum CodingKeys: String, CodingKey { case path, size, modified, url }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        path = try c.decode(String.self, forKey: .path); size = c.value(.size, or: 0); modified = c.optional(.modified); url = c.value(.url, or: "")
    }
}

public struct PublishedFiles: Decodable, Sendable {
    public var enabled: Bool
    public var reason: String?
    public var entries: [PublishedFile]
    public var truncated: Bool
    enum CodingKeys: String, CodingKey { case enabled, reason, entries, truncated }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        enabled = c.value(.enabled, or: false); reason = c.optional(.reason); entries = c.value(.entries, or: []); truncated = c.value(.truncated, or: false)
    }
}

/// The state of something read from the harness.
public enum Loadable<Value: Sendable>: Sendable {
    case idle, loading, loaded(Value), failed(HarnessError)
    public var value: Value? { if case .loaded(let value) = self { return value }; return nil }
    public var error: HarnessError? { if case .failed(let error) = self { return error }; return nil }
    public var isLoading: Bool { if case .loading = self { return true }; return false }
}

/// Everything a project's detail panes read. Loaded on demand when a pane is opened, never in the background.
@Observable @MainActor
public final class ProjectSurfaces {
    public let channelId: String
    @ObservationIgnored private let api: HarnessAPI
    @ObservationIgnored private let baseURL: URL

    public private(set) var memory: Loadable<[MemoryFile]> = .idle
    public private(set) var capabilities: Loadable<CapabilitiesOverview> = .idle
    public private(set) var scheduled: Loadable<ScheduledOverview> = .idle
    public private(set) var published: Loadable<PublishedFiles> = .idle

    /// The workspace folder on screen, as a relative path ("" is the top).
    public private(set) var workspacePath = ""
    public private(set) var workspaceEntries: [WorkspaceEntry] = []
    public private(set) var workspaceNextOffset: Int?
    public private(set) var workspaceState: Loadable<Bool> = .idle
    @ObservationIgnored private var workspaceGeneration = 0

    public init(channelId: String, api: HarnessAPI, baseURL: URL) { self.channelId = channelId; self.api = api; self.baseURL = baseURL }

    @ObservationIgnored private var invalidated = false
    public func invalidate() {
        invalidated = true; workspaceGeneration += 1
        memory = .idle; capabilities = .idle; scheduled = .idle; published = .idle
        workspaceEntries = []; workspacePath = ""; workspaceNextOffset = nil; workspaceState = .idle
    }

    /// Runs a read; inaccessible/offline content is never retained.
    private func outcome<T: Sendable>(_ work: () async throws -> T) async -> Loadable<T> {
        guard !invalidated else { return .idle }
        do { let value = try await work(); return invalidated ? .idle : .loaded(value) }
        catch let error as HarnessError { return invalidated ? .idle : .failed(error) }
        catch { return invalidated ? .idle : .failed(.transport(error.localizedDescription)) }
    }

    private func loadMemory() async {
        if memory.value == nil { memory = .loading }
        memory = await outcome { try await api.memory(channelId: channelId).files }
    }

    private func loadCapabilities() async {
        if capabilities.value == nil { capabilities = .loading }
        capabilities = await outcome { try await api.capabilitiesOverview(channelId: channelId) }
    }

    private func loadPublished() async {
        if published.value == nil { published = .loading }
        published = await outcome { try await api.publishedFiles(channelId: channelId) }
    }

    public func loadContext() async {
        async let files: Void = loadMemory()
        async let caps: Void = loadCapabilities()
        _ = await (files, caps)
    }

    public func loadScheduled() async {
        if scheduled.value == nil { scheduled = .loading }
        scheduled = await outcome { try await api.scheduled(channelId: channelId) }
    }

    public func loadWorkspace() async {
        async let files: Void = loadPublished()
        async let listing: Void = openWorkspace(path: workspacePath)
        _ = await (files, listing)
    }

    /// Show a folder. Only names the server listed can be combined into a path, so there is nothing to traverse with.
    public func openWorkspace(path: String) async {
        guard !invalidated else { return }
        workspaceGeneration += 1
        let run = workspaceGeneration
        workspaceState = .loading
        do {
            let listing = try await api.workspace(channelId: channelId, path: path, offset: 0)
            guard run == workspaceGeneration else { return }
            workspacePath = path; workspaceEntries = listing.entries; workspaceNextOffset = listing.nextOffset
            workspaceState = .loaded(true)
        } catch {
            guard run == workspaceGeneration else { return }
            workspaceState = .failed((error as? HarnessError) ?? .transport(error.localizedDescription))
        }
    }

    public func openFolder(_ entry: WorkspaceEntry) async {
        guard entry.isDirectory, !entry.name.contains("/"), entry.name != "..", entry.name != "." else { return }
        await openWorkspace(path: workspacePath.isEmpty ? entry.name : workspacePath + "/" + entry.name)
    }

    public func workspaceUp() async {
        guard !workspacePath.isEmpty else { return }
        await openWorkspace(path: workspacePath.split(separator: "/").dropLast().joined(separator: "/"))
    }

    public func loadMoreWorkspace() async {
        guard let offset = workspaceNextOffset, !workspaceState.isLoading else { return }
        let run = workspaceGeneration
        guard let listing = try? await api.workspace(channelId: channelId, path: workspacePath, offset: offset), run == workspaceGeneration else { return }
        let known = Set(workspaceEntries.map(\.name))
        workspaceEntries += listing.entries.filter { !known.contains($0.name) }
        workspaceNextOffset = listing.nextOffset
    }

    /// The address of a published file, only if it stays on the harness the app is connected to.
    public func link(for file: PublishedFile) -> URL? {
        guard !invalidated, !file.url.isEmpty, let url = URL(string: file.url, relativeTo: baseURL)?.absoluteURL,
              let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              url.host == baseURL.host, url.port == baseURL.port else { return nil }
        return url
    }
}

public enum ByteText {
    public static func size(_ bytes: Int) -> String {
        if bytes < 1024 { return "\(bytes) B" }
        let units = ["KB", "MB", "GB", "TB"]
        var value = Double(bytes) / 1024, index = 0
        while value >= 1024, index < units.count - 1 { value /= 1024; index += 1 }
        return (value >= 10 ? String(format: "%.0f", value) : String(format: "%.1f", value)) + " " + units[index]
    }
}
