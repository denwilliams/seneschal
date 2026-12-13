import XCTest
@testable import SeneschalCore

@MainActor final class PrivacyTests: XCTestCase {
    private func tree(_ ids: [String]) -> TreeResponse {
        TreeResponse(generatedAt: "now", harnessName: "Synthetic", channels: ids.map {
            TreeChannel(id: $0, name: $0, nodes: [TreeNode(id: "main", kind: .main, label: "main", state: .idle)])
        })
    }

    func testLogoutAndAccountSwitchClearRetainedReferencesAndLegacyDiskDrafts() async {
        let api = StubAPI(); api.treeValue = tree(["CPRIVATE"]); api.entries = [entry(1, .user, "synthetic private text")]
        let settings = InMemorySettings(["draft.http://synthetic.CPRIVATE.main": "old private draft"])
        let app = AppModel(settings: settings, timing: .immediate, pollInterval: nil, makeAPI: { _ in api })
        XCTAssertFalse(settings.values.keys.contains { $0.hasPrefix("draft.") })
        await app.connect(to: "http://synthetic")
        let held = app.mainConversation!
        await held.refresh(); held.composerText = "private draft"
        XCTAssertFalse(held.state.entries.isEmpty)
        app.open(thread: "synthetic-thread")
        XCTAssertFalse(settings.values.keys.contains { $0.hasPrefix("draft.") || $0.hasPrefix("openThread.") || $0 == "selectedProject" })
        app.signOut()
        XCTAssertTrue(app.projects.isEmpty); XCTAssertNil(app.mainConversation)
        XCTAssertTrue(held.state.entries.isEmpty); XCTAssertEqual(held.composerText, ""); XCTAssertFalse(held.isFollowing)
        XCTAssertNil(held.send(), "a retained view cannot send after logout")
        api.treeValue = tree(["CPUBLIC"]); api.entries = []
        await app.connect(to: "http://synthetic")
        XCTAssertNil(app.conversation(channelId: "CPRIVATE", threadKey: "main"))
        XCTAssertEqual(app.mainConversation?.composerText, "")
        app.disconnect()
    }

    func testRevokedTreeEvictsViewsAndStopsTheirSubscriptions() async {
        let api = StubAPI(); api.treeValue = tree(["CPRIVATE", "CPUBLIC"]); api.entries = [entry(1, .assistant, "private")]
        let app = AppModel(settings: InMemorySettings(), timing: .immediate, pollInterval: nil, makeAPI: { _ in api })
        await app.connect(to: "http://synthetic")
        let held = app.mainConversation!; await held.refresh()
        let surfaces = app.surfaces!; let workflows = app.workflows!; let attention = app.attention!
        api.treeValue = tree(["CPUBLIC"])
        await app.refreshTree()
        XCTAssertEqual(app.projects.map(\.id), ["CPUBLIC"])
        XCTAssertEqual(app.selectedProjectId, "CPUBLIC")
        XCTAssertTrue(held.state.entries.isEmpty); XCTAssertFalse(held.isFollowing)
        XCTAssertNil(surfaces.memory.value); XCTAssertTrue(surfaces.workspaceEntries.isEmpty)
        XCTAssertTrue(workflows.runs.isEmpty); XCTAssertNil(workflows.detail); XCTAssertTrue(attention.cards.isEmpty)
        XCTAssertNil(app.conversation(channelId: "CPRIVATE", threadKey: "main"))
        app.disconnect()
    }

    func testDirectDenialErasesSensitiveState() async {
        for error in [HarnessError.notFound("Not found"), .forbidden("Refused")] {
            let api = StubAPI(); api.treeValue = tree(["CPRIVATE"]); api.entries = [entry(1, .assistant, "private")]
            let app = AppModel(settings: InMemorySettings(), timing: .immediate, pollInterval: nil, makeAPI: { _ in api })
            await app.connect(to: "http://synthetic")
            let held = app.mainConversation!; await held.refresh()
            api.transcriptError = error
            await held.refresh()
            XCTAssertTrue(held.state.entries.isEmpty); XCTAssertFalse(held.isFollowing)
            XCTAssertEqual(held.composerText, "")
            app.disconnect()
        }
    }

