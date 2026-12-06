import XCTest
@testable import SeneschalCore

final class WireTests: XCTestCase {
    /// Shaped like the real `/tree` and `/threads/:key` responses, including fields the app ignores and values it has never seen.
    func testDecodesServerResponsesAndToleratesUnknownValues() throws {
        let tree = """
        {"generatedAt":"2026-12-05T00:00:00.000Z","harnessName":"seneschal","actions":true,"channels":[
          {"id":"C1","name":"dev","isDm":false,"linkable":true,"state":"blocked","activeTasks":2,"live":true,"stateRev":4,"jobVersion":9,
           "nodes":[{"id":"main","kind":"main","label":"main","state":"idle"},
                    {"id":"1700000000.000100","kind":"thread","label":"1700000000.000100","state":"blocked","lastActivity":"2026-12-04T10:00:00.000Z",
                     "children":[{"id":"sub-1","kind":"run","label":"coder","state":"running"}]},
                    {"id":"x","kind":"something-new","label":"x","state":"hibernating"}]},
          {"id":"general","isDm":false,"linkable":false,"state":"idle","activeTasks":0,"live":false,"nodes":[]}]}
        """
        let decoded = try JSONDecoder().decode(TreeResponse.self, from: Data(tree.utf8))
        XCTAssertEqual(decoded.channels[0].threads.map(\.id), ["1700000000.000100"])
        XCTAssertEqual(decoded.channels[0].attentionCount, 1)
        XCTAssertEqual(decoded.channels[0].nodes[2].kind, .unknown)
        XCTAssertEqual(decoded.channels[0].nodes[2].state, .unknown)

        let transcript = """
        {"channelId":"C1","threadKey":"main","kind":"main","available":true,"redacted":false,"running":true,"nextBefore":6,"entries":[
          {"key":"6","id":6,"role":"user","at":"2023-11-14T22:13:20.000Z","text":"<@U1> says:\\n\\nhello"},
          {"key":"7","id":7,"role":"assistant","text":"calling","model":"anthropic/claude","tokens":420,"costUsd":0.02,
           "toolCalls":[{"callId":"c1","name":"bash","status":"ok"},{"callId":"c2","name":"read","status":"exploded"}]},
          {"key":"7.1","id":7,"role":"assistant","text":"second message of the same entry"}]}
        """
        let page = try JSONDecoder().decode(TranscriptResponse.self, from: Data(transcript.utf8))
        XCTAssertEqual(page.entries.map(\.key), ["6", "7", "7.1"])
        XCTAssertEqual(page.entries[1].toolCalls?.map(\.status), [.ok, .unknown])
        XCTAssertEqual(page.nextBefore, 6)
        XCTAssertTrue(page.running)
    }

    func testEventStreamParsing() {
        var splitter = LineSplitter()
        var parser = SSEParser()
        var payloads: [String] = []
        let wire = "retry: 3000\ndata: {\"type\":\"hello\"}\n\n: keep-alive\n\ndata: {\"type\":\"thread\",\r\ndata: \"event\":{\"kind\":\"text_delta\",\"delta\":\"hi\"}}\r\n\r\n"
        for byte in wire.utf8 {
            if let line = splitter.feed(byte), let payload = parser.feed(line: line) { payloads.append(payload) }
        }
        XCTAssertEqual(payloads.count, 2)
        let event = try? JSONDecoder().decode(ConsoleEvent.self, from: Data(payloads[1].utf8))
        XCTAssertEqual(event?.event, ThreadLiveEvent(kind: .textDelta, delta: "hi"))
    }

    func testEndpointParsing() {
        XCTAssertEqual(HarnessEndpoint.parse("127.0.0.1:3012")?.absoluteString, "http://127.0.0.1:3012")
        XCTAssertEqual(HarnessEndpoint.parse(" https://pi.example/harness/console2/ ")?.absoluteString, "https://pi.example/harness")
        XCTAssertEqual(HarnessEndpoint.parse("https://user:pw@pi.example/?x=1#f")?.absoluteString, "https://pi.example")
        XCTAssertNil(HarnessEndpoint.parse("ftp://pi.example"))
        XCTAssertNil(HarnessEndpoint.parse(""))
    }

