import Foundation

/// Small, non-secret app state that survives a relaunch: where the harness is, what was open, unsent drafts.
public protocol SettingsStore: AnyObject {
    func string(_ key: String) -> String?
    func set(_ value: String?, for key: String)
    func clearSensitiveState()
}

public extension SettingsStore { func clearSensitiveState() {} }

public final class UserDefaultsSettings: SettingsStore {
    private let defaults: UserDefaults
    public init(defaults: UserDefaults = .standard) { self.defaults = defaults }
    public func clearSensitiveState() {
        for key in defaults.dictionaryRepresentation().keys where key.hasPrefix("draft.") || key.hasPrefix("openThread.") || key == "selectedProject" { defaults.removeObject(forKey: key) }
    }
    public func string(_ key: String) -> String? { defaults.string(forKey: key) }
    public func set(_ value: String?, for key: String) {
        if let value { defaults.set(value, forKey: key) } else { defaults.removeObject(forKey: key) }
    }
}

public final class InMemorySettings: SettingsStore {
    public private(set) var values: [String: String]
    public init(_ values: [String: String] = [:]) { self.values = values }
    public func clearSensitiveState() {
        for key in values.keys where key.hasPrefix("draft.") || key.hasPrefix("openThread.") || key == "selectedProject" { values[key] = nil }
    }
    public func string(_ key: String) -> String? { values[key] }
    public func set(_ value: String?, for key: String) { values[key] = value }
}

enum SettingsKey {
    static let serverURL = "serverURL"
    static let selectedProject = "selectedProject"
    static func openThread(_ channelId: String) -> String { "openThread.\(channelId)" }
    /// A draft is keyed by the server and the exact conversation, so it can only ever be restored into the composer it was typed in.
    static func draft(server: String, channelId: String, threadKey: String) -> String { "draft.\(server).\(channelId).\(threadKey)" }
}
