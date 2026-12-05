import XCTest
@testable import SeneschalCore

private func jwt(email: String = "owner@example.test", exp: Date = Date().addingTimeInterval(3600)) -> String {
    func part(_ value: [String: Any]) -> String {
        try! JSONSerialization.data(withJSONObject: value).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
    return "\(part(["alg": "RS256"])).\(part(["email": email, "exp": exp.timeIntervalSince1970])).c2lnbmF0dXJl"
}

final class AccessSignInTests: XCTestCase {
    private let attempt = AccessSignIn(baseURL: URL(string: "https://harness.example.test/prefix")!, state: "abcdefghijklmnop-1234")

    func testTheSignInPageIsOnTheHarnessAndCarriesOnlyTheState() {
        XCTAssertEqual(attempt.url.absoluteString, "https://harness.example.test/prefix/console2/api/v1/companion/session?state=abcdefghijklmnop-1234")
        XCTAssertNotEqual(AccessSignIn(baseURL: attempt.baseURL).state, AccessSignIn(baseURL: attempt.baseURL).state, "every attempt has its own state")
    }

    func testOnlyACallbackThatAnswersThisAttemptYieldsASession() throws {
        let token = jwt()
        func callback(_ text: String) -> URL { URL(string: text)! }
        XCTAssertEqual(try attempt.token(from: callback("seneschal-companion://access-session?state=abcdefghijklmnop-1234&token=\(token)")), token)
        for other in [
            "seneschal-companion://access-session?state=someone-elses-state-00&token=\(token)",
            "seneschal-companion://access-session?token=\(token)",
            "seneschal-companion://elsewhere?state=abcdefghijklmnop-1234&token=\(token)",
            "https://harness.example.test/?state=abcdefghijklmnop-1234&token=\(token)",
        ] {
            XCTAssertThrowsError(try attempt.token(from: callback(other)), other) { XCTAssertEqual($0 as? AccessSignIn.Failure, .notOurs) }
        }
        for missing in ["seneschal-companion://access-session?state=abcdefghijklmnop-1234", "seneschal-companion://access-session?state=abcdefghijklmnop-1234&token=not-a-token",
                        "seneschal-companion://access-session?state=abcdefghijklmnop-1234&token=a.b%20c.d"] {
            XCTAssertThrowsError(try attempt.token(from: callback(missing)), missing) { XCTAssertEqual($0 as? AccessSignIn.Failure, .noSession) }
        }
        let old = jwt(exp: Date().addingTimeInterval(-10))
        XCTAssertThrowsError(try attempt.token(from: callback("seneschal-companion://access-session?state=abcdefghijklmnop-1234&token=\(old)"))) { XCTAssertEqual($0 as? AccessSignIn.Failure, .expired) }
    }

    func testSessionClaimsAreReadForDisplayOnly() {
        let expiry = Date(timeIntervalSince1970: 1_900_000_000)
        let token = jwt(email: "a@example.test", exp: expiry)
        XCTAssertEqual(AccessSession.expiry(of: token), expiry)
        XCTAssertEqual(AccessSession.email(of: token), "a@example.test")
        XCTAssertNil(AccessSession.expiry(of: "garbage"))
        XCTAssertNil(AccessSession.email(of: "a.b.c"))
    }

    func testARedirectToAnotherHostIsASignInNotAnAnswer() async {
        struct Redirected: HTTPTransport {
            let landed: URL; let status: Int
            func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
                (Data("<html>Sign in</html>".utf8), HTTPURLResponse(url: landed, statusCode: status, httpVersion: nil, headerFields: nil)!)
            }
            func lines(for request: URLRequest) -> AsyncThrowingStream<String, Error> { AsyncThrowingStream { $0.finish() } }
        }
        func outcome(_ landed: String, _ status: Int = 200, post: Bool = false) async -> HarnessError? {
            let api = HTTPHarnessAPI(endpoint: HarnessEndpoint(baseURL: URL(string: "https://harness.example.test")!), transport: Redirected(landed: URL(string: landed)!, status: status))
            do { if post { _ = try await api.send(channelId: "C", threadKey: "main", text: "x", idempotencyKey: "k") } else { _ = try await api.tree() }; return nil }
            catch { return error as? HarnessError }
        }
        let login = await outcome("https://team.cloudflareaccess.com/cdn-cgi/access/login/harness.example.test")
        XCTAssertEqual(login, .unauthorized)
        let loginOnPost = await outcome("https://team.cloudflareaccess.com/cdn-cgi/access/login/harness.example.test", post: true)
        XCTAssertEqual(loginOnPost, .unauthorized)
        let unfollowed = await outcome("https://harness.example.test/console2/api/v1/tree", 302)
        XCTAssertEqual(unfollowed, .unauthorized)
        // The harness's own page that is not JSON is a harness problem, not a sign-in.
        let same = await outcome("https://harness.example.test/console2/api/v1/tree")
        if case .decoding = same {} else { XCTFail("expected a decoding error, got \(String(describing: same))") }
    }
}