    func testAFailedReadOrDroppedStreamIsNotLostAccess() async {
        for error in [HarnessError.transport("The request timed out."), .server(status: 500, message: ""), .server(status: 502, message: "")] {
            let api = StubAPI(); api.treeValue = tree(["CPRIVATE", "CPUBLIC"]); api.entries = [entry(1, .assistant, "private")]
            let app = AppModel(settings: InMemorySettings(), timing: .immediate, pollInterval: nil, makeAPI: { _ in api })
            await app.connect(to: "http://synthetic")
            app.select(project: "CPRIVATE")
            let held = app.mainConversation!
            await waitUntil("following") { held.connection == .live && held.state.loadedOnce }
            held.composerText = "half-typed"
            api.transcriptError = error
            await held.refresh()
            XCTAssertEqual(held.loadError, error, "the failure is shown")
            XCTAssertEqual(held.state.entries.map(\.entryId), [1]); XCTAssertEqual(held.composerText, "half-typed")
            // The harness ends every stream after a minute, and a connection can simply drop.
            api.transcriptError = nil
            api.dropStream(); await waitUntil("renewed") { api.eventsOpened >= 2 && held.connection == .live }
            api.dropStream(error: error); await waitUntil("reopened") { api.eventsOpened >= 3 && held.connection == .live }
            XCTAssertEqual(app.projects.map(\.id), ["CPRIVATE", "CPUBLIC"]); XCTAssertEqual(app.selectedProjectId, "CPRIVATE")
            XCTAssertTrue(app.mainConversation === held, "the conversation on screen is not thrown away")
            XCTAssertEqual(held.composerText, "half-typed"); XCTAssertNil(app.treeError)
            app.disconnect()
        }
    }

    func testAnUnreachableHarnessKeepsTheLastListOnlyForTheGracePeriod() async {
        let api = StubAPI(); api.treeValue = tree(["CPRIVATE"]); api.entries = [entry(1, .assistant, "private")]
        let clock = TestClock()
        let app = AppModel(settings: InMemorySettings(), timing: .immediate, pollInterval: nil, offlineGrace: 120, now: { clock.now }, makeAPI: { _ in api })
        await app.connect(to: "http://synthetic")
        let held = app.mainConversation!; await held.refresh()
        api.treeError = .transport("offline")
        clock.advance(60); await app.refreshTree()
        XCTAssertEqual(app.treeError, .transport("offline"))
        XCTAssertEqual(app.projects.map(\.id), ["CPRIVATE"], "one missed refresh does not empty the app")
        XCTAssertFalse(held.state.entries.isEmpty)
        // The harness answers again: the clock starts over.
        api.treeError = nil
        clock.advance(59); await app.refreshTree()
        XCTAssertNil(app.treeError)
        api.treeError = .server(status: 502, message: "")
        clock.advance(119); await app.refreshTree()
        XCTAssertEqual(app.projects.map(\.id), ["CPRIVATE"])
        // There is no offline viewer: access unconfirmed for the whole grace period clears everything.
        clock.advance(1); await app.refreshTree()
        XCTAssertTrue(app.projects.isEmpty); XCTAssertTrue(held.state.entries.isEmpty); XCTAssertNil(app.mainConversation)
        // A refusal never waits for the grace period.
        api.treeError = nil; await app.refreshTree()
        XCTAssertEqual(app.projects.map(\.id), ["CPRIVATE"])
        api.treeError = .forbidden("Refused"); await app.refreshTree()
        XCTAssertTrue(app.projects.isEmpty)
        app.disconnect()
    }

    func testRevokedProjectRejectsLateRepliesEvenIfItReturnsInANewTree() async {
        let session = PrivacySession { _, _ in XCTFail("revocation is not a transport error") }
        let request = Task { try await session.read("CPRIVATE") { try await Task.sleep(for: .milliseconds(40)); return "old private reply" } }
        await Task.yield()
        session.revoke("CPRIVATE")
        session.restore(["CPRIVATE"])
        do { _ = try await request.value; XCTFail("old reply escaped revocation") }
        catch is CancellationError {} catch { XCTFail("unexpected error: \(error)") }
        let fresh = try? await session.read("CPRIVATE") { "fresh authorized data" }
        XCTAssertEqual(fresh, "fresh authorized data")
    }

    func testCallerCancellationWrappedAsTransportFailureDoesNotRevokeTheProject() async {
        let session = PrivacySession { _, _ in XCTFail("caller cancellation is not an authorization failure") }
        let started = AsyncStream<Void>.makeStream()
        let request = Task {
            try await session.read("CPRIVATE") {
                started.continuation.yield(())
                started.continuation.finish()
                do { try await Task.sleep(for: .seconds(60)) }
                catch { throw HarnessError.transport("The network request was cancelled.") }
                return "old reply"
            }
        }
        for await _ in started.stream { break }
        request.cancel()
        do { _ = try await request.value; XCTFail("cancelled read returned data") }
        catch is CancellationError {} catch { XCTFail("unexpected error: \(error)") }
        let fresh = try? await session.read("CPRIVATE") { "fresh authorized data" }
        XCTAssertEqual(fresh, "fresh authorized data")
    }

    func testLateReplyAfterLogoutCannotRepopulateAView() async {
        let session = PrivacySession { _, _ in XCTFail("no authorization callback for cancellation") }
        let request = Task { try await session.read("CPRIVATE") { try await Task.sleep(for: .milliseconds(40)); return "private late reply" } }
        await Task.yield()
        session.invalidate()
        do { _ = try await request.value; XCTFail("late private reply escaped the old session") }
        catch is CancellationError {} catch { XCTFail("unexpected error: \(error)") }
    }
}