    func testRequestsCarryCredentialAndIdempotencyKey() async throws {
        var transport = StubTransport()
        transport.respond = { request in
            request.httpMethod == "POST" ? (202, #"{"requestId":"k1","status":"accepted","disposition":"queued"}"#) : (200, #"{"apiVersion":1,"features":{"sendMessage":true,"future":true}}"#)
        }
        let api = HTTPHarnessAPI(endpoint: HarnessEndpoint(baseURL: URL(string: "http://h:1/prefix")!, token: "t0ken"), transport: transport)
        let caps = try await api.capabilities()
        XCTAssertTrue(caps.features.sendMessage)
        let receipt = try await api.send(channelId: "C1", threadKey: "1700.01", text: "hi", idempotencyKey: "k1")
        XCTAssertEqual(receipt.disposition, .queued)
        let post = transport.log.requests[1]
        XCTAssertEqual(post.url?.absoluteString, "http://h:1/prefix/console2/api/v1/channels/C1/threads/1700.01/messages")
        XCTAssertEqual(post.value(forHTTPHeaderField: "idempotency-key"), "k1")
        XCTAssertEqual(post.value(forHTTPHeaderField: "cf-access-token"), "t0ken")
        XCTAssertEqual(post.value(forHTTPHeaderField: "cf-access-jwt-assertion"), "t0ken")
        XCTAssertNil(post.value(forHTTPHeaderField: "authorization"))
        XCTAssertEqual(try JSONDecoder().decode([String: String].self, from: post.httpBody!), ["text": "hi"])
    }

    func testErrorsMapToWhatThePersonCanDoAboutThem() async {
        func error(_ status: Int, _ body: String = "{}", post: Bool = false) async -> HarnessError? {
            var transport = StubTransport()
            transport.respond = { _ in (status, body) }
            let api = HTTPHarnessAPI(endpoint: HarnessEndpoint(baseURL: URL(string: "http://h")!), transport: transport)
            do {
                if post { _ = try await api.send(channelId: "C", threadKey: "main", text: "x", idempotencyKey: "k") } else { _ = try await api.tree() }
                return nil
            } catch { return error as? HarnessError }
        }
        let unauthorized = await error(401, "A valid Cloudflare Access session is required.")
        XCTAssertEqual(unauthorized, .unauthorized)
        let forbidden = await error(403, #"{"error":"Origin not allowed"}"#)
        XCTAssertEqual(forbidden, .forbidden("Origin not allowed"))
        // Today's harness: a POST to a route it does not have.
        let unsupported405 = await error(405, "Method not allowed", post: true)
        XCTAssertEqual(unsupported405, .unsupported)
        let unsupported404 = await error(404, "Not found", post: true)
        XCTAssertEqual(unsupported404, .unsupported)
        let stale = await error(409, #"{"error":"That thread was archived."}"#, post: true)
        XCTAssertEqual(stale, .conflict("That thread was archived."))
        let unknownChannel = await error(404, #"{"error":"That channel is not known to this harness."}"#, post: true)
        XCTAssertEqual(unknownChannel, .notFound("That channel is not known to this harness."))
        let serverError = await error(502, "bad gateway", post: true)
        XCTAssertEqual(serverError?.isUncertain, true)
        XCTAssertEqual(forbidden?.isUncertain, false)
    }

    func testAHarnessWithoutTheCapabilitiesRouteIsReadOnly() async throws {
        var transport = StubTransport()
        transport.respond = { _ in (404, "Not found") }
        let api = HTTPHarnessAPI(endpoint: HarnessEndpoint(baseURL: URL(string: "http://h")!), transport: transport)
        let caps = try await api.capabilities()
        XCTAssertEqual(caps, .readOnly)
        XCTAssertFalse(caps.features.sendMessage)
    }

    func testEventsDecodeAndSkipMalformedFrames() async throws {
        var transport = StubTransport()
        transport.streamLines = ["retry: 3000", #"data: {"type":"hello","at":"x"}"#, "", "data: not json", "", #"data: {"type":"resync","channelId":"C1","threadKey":"main"}"#, ""]
        let api = HTTPHarnessAPI(endpoint: HarnessEndpoint(baseURL: URL(string: "http://h")!), transport: transport)
        var kinds: [ConsoleEvent.Kind] = []
        for try await event in api.events(channelId: "C1", threadKey: "main") { kinds.append(event.type) }
        XCTAssertEqual(kinds, [.hello, .resync])
        XCTAssertEqual(transport.log.requests[0].url?.absoluteString, "http://h/console2/api/v1/events?channel=C1&thread=main")
    }

    func testPresentation() {
        XCTAssertEqual(DisplayText.userMessage("<@U123> says:\n\nship it"), .init(speaker: "U123", body: "ship it"))
        XCTAssertEqual(DisplayText.userMessage("<@U123> is mentioned"), .init(speaker: nil, body: "<@U123> is mentioned"))
        XCTAssertEqual(DisplayText.userMessage("plain"), .init(speaker: nil, body: "plain"))
        XCTAssertEqual(DisplayText.threadTitle(TreeNode(id: "1700", kind: .thread, label: "Build the app", state: .idle)), "Build the app")
        XCTAssertTrue(DisplayText.threadTitle(TreeNode(id: "1700000000.000100", kind: .thread, label: "1700000000.000100", state: .idle)).hasPrefix("Thread from "))
        XCTAssertNotNil(DisplayText.date("2026-12-04T10:00:00.000Z"))
    }

    func testMarkdownBlocks() {
        let blocks = MarkdownBlock.parse("""
        # Plan
        First **paragraph**
        continues.

        - one
        - two
          more of two
        1. first
        2. second

        ```swift
        let x = 1

        print(x)
        ```
        > quoted
        ---
        ```
        unclosed while streaming
        """)
        XCTAssertEqual(blocks, [
            .heading(level: 1, text: "Plan"),
            .paragraph("First **paragraph**\ncontinues."),
            .list(ordered: false, items: ["one", "two\nmore of two"]),
            .list(ordered: true, items: ["first", "second"]),
            .code(language: "swift", text: "let x = 1\n\nprint(x)"),
            .quote("quoted"),
            .rule,
            .code(language: nil, text: "unclosed while streaming"),
        ])
        // HTML and images are text, never rendered or fetched.
        XCTAssertEqual(MarkdownBlock.parse("<script>alert(1)</script> ![x](http://evil/x.png)"), [.paragraph("<script>alert(1)</script> ![x](http://evil/x.png)")])
    }
}