@MainActor
final class AccessFlowTests: XCTestCase {
    private final class Recorder: @unchecked Sendable {
        private let lock = NSLock()
        private var _tokens: [String?] = []
        var tokens: [String?] { lock.withLock { _tokens } }
        func add(_ token: String?) { lock.withLock { _tokens.append(token) } }
    }

    private func tree() -> TreeResponse {
        TreeResponse(generatedAt: "now", harnessName: "seneschal", channels: [TreeChannel(id: "C1", name: "dev", nodes: [TreeNode(id: "main", kind: .main, label: "main", state: .idle)])])
    }

    /// A harness behind Access: nothing is answered without `good`.
    private func make(good: String, credentials: InMemoryCredentials = InMemoryCredentials(), settings: InMemorySettings = InMemorySettings())
        -> (AppModel, Recorder, StubAPI, StubAPI) {
        let open = StubAPI(); open.treeValue = tree()
        let closed = StubAPI(); closed.treeValue = tree(); closed.capabilitiesResult = .failure(.unauthorized)
        let seen = Recorder()
        let app = AppModel(settings: settings, credentials: credentials, timing: .immediate, pollInterval: nil, makeAPI: { endpoint in
            seen.add(endpoint.token)
            return endpoint.token == good ? open : closed
        })
        return (app, seen, open, closed)
    }

    private func callback(_ app: AppModel, token: String, state: String? = nil) -> URL {
        URL(string: "seneschal-companion://access-session?state=\(state ?? app.signIn!.state)&token=\(token)")!
    }

    func testAProtectedHarnessAsksForSignInThenConnectsWithTheSession() async {
        let token = jwt()
        let credentials = InMemoryCredentials()
        let settings = InMemorySettings()
        let (app, seen, open, _) = make(good: token, credentials: credentials, settings: settings)
        await app.connect(to: "https://harness.example.test")
        XCTAssertEqual(app.phase, .needsSignIn)
        XCTAssertEqual(app.signIn?.baseURL.absoluteString, "https://harness.example.test")
        XCTAssertNil(app.mainConversation)
        XCTAssertEqual(settings.values["serverURL"], "https://harness.example.test", "the address is remembered, the session is not in settings")
        XCTAssertFalse(settings.values.values.contains { $0.contains(token) })

        await app.completeSignIn(callback: callback(app, token: token))
        XCTAssertEqual(app.phase, .connected)
        XCTAssertEqual(app.signedInAs, "owner@example.test")
        XCTAssertNil(app.signIn)
        XCTAssertEqual(credentials.token(for: "harness.example.test"), token)
        XCTAssertEqual(seen.tokens, [nil, token])
        XCTAssertFalse(settings.values.values.contains { $0.contains(token) })
        XCTAssertTrue(open.sendAttempts.isEmpty, "signing in sends nothing")
    }

