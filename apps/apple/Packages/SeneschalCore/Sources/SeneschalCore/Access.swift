import Foundation
#if canImport(Security)
import Security
#endif

/// Where the app keeps a harness's Cloudflare Access session. One per harness host; never in settings or logs.
public protocol CredentialStore: AnyObject, Sendable {
    func token(for host: String) -> String?
    func set(_ token: String?, for host: String)
}

public final class InMemoryCredentials: CredentialStore, @unchecked Sendable {
    private let lock = NSLock()
    private var values: [String: String]
    public init(_ values: [String: String] = [:]) { self.values = values }
    public func token(for host: String) -> String? { lock.withLock { values[host] } }
    public func set(_ token: String?, for host: String) { lock.withLock { values[host] = token } }
}

#if canImport(Security)
/// The device Keychain. The session never syncs to iCloud and is readable only on this device after first unlock.
public final class KeychainCredentials: CredentialStore, @unchecked Sendable {
    private let service: String
    public init(service: String = "dev.seneschal.companion.access") { self.service = service }

    private func query(_ host: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: host]
    }

    public func token(for host: String) -> String? {
        var query = query(host)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    public func set(_ token: String?, for host: String) {
        SecItemDelete(query(host) as CFDictionary)
        guard let token, let data = token.data(using: .utf8) else { return }
        var attributes = query(host)
        attributes[kSecValueData as String] = data
        attributes[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        attributes[kSecAttrSynchronizable as String] = false
        SecItemAdd(attributes as CFDictionary, nil)
    }
}
#endif

/// One sign-in through Cloudflare Access. The app opens `url` in the system sign-in sheet; Access signs the person in,
/// the harness asks them to confirm, and the sheet returns to `callbackScheme` with the session. `state` ties the answer
/// to this attempt, so a callback the app did not ask for is ignored.
public struct AccessSignIn: Sendable, Equatable {
    public static let callbackScheme = "seneschal-companion"
    static let callbackHost = "access-session"

    public let baseURL: URL
    public let state: String

    public init(baseURL: URL, state: String = UUID().uuidString.lowercased()) { self.baseURL = baseURL; self.state = state }

    public var url: URL {
        let page = baseURL.appendingPathComponent("console2").appendingPathComponent("api").appendingPathComponent("v1")
            .appendingPathComponent("companion").appendingPathComponent("session")
        var components = URLComponents(url: page, resolvingAgainstBaseURL: false)!
        components.queryItems = [URLQueryItem(name: "state", value: state)]
        return components.url!
    }

    public enum Failure: Error, Equatable { case notOurs, noSession, expired }

    /// The session in a callback, if the callback answers this attempt and the session is still good.
    public func token(from callback: URL, now: Date = Date()) throws -> String {
        guard callback.scheme?.lowercased() == Self.callbackScheme, callback.host == Self.callbackHost,
              let items = URLComponents(url: callback, resolvingAgainstBaseURL: false)?.queryItems,
              items.first(where: { $0.name == "state" })?.value == state else { throw Failure.notOurs }
        guard let token = items.first(where: { $0.name == "token" })?.value, AccessSession.looksLikeToken(token) else { throw Failure.noSession }
        if let expiry = AccessSession.expiry(of: token), expiry <= now { throw Failure.expired }
        return token
    }
}

public enum AccessSession {
    static func looksLikeToken(_ token: String) -> Bool {
        let parts = token.split(separator: ".", omittingEmptySubsequences: false)
        return parts.count == 3 && token.count <= 16_384 && parts.allSatisfy { !$0.isEmpty && $0.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") } }
    }

    private static func claims(of token: String) -> [String: Any]? {
        let parts = token.split(separator: ".")
        guard parts.count == 3 else { return nil }
        var payload = String(parts[1]).replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while payload.count % 4 != 0 { payload.append("=") }
        guard let data = Data(base64Encoded: payload) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }

    /// When the session ends, read from the token for display and to avoid a doomed request. The harness and Access
    /// verify the token; the app never trusts these claims for anything else.
    public static func expiry(of token: String) -> Date? {
        (claims(of: token)?["exp"] as? Double).map { Date(timeIntervalSince1970: $0) }
    }

    public static func email(of token: String) -> String? { claims(of: token)?["email"] as? String }
}
