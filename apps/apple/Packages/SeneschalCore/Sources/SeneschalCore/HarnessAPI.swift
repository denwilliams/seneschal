import Foundation

public enum HarnessError: Error, Equatable, Sendable {
    /// The server wants credentials the app did not present, or they expired.
    case unauthorized
    /// The server knows who is asking and refuses.
    case forbidden(String)
    case notFound(String)
    /// The harness does not offer this operation.
    case unsupported
    /// The request was understood and refused because the state it was made against is no longer current.
    case conflict(String)
    case server(status: Int, message: String)
    /// The request may or may not have reached the server.
    case transport(String)
    case decoding(String)

    public var userMessage: String {
        switch self {
        case .unauthorized: return "This harness needs you to sign in."
        case .forbidden(let message): return message.isEmpty ? "The harness refused this request." : message
        case .notFound(let message): return message.isEmpty ? "The harness does not know that." : message
        case .unsupported: return "This harness does not support that yet."
        case .conflict(let message): return message.isEmpty ? "That is no longer current. Refresh and try again." : message
        case .server(let status, let message): return message.isEmpty ? "The harness answered with an error (\(status))." : message
        case .transport(let message): return "Could not reach the harness. \(message)"
        case .decoding: return "The harness sent something this version of the app does not understand."
        }
    }

    /// The harness answered, and the answer is that this session may not see or do this. Losing a connection, a slow
    /// answer or a server error is not that: it says nothing about access.
    public var isRefusal: Bool {
        switch self {
        case .unauthorized, .forbidden, .notFound: return true
        default: return false
        }
    }

    /// Whether the request might have been admitted even though no answer came back.
    public var isUncertain: Bool {
        if case .transport = self { return true }
        if case .server(let status, _) = self { return status >= 500 }
        return false
    }
}

/// Where the harness is and how to authenticate. The token is a Cloudflare Access session; a harness on loopback or a
/// private network has none.
public struct HarnessEndpoint: Sendable, Equatable {
    public var baseURL: URL
    public var token: String?

    public init(baseURL: URL, token: String? = nil) { self.baseURL = baseURL; self.token = token }

    /// Accepts what a person types: `host:port`, a full URL, with or without a trailing slash or `/console2`.
    public static func parse(_ input: String) -> URL? {
        var text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        if !text.contains("://") { text = "http://" + text }
        guard var components = URLComponents(string: text), let scheme = components.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = components.host, !host.isEmpty else { return nil }
        components.query = nil; components.fragment = nil; components.user = nil; components.password = nil
        var path = components.path
        while path.hasSuffix("/") { path.removeLast() }
        if path.hasSuffix("/console2") { path.removeLast("/console2".count) }
        components.path = path
        return components.url
    }

    var apiRoot: URL { baseURL.appendingPathComponent("console2").appendingPathComponent("api").appendingPathComponent("v1") }
}

public protocol HarnessAPI: Sendable {
    func renameThread(channelId: String, threadKey: String, title: String, revision: Int) async throws -> ThreadTitle
    func tree() async throws -> TreeResponse
    func transcript(channelId: String, threadKey: String, before: Int?, limit: Int?) async throws -> TranscriptResponse
    func capabilities() async throws -> Capabilities
    /// Submit a message. `idempotencyKey` identifies the request: sending it again never starts a second turn.
    func send(channelId: String, threadKey: String, text: String, idempotencyKey: String) async throws -> SendReceipt
    /// Live events for one conversation. The stream ends when the server closes it; the caller reconnects.
    func events(channelId: String, threadKey: String) -> AsyncThrowingStream<ConsoleEvent, Error>

    // Read-only project surfaces.
    func memory(channelId: String) async throws -> MemoryResponse
    func capabilitiesOverview(channelId: String) async throws -> CapabilitiesOverview
    func scheduled(channelId: String) async throws -> ScheduledOverview
    func workspace(channelId: String, path: String, offset: Int) async throws -> WorkspaceListing
    func publishedFiles(channelId: String) async throws -> PublishedFiles
    func workOverview(channelId: String) async throws -> WorkOverview
    func workflows(channelId: String) async throws -> WorkflowsOverview
    func workflowRun(channelId: String, runId: String) async throws -> WorkflowRunPage
    /// Do one thing to a run through the console's action route. Never retried by the client: a second call is a second request.
    func workflowAction(channelId: String, runId: String, action: RunAction, body: [String: String]) async throws -> ActionReceipt
    func dismissTask(channelId: String, taskId: String, alike: [String]) async throws -> ActionReceipt
}

