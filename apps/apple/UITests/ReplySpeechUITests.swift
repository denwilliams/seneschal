import XCTest
import AVFoundation

/// Requires MockHarness/server.mjs --speech-fixtures and an installed system voice for the current locale.
/// These assert native controls/state, NOT that an unmuted physical speaker was audible (see manual smoke steps).
final class ReplySpeechUITests: XCTestCase {
    private func launch() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchEnvironment["SENESCHAL_SERVER"] = "http://127.0.0.1:4031"
        app.launchEnvironment["SENESCHAL_OPEN_PROJECT"] = "C0SENESCHAL"
        app.launch()
        XCTAssertTrue(app.checkBoxes["speakReplies-main"].waitForExistence(timeout: 15), app.debugDescription)
        return app
    }

    private func send(_ app: XCUIApplication) {
        let composer = app.textFields["composer-main"]
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
        composer.click(); composer.typeText("Synthetic voice smoke message")
        composer.typeKey(.return, modifierFlags: .command)
    }

    private func waitForStop(_ app: XCUIApplication) throws -> XCUIElement {
        let stop = app.buttons["stopSpeaking"]
        XCTAssertTrue(stop.waitForExistence(timeout: 30), app.debugDescription)
        return stop
    }

    private func assertChecked(_ toggle: XCUIElement, _ checked: Bool, file: StaticString = #filePath, line: UInt = #line) {
        // AppKit exposes checkbox AXValue as NSNumber, not a String.
        XCTAssertEqual((toggle.value as? NSNumber)?.intValue, checked ? 1 : 0, file: file, line: line)
    }

    private func assertStopped(_ app: XCUIApplication) {
        let predicate = NSPredicate(format: "exists == false")
        expectation(for: predicate, evaluatedWith: app.buttons["stopSpeaking"])
        waitForExpectations(timeout: 5)
        assertChecked(app.checkBoxes["speakReplies-main"], true)
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "value CONTAINS %@", "Synthetic spoken reply.")).firstMatch.exists)
    }

    func testOptInIsAccessibleEphemeralAndIdleEscapeDoesNotDisable() {
        let app = launch(), toggle = app.checkBoxes["speakReplies-main"]
        assertChecked(toggle, false)
        XCTAssertEqual(toggle.label, "Speak replies in main conversation")
        toggle.click()
        app.textFields["composer-main"].click()
        app.typeKey(.escape, modifierFlags: [])
        assertChecked(toggle, true)
        app.terminate(); app.launch()
        XCTAssertTrue(app.checkBoxes["speakReplies-main"].waitForExistence(timeout: 15))
        assertChecked(app.checkBoxes["speakReplies-main"], false)
    }

    func testFocusedComposerEscapeAndVisibleStopKeepTextAndSubsequentMode() throws {
        guard !AVSpeechSynthesisVoice.speechVoices().isEmpty else { throw XCTSkip("Install a macOS system voice first") }
        let app = launch()
        app.checkBoxes["speakReplies-main"].click()
        send(app)
        _ = try waitForStop(app)
        app.textFields["composer-main"].click()
        app.typeKey(.escape, modifierFlags: [])
        assertStopped(app)
        send(app)
        let stop = try waitForStop(app)
        XCTAssertEqual(stop.label, "Stop speaking")
        stop.click()
        assertStopped(app)
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = "Spoken replies dismissed; text retained"; attachment.lifetime = .keepAlways
        add(attachment)
    }
}