    func testACallbackTheAppDidNotAskForChangesNothing() async {
        let token = jwt()
        let credentials = InMemoryCredentials()
        let (app, seen, _, _) = make(good: token, credentials: credentials)
        // Not signing in at all: ignored.
        await app.completeSignIn(callback: URL(string: "seneschal-companion://access-session?state=abcdefghijklmnop-1234&token=\(token)")!)
        XCTAssertEqual(app.phase, .needsConnection)
        await app.connect(to: "https://harness.example.test")
        await app.completeSignIn(callback: callback(app, token: token, state: "another-attempt-state-1"))
        XCTAssertEqual(app.phase, .needsSignIn)
        XCTAssertNotNil(app.signInError)
        XCTAssertNil(credentials.token(for: "harness.example.test"))
        XCTAssertEqual(seen.tokens, [nil])
    }

    func testASessionTheHarnessRefusesIsNotKept() async {
        let credentials = InMemoryCredentials()
        let (app, _, _, _) = make(good: jwt(email: "the-real-one@example.test"), credentials: credentials)
        await app.connect(to: "https://harness.example.test")
        await app.completeSignIn(callback: callback(app, token: jwt(email: "stranger@example.test")))
        XCTAssertEqual(app.phase, .needsSignIn)
        XCTAssertNotNil(app.signInError)
        XCTAssertNil(credentials.token(for: "harness.example.test"))
    }

    func testRelaunchReusesTheSessionAndAnEndedOneAsksAgain() async {
        let token = jwt()
        let credentials = InMemoryCredentials(["harness.example.test": token])
        let settings = InMemorySettings(["serverURL": "https://harness.example.test"])
        let (app, seen, _, _) = make(good: token, credentials: credentials, settings: settings)
        await app.restore()
        XCTAssertEqual(app.phase, .connected)
        XCTAssertEqual(seen.tokens, [token])

        let ended = jwt(exp: Date().addingTimeInterval(-60))
        let stale = InMemoryCredentials(["harness.example.test": ended])
        let (second, seenAgain, _, _) = make(good: ended, credentials: stale, settings: settings)
        await second.restore()
        XCTAssertEqual(second.phase, .needsSignIn)
        XCTAssertEqual(seenAgain.tokens, [nil], "an ended session is never presented")
        XCTAssertNil(stale.token(for: "harness.example.test"))
    }

    func testASessionEndingWhileOpenReturnsToSignIn() async {
        final class Ending: HarnessAPI, @unchecked Sendable {
            let inner: StubAPI
            var ended = false
            init(_ inner: StubAPI) { self.inner = inner }
            func tree() async throws -> TreeResponse { if ended { throw HarnessError.unauthorized }; return try await inner.tree() }
            func transcript(channelId: String, threadKey: String, before: Int?, limit: Int?) async throws -> TranscriptResponse { try await inner.transcript(channelId: channelId, threadKey: threadKey, before: before, limit: limit) }
            func capabilities() async throws -> Capabilities { if ended { throw HarnessError.unauthorized }; return try await inner.capabilities() }
            func send(channelId: String, threadKey: String, text: String, idempotencyKey: String) async throws -> SendReceipt { try await inner.send(channelId: channelId, threadKey: threadKey, text: text, idempotencyKey: idempotencyKey) }
            func events(channelId: String, threadKey: String) -> AsyncThrowingStream<ConsoleEvent, Error> { inner.events(channelId: channelId, threadKey: threadKey) }
        }
        let token = jwt()
        let credentials = InMemoryCredentials(["harness.example.test": token])
        let stub = StubAPI(); stub.treeValue = tree()
        let api = Ending(stub)
        let app = AppModel(settings: InMemorySettings(), credentials: credentials, timing: .immediate, pollInterval: nil, makeAPI: { _ in api })
        await app.connect(to: "https://harness.example.test")
        XCTAssertEqual(app.phase, .connected)
        api.ended = true
        await app.refreshTree()
        XCTAssertEqual(app.phase, .needsSignIn)
        XCTAssertNotNil(app.signInError)
        XCTAssertNil(credentials.token(for: "harness.example.test"), "the ended session is dropped")
        XCTAssertNil(app.mainConversation)
    }