public extension HarnessAPI {
    func renameThread(channelId: String, threadKey: String, title: String, revision: Int) async throws -> ThreadTitle { throw HarnessError.unsupported }
    func dismissTask(channelId: String, taskId: String, alike: [String]) async throws -> ActionReceipt { throw HarnessError.unsupported }
    func memory(channelId: String) async throws -> MemoryResponse { throw HarnessError.unsupported }
    func capabilitiesOverview(channelId: String) async throws -> CapabilitiesOverview { throw HarnessError.unsupported }
    func scheduled(channelId: String) async throws -> ScheduledOverview { throw HarnessError.unsupported }
    func workspace(channelId: String, path: String, offset: Int) async throws -> WorkspaceListing { throw HarnessError.unsupported }
    func publishedFiles(channelId: String) async throws -> PublishedFiles { throw HarnessError.unsupported }
    func workOverview(channelId: String) async throws -> WorkOverview { throw HarnessError.unsupported }
    func workflows(channelId: String) async throws -> WorkflowsOverview { throw HarnessError.unsupported }
    func workflowRun(channelId: String, runId: String) async throws -> WorkflowRunPage { throw HarnessError.unsupported }
    func workflowAction(channelId: String, runId: String, action: RunAction, body: [String: String]) async throws -> ActionReceipt { throw HarnessError.unsupported }
}

/// The run-scoped merge verification the harness hands this app instance when it asks to be verified as an approver:
/// the same short-lived value a browser holds as a cookie. Kept in memory only, so it ends with the app.
final class MergeVerificationSession: @unchecked Sendable {
    static let cookieName = "harness-merge-verification"
    private let lock = NSLock()
    private var value: String?

    var cookie: String? {
        lock.lock(); defer { lock.unlock() }
        return value.map { "\(Self.cookieName)=\($0)" }
    }

    /// Takes the value from a `Set-Cookie` header, and nothing else from it.
    func adopt(setCookie header: String?) {
        guard let header else { return }
        for part in header.components(separatedBy: CharacterSet(charactersIn: ";,")) {
            let pair = part.trimmingCharacters(in: .whitespaces)
            guard pair.hasPrefix(Self.cookieName + "=") else { continue }
            let candidate = String(pair.dropFirst(Self.cookieName.count + 1))
            guard candidate.count == 43, candidate.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_" || $0 == "-") }) else { continue }
            lock.lock(); value = candidate; lock.unlock()
            return
        }
    }
}

/// The network seam, so tests run against canned responses and no socket.
public protocol HTTPTransport: Sendable {
    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse)
    /// Lines of a streaming response, empty lines included. Throws `HarnessError` for a non-2xx status.
    func lines(for request: URLRequest) -> AsyncThrowingStream<String, Error>
}

public struct URLSessionTransport: HTTPTransport {
    private let session: URLSession

    public init(session: URLSession? = nil) {
        if let session { self.session = session; return }
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 30
        config.httpCookieStorage = nil
        config.urlCache = nil
        config.waitsForConnectivity = false
        self.session = URLSession(configuration: config)
    }

    public func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else { throw HarnessError.transport("Not an HTTP response.") }
            return (data, http)
        } catch let error as HarnessError { throw error
        } catch is CancellationError { throw CancellationError()
        } catch { throw HarnessError.transport(error.localizedDescription) }
    }

    public func lines(for request: URLRequest) -> AsyncThrowingStream<String, Error> {
        var request = request
        // An event stream is quiet between keep-alives (15 s); a dead connection is noticed well before the server's lifetime cap.
        request.timeoutInterval = 60
        let session = self.session
        let streamRequest = request
        return AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    let (bytes, response) = try await session.bytes(for: streamRequest)
                    guard let http = response as? HTTPURLResponse else { throw HarnessError.transport("Not an HTTP response.") }
                    guard (200..<300).contains(http.statusCode) else { throw HTTPHarnessAPI.error(status: http.statusCode, body: Data()) }
                    var splitter = LineSplitter()
                    for try await byte in bytes {
                        if let line = splitter.feed(byte) { continuation.yield(line) }
                    }
                    continuation.finish()
                } catch let error as HarnessError { continuation.finish(throwing: error)
                } catch is CancellationError { continuation.finish()
                } catch { continuation.finish(throwing: HarnessError.transport(error.localizedDescription)) }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }
}

public struct HTTPHarnessAPI: HarnessAPI {
    public let endpoint: HarnessEndpoint
    private let transport: HTTPTransport
    private let mergeVerification = MergeVerificationSession()

    public init(endpoint: HarnessEndpoint, transport: HTTPTransport = URLSessionTransport()) {
        self.endpoint = endpoint; self.transport = transport
    }

