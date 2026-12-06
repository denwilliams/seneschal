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

    func testDirectDenialAndOfflineReadsEraseSensitiveState() async {
        for error in [HarnessError.notFound("Not found"), .forbidden("Refused"), .transport("offline")] {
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
