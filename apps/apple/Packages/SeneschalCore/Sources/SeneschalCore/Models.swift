import Foundation

// Wire types for the harness API (`src/console2/api-types.ts`). Only the fields the app reads are declared, and every
// enum decodes an unknown value to `.unknown` so a newer server never breaks an older app.

public enum ActivityState: String, Codable, Sendable, Hashable {
    case running, blocked, waiting, idle, unknown
    public init(from decoder: Decoder) throws {
        self = ActivityState(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
    }
}

public enum NodeKind: String, Codable, Sendable, Hashable {
    case main, thread, run, scheduled, dream, unknown
    public init(from decoder: Decoder) throws {
        self = NodeKind(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
    }
}

public struct ThreadTitle: Codable, Sendable, Hashable {
    public var text: String
    public var source: String
    public var revision: Int
    public init(text: String, source: String, revision: Int) { self.text = text; self.source = source; self.revision = revision }
}

public struct TreeNode: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var kind: NodeKind
    public var label: String
    public var title: ThreadTitle?
    public var canRename: Bool?
    public var state: ActivityState
    public var lastActivity: String?
    public var children: [TreeNode]?

    public init(id: String, kind: NodeKind, label: String, state: ActivityState, lastActivity: String? = nil, children: [TreeNode]? = nil, title: ThreadTitle? = nil, canRename: Bool? = nil) {
        self.title = title; self.canRename = canRename
        self.id = id; self.kind = kind; self.label = label; self.state = state; self.lastActivity = lastActivity; self.children = children
    }
}

/// A project: one harness channel and its isolated assistant environment.
public struct TreeChannel: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var name: String?
    public var isDm: Bool
    public var linkable: Bool
    public var state: ActivityState
    public var activeTasks: Int
    public var lastActivity: String?
    /// Whether the channel's durable store is open in the harness. Only then can conversations be read.
    public var live: Bool
    public var factory: String?
    public var nodes: [TreeNode]
    public var hiddenNodes: Int?
    /// The conversation a message typed in the channel joins now, when the harness names one. It is the project's front door.
    public var front: String?
    /// Revisions the harness bumps when the channel's state or its job runs change.
    public var stateRev: Int?
    public var jobVersion: Int?

    public init(id: String, name: String? = nil, isDm: Bool = false, linkable: Bool = true, state: ActivityState = .idle, activeTasks: Int = 0,
                lastActivity: String? = nil, live: Bool = true, factory: String? = nil, nodes: [TreeNode] = [], hiddenNodes: Int? = nil, front: String? = nil) {
        self.front = front
        self.id = id; self.name = name; self.isDm = isDm; self.linkable = linkable; self.state = state; self.activeTasks = activeTasks
        self.lastActivity = lastActivity; self.live = live; self.factory = factory; self.nodes = nodes; self.hiddenNodes = hiddenNodes
    }

    public var displayName: String { name ?? (isDm ? "Direct message" : id) }
    /// The key of the main conversation: the harness's front door when it names one, else the channel's trunk.
    public var mainKey: String { front ?? "main" }
    /// Agent-created work threads, newest activity first.
    public var threads: [TreeNode] {
        nodes.filter { $0.kind == .thread && $0.id != front }.sorted { ($0.lastActivity ?? "") > ($1.lastActivity ?? "") }
    }
    /// Threads waiting on a person, as the server reports it.
    public var attentionCount: Int { nodes.filter { $0.state == .blocked }.count }
}

public struct TreeResponse: Codable, Sendable {
    public var generatedAt: String
    public var harnessName: String
    public var channels: [TreeChannel]

    public init(generatedAt: String, harnessName: String, channels: [TreeChannel]) {
        self.generatedAt = generatedAt; self.harnessName = harnessName; self.channels = channels
    }
}

public enum ToolCallStatus: String, Codable, Sendable, Hashable {
    case ok, error, pending, unknown
    public init(from decoder: Decoder) throws {
        self = ToolCallStatus(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
    }
}

public struct ToolCallCard: Codable, Sendable, Hashable, Identifiable {
    public var callId: String
    public var name: String
    public var status: ToolCallStatus
    /// For a step that started a thread: that thread's key.
    public var thread: String?
    /// The thread's public summary, when the harness gives it.
    public var title: String?
    public var id: String { callId }

    public init(callId: String, name: String, status: ToolCallStatus, thread: String? = nil, title: String? = nil) {
        self.callId = callId; self.name = name; self.status = status; self.thread = thread; self.title = title
    }
}

public enum EntryRole: String, Codable, Sendable, Hashable {
    case user, assistant, tool, system, unknown
    public init(from decoder: Decoder) throws {
        self = EntryRole(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
    }
}

public struct TranscriptEntry: Codable, Sendable, Hashable, Identifiable {
    /// Unique within a conversation: the durable entry id, with a `.n` suffix for later messages of the same entry.
    public var key: String
    /// Durable entry id: stable and increasing within a conversation.
    public var id_: Int
    public var role: EntryRole
    public var at: String?
    public var text: String?
    public var redacted: Bool?
    public var inherited: Bool?
    public var model: String?
    public var toolCalls: [ToolCallCard]?
    /// Proposed contract: the idempotency key of the request that produced a user entry. Absent on today's server.
    public var requestId: String?