    static func error(status: Int, body: Data) -> HarnessError {
        struct Body: Decodable { var error: String? }
        let message = (try? JSONDecoder().decode(Body.self, from: body))?.error ?? ""
        switch status {
        case 401: return .unauthorized
        case 403: return .forbidden(message)
        case 404: return .notFound(message)
        case 405, 501: return .unsupported
        case 409: return .conflict(message)
        default: return .server(status: status, message: message)
        }
    }

    private func url(_ segments: [String], query: [URLQueryItem] = []) -> URL {
        var url = endpoint.apiRoot
        for segment in segments { url.appendPathComponent(segment) }
        guard !query.isEmpty, var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return url }
        components.queryItems = query
        return components.url ?? url
    }

    private func request(_ url: URL, method: String = "GET") -> URLRequest {
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "accept")
        // The Access session. Cloudflare's edge reads `cf-access-token`; a harness reached directly reads the assertion.
        if let token = endpoint.token, !token.isEmpty {
            request.setValue(token, forHTTPHeaderField: "cf-access-token")
            request.setValue(token, forHTTPHeaderField: "cf-access-jwt-assertion")
        }
        if let cookie = mergeVerification.cookie { request.setValue(cookie, forHTTPHeaderField: "cookie") }
        return request
    }

    /// Access answers a request without a session by redirecting to its sign-in page, which arrives as a page from
    /// another host. That is "sign in", not a harness answer.
    static func leftHarness(_ response: HTTPURLResponse, asked url: URL) -> Bool {
        if (300..<400).contains(response.statusCode) { return true }
        guard let landed = response.url?.host?.lowercased(), let asked = url.host?.lowercased() else { return false }
        return landed != asked
    }

    private func get<T: Decodable>(_ type: T.Type, _ url: URL) async throws -> T {
        let (data, response) = try await transport.data(for: request(url))
        if Self.leftHarness(response, asked: url) { throw HarnessError.unauthorized }
        guard (200..<300).contains(response.statusCode) else { throw Self.error(status: response.statusCode, body: data) }
        do { return try JSONDecoder().decode(type, from: data) } catch { throw HarnessError.decoding(String(describing: error)) }
    }

    public func renameThread(channelId: String, threadKey: String, title: String, revision: Int) async throws -> ThreadTitle {
        struct Body: Encodable { var title: String; var revision: Int }
        struct Result: Decodable { var title: ThreadTitle }
        var request = request(url(["channels", channelId, "threads", threadKey, "title"]), method: "POST")
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.setValue("1", forHTTPHeaderField: "x-console-action")
        request.httpBody = try JSONEncoder().encode(Body(title: title, revision: revision))
        let (data, response) = try await transport.data(for: request)
        if let asked = request.url, Self.leftHarness(response, asked: asked) { throw HarnessError.unauthorized }
        guard (200..<300).contains(response.statusCode) else { throw Self.error(status: response.statusCode, body: data) }
        do { return try JSONDecoder().decode(Result.self, from: data).title } catch { throw HarnessError.decoding(String(describing: error)) }
    }

    public func tree() async throws -> TreeResponse { try await get(TreeResponse.self, url(["tree"])) }

    public func transcript(channelId: String, threadKey: String, before: Int?, limit: Int?) async throws -> TranscriptResponse {
        var query: [URLQueryItem] = []
        if let before { query.append(URLQueryItem(name: "before", value: String(before))) }
        if let limit { query.append(URLQueryItem(name: "limit", value: String(limit))) }
        return try await get(TranscriptResponse.self, url(["channels", channelId, "threads", threadKey], query: query))
    }

    public func memory(channelId: String) async throws -> MemoryResponse { try await get(MemoryResponse.self, url(["channels", channelId, "memory"])) }
    public func capabilitiesOverview(channelId: String) async throws -> CapabilitiesOverview { try await get(CapabilitiesOverview.self, url(["channels", channelId, "extend"])) }
    public func scheduled(channelId: String) async throws -> ScheduledOverview { try await get(ScheduledOverview.self, url(["channels", channelId, "tasks"])) }
    public func publishedFiles(channelId: String) async throws -> PublishedFiles { try await get(PublishedFiles.self, url(["channels", channelId, "artifacts"])) }
    public func workOverview(channelId: String) async throws -> WorkOverview { try await get(WorkOverview.self, url(["channels", channelId, "tasks"])) }
    public func workflows(channelId: String) async throws -> WorkflowsOverview { try await get(WorkflowsOverview.self, url(["channels", channelId, "workflows"])) }
    public func workflowRun(channelId: String, runId: String) async throws -> WorkflowRunPage { try await get(WorkflowRunPage.self, url(["channels", channelId, "workflows", runId])) }
    public func workspace(channelId: String, path: String, offset: Int) async throws -> WorkspaceListing {
        var query: [URLQueryItem] = []
        if !path.isEmpty { query.append(URLQueryItem(name: "path", value: path)) }
        if offset > 0 { query.append(URLQueryItem(name: "offset", value: String(offset))) }
        return try await get(WorkspaceListing.self, url(["channels", channelId, "workspace"], query: query))
    }

    public func capabilities() async throws -> Capabilities {
        do { return try await get(Capabilities.self, url(["capabilities"])) }
        // A harness from before the route existed: read-only, by definition.
        catch HarnessError.notFound, HarnessError.unsupported { return .readOnly }
    }

    public func send(channelId: String, threadKey: String, text: String, idempotencyKey: String) async throws -> SendReceipt {
        var request = request(url(["channels", channelId, "threads", threadKey, "messages"]), method: "POST")
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.setValue(idempotencyKey, forHTTPHeaderField: "idempotency-key")
        request.httpBody = try JSONEncoder().encode(["text": text])
        let (data, response) = try await transport.data(for: request)
        if let asked = request.url, Self.leftHarness(response, asked: asked) { throw HarnessError.unauthorized }
        guard (200..<300).contains(response.statusCode) else {
            // Today's harness answers 404 to a POST it has no route for.
            if response.statusCode == 404, (try? JSONDecoder().decode([String: String].self, from: data)) == nil { throw HarnessError.unsupported }
            throw Self.error(status: response.statusCode, body: data)
        }
        do { return try JSONDecoder().decode(SendReceipt.self, from: data) } catch { throw HarnessError.decoding(String(describing: error)) }
    }

    public func workflowAction(channelId: String, runId: String, action: RunAction, body: [String: String]) async throws -> ActionReceipt {
        var request = request(url(["channels", channelId, "workflows", runId, "actions", action.rawValue]), method: "POST")
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        // The header the harness requires of its own console, which a form on another site cannot send.
        request.setValue("1", forHTTPHeaderField: "x-console-action")
        request.httpBody = try JSONEncoder().encode(body)
        let (data, response) = try await transport.data(for: request)
        if let asked = request.url, Self.leftHarness(response, asked: asked) { throw HarnessError.unauthorized }
        guard (200..<300).contains(response.statusCode) else { throw Self.error(status: response.statusCode, body: data) }
        if action == .verifyApprover { mergeVerification.adopt(setCookie: response.value(forHTTPHeaderField: "set-cookie")) }
        do { return try JSONDecoder().decode(ActionReceipt.self, from: data) } catch { throw HarnessError.decoding(String(describing: error)) }
    }

    /// Mark a blocked task record abandoned. `alike` names the earlier blocked records of the same work that go with it.
    public func dismissTask(channelId: String, taskId: String, alike: [String]) async throws -> ActionReceipt {
        var request = request(url(["channels", channelId, "tasks", taskId, "actions", "dismiss"]), method: "POST")
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.setValue("1", forHTTPHeaderField: "x-console-action")
        request.httpBody = try JSONEncoder().encode(alike.isEmpty ? [:] : ["alike": alike])
        let (data, response) = try await transport.data(for: request)
        if let asked = request.url, Self.leftHarness(response, asked: asked) { throw HarnessError.unauthorized }
        guard (200..<300).contains(response.statusCode) else { throw Self.error(status: response.statusCode, body: data) }
        do { return try JSONDecoder().decode(ActionReceipt.self, from: data) } catch { throw HarnessError.decoding(String(describing: error)) }
    }

    public func events(channelId: String, threadKey: String) -> AsyncThrowingStream<ConsoleEvent, Error> {
        var request = request(url(["events"], query: [URLQueryItem(name: "channel", value: channelId), URLQueryItem(name: "thread", value: threadKey)]))
        request.setValue("text/event-stream", forHTTPHeaderField: "accept")
        let lines = transport.lines(for: request)
        return AsyncThrowingStream { continuation in
            let task = Task {
                var parser = SSEParser()
                let decoder = JSONDecoder()
                do {
                    for try await line in lines {
                        guard let payload = parser.feed(line: line) else { continue }
                        // One malformed event is skipped; the stream is not torn down for it.
                        if let event = try? decoder.decode(ConsoleEvent.self, from: Data(payload.utf8)) { continuation.yield(event) }
                    }
                    continuation.finish()
                } catch { continuation.finish(throwing: error) }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }
}