    func testSignOutForgetsTheSessionAndDisconnectForgetsTheHarness() async {
        let token = jwt()
        let credentials = InMemoryCredentials(["harness.example.test": token])
        let (app, _, _, _) = make(good: token, credentials: credentials)
        await app.connect(to: "https://harness.example.test")
        XCTAssertEqual(app.phase, .connected)
        app.signOut()
        XCTAssertEqual(app.phase, .needsSignIn)
        XCTAssertNil(credentials.token(for: "harness.example.test"))
        XCTAssertNil(app.signedInAs)
        XCTAssertNil(app.mainConversation)
        app.disconnect()
        XCTAssertEqual(app.phase, .needsConnection)
        XCTAssertNil(app.signIn)
    }

    func testTheHarnessFrontDoorIsTheMainConversation() async {
        let api = StubAPI()
        api.treeValue = TreeResponse(generatedAt: "now", harnessName: "seneschal", channels: [
            TreeChannel(id: "C1", name: "dev", nodes: [
                TreeNode(id: "main", kind: .main, label: "main", state: .idle),
                TreeNode(id: "coordinator-2", kind: .thread, label: "coordinator-2", state: .idle),
                TreeNode(id: "1700.1", kind: .thread, label: "Build it", state: .idle),
            ], front: "coordinator-2"),
        ])
        let app = AppModel(settings: InMemorySettings(), timing: .immediate, pollInterval: nil, makeAPI: { _ in api })
        await app.connect(to: "http://h")
        XCTAssertEqual(app.mainConversation?.threadKey, "coordinator-2")
        XCTAssertEqual(app.mainConversation?.isMain, true)
        XCTAssertEqual(app.selectedProject?.threads.map(\.id), ["1700.1"], "the front door is not also listed as a thread")
        app.mainConversation?.composerText = "hello"
        app.mainConversation?.send()
        await waitUntil("sent to the front door") { api.sendAttempts.count == 1 }
        // A harness that names no front door keeps the trunk.
        XCTAssertEqual(TreeChannel(id: "C2").mainKey, "main")
    }
}

final class SettleByTextTests: XCTestCase {
    private func at(_ offset: TimeInterval, from base: Date) -> String { ISO8601DateFormatter().string(from: base.addingTimeInterval(offset)) }

    func testAnAcceptedMessageSettlesWhenHistoryShowsItWithoutARequestId() {
        let sent = Date(timeIntervalSince1970: 1_800_000_000)
        var state = ConversationState()
        state.enqueue(OutgoingMessage(id: "k1", text: "ship it", createdAt: sent))
        state.enqueue(OutgoingMessage(id: "k2", text: "ship it", createdAt: sent.addingTimeInterval(1)))
        state.enqueue(OutgoingMessage(id: "k3", text: "not yet answered", createdAt: sent))
        // An older identical message in history is not this one.
        state.applyNewest(page([TranscriptEntry(key: "1", id: 1, role: .user, at: at(-3600, from: sent), text: "<@U1> says:\n\nship it")]))
        state.setDelivery(.accepted(queued: false), for: "k1")
        state.applyNewest(page([TranscriptEntry(key: "1", id: 1, role: .user, at: at(-3600, from: sent), text: "<@U1> says:\n\nship it")]))
        XCTAssertEqual(state.outgoing.map(\.id), ["k1", "k2", "k3"])
        // The harness now shows it once: one accepted message settles, the unconfirmed twin stays.
        state.applyNewest(page([
            TranscriptEntry(key: "1", id: 1, role: .user, at: at(-3600, from: sent), text: "<@U1> says:\n\nship it"),
            TranscriptEntry(key: "2", id: 2, role: .user, at: at(2, from: sent), text: "<@U1> says:\n\nship it"),
        ]))
        XCTAssertEqual(state.outgoing.map(\.id), ["k2", "k3"])
        // An assistant message quoting the text settles nothing.
        state.setDelivery(.accepted(queued: false), for: "k3")
        state.applyNewest(page([TranscriptEntry(key: "3", id: 3, role: .assistant, at: at(5, from: sent), text: "You said: not yet answered")]))
        XCTAssertEqual(state.outgoing.map(\.id), ["k2", "k3"])
    }
}