    public var id: String { key }
    public var entryId: Int { id_ }

    enum CodingKeys: String, CodingKey {
        case key, id_ = "id", role, at, text, redacted, inherited, model, toolCalls, requestId
    }

    public init(key: String, id: Int, role: EntryRole, at: String? = nil, text: String? = nil, redacted: Bool? = nil, inherited: Bool? = nil,
                model: String? = nil, toolCalls: [ToolCallCard]? = nil, requestId: String? = nil) {
        self.key = key; self.id_ = id; self.role = role; self.at = at; self.text = text; self.redacted = redacted; self.inherited = inherited
        self.model = model; self.toolCalls = toolCalls; self.requestId = requestId
    }
}

public struct TranscriptResponse: Codable, Sendable {
    public var title: ThreadTitle?
    public var canRename: Bool?
    public var channelId: String
    public var threadKey: String
    public var kind: NodeKind
    public var available: Bool
    public var reason: String?
    public var redacted: Bool
    public var running: Bool
    public var entries: [TranscriptEntry]
    /// Pass back as `before` for the page of older entries.
    public var nextBefore: Int?

    public init(channelId: String, threadKey: String, kind: NodeKind = .main, available: Bool = true, reason: String? = nil, redacted: Bool = false,
                running: Bool = false, entries: [TranscriptEntry] = [], nextBefore: Int? = nil, title: ThreadTitle? = nil, canRename: Bool? = nil) {
        self.title = title; self.canRename = canRename
        self.channelId = channelId; self.threadKey = threadKey; self.kind = kind; self.available = available; self.reason = reason
        self.redacted = redacted; self.running = running; self.entries = entries; self.nextBefore = nextBefore
    }
}

/// What happens inside a turn while it runs. Names only: never tool arguments or results.
public struct ThreadLiveEvent: Codable, Sendable, Hashable {
    public enum Kind: String, Codable, Sendable {
        case messageStart = "message_start", textDelta = "text_delta", messageEnd = "message_end"
        case toolStart = "tool_start", toolEnd = "tool_end", compaction, retry, unknown
        public init(from decoder: Decoder) throws {
            self = Kind(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
        }
    }
    public var kind: Kind
    public var delta: String?
    public var callId: String?
    public var name: String?
    public var isError: Bool?
    public var attempt: Int?

    public init(kind: Kind, delta: String? = nil, callId: String? = nil, name: String? = nil, isError: Bool? = nil, attempt: Int? = nil) {
        self.kind = kind; self.delta = delta; self.callId = callId; self.name = name; self.isError = isError; self.attempt = attempt
    }
}

public struct ConsoleEvent: Codable, Sendable, Hashable {
    public enum Kind: String, Codable, Sendable {
        case hello, tree, thread, resync, unknown
        public init(from decoder: Decoder) throws {
            self = Kind(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
        }
    }
    public var type: Kind
    public var at: String?
    public var channelId: String?
    public var threadKey: String?
    public var event: ThreadLiveEvent?

    public init(type: Kind, at: String? = nil, channelId: String? = nil, threadKey: String? = nil, event: ThreadLiveEvent? = nil) {
        self.type = type; self.at = at; self.channelId = channelId; self.threadKey = threadKey; self.event = event
    }
}

/// What this harness lets the app do. Discovered, never assumed: a feature the server does not offer is shown as
/// unavailable with the reason, not as a button that fails.
public struct Capabilities: Codable, Sendable, Hashable {
    public struct Features: Codable, Sendable, Hashable {
        /// The harness admits messages from the app (`POST .../threads/:key/messages`).
        public var sendMessage: Bool
        public init(sendMessage: Bool = false) { self.sendMessage = sendMessage }
        public init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            sendMessage = try container.decodeIfPresent(Bool.self, forKey: .sendMessage) ?? false
        }
    }
    public var apiVersion: Int
    public var features: Features
    /// Why sending is off for this person, in the harness's words.
    public var reason: String?

    public init(apiVersion: Int, features: Features, reason: String? = nil) { self.apiVersion = apiVersion; self.features = features; self.reason = reason }

    /// A harness without the capabilities route: everything the read-only console API offers, and nothing that writes.
    public static let readOnly = Capabilities(apiVersion: 1, features: Features())
}

public struct SendReceipt: Codable, Sendable, Hashable {
    public enum Status: String, Codable, Sendable {
        /// Admitted now.
        case accepted
        /// This idempotency key was already admitted; nothing new was started.
        case duplicate
        case unknown
        public init(from decoder: Decoder) throws {
            self = Status(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
        }
    }
    public enum Disposition: String, Codable, Sendable {
        /// The conversation was idle: a turn started.
        case started
        /// The conversation was busy: the message waits behind the current turn.
        case queued
        case unknown
        public init(from decoder: Decoder) throws {
            self = Disposition(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
        }
    }
    public var requestId: String
    public var status: Status
    public var disposition: Disposition?

    public init(requestId: String, status: Status, disposition: Disposition? = nil) {
        self.requestId = requestId; self.status = status; self.disposition = disposition
    }
}
