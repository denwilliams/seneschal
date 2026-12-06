import XCTest

/// Run with MockHarness/server.mjs --workflow-fixtures. All data and captured attachments are synthetic.
final class WorkflowUITests: XCTestCase {
    private func launch(run: String? = nil, project: String = "C0SENESCHAL") -> XCUIApplication {
        let app = XCUIApplication()
        app.launchEnvironment["SENESCHAL_SERVER"] = "http://127.0.0.1:4031"
        app.launchEnvironment["SENESCHAL_OPEN_PROJECT"] = project
        app.launchEnvironment["SENESCHAL_PANE"] = "workflows"
        if let run { app.launchEnvironment["SENESCHAL_OPEN_RUN"] = run }
        app.launch()
        XCTAssertTrue(app.buttons["refreshWorkflows"].waitForExistence(timeout: 15), app.debugDescription)
        return app
    }

    func testListShowsRunningFactoryAndCustomWorkWithoutConversationNodes() {
        let app = launch()
        XCTAssertTrue(app.buttons["workflow-frun_native_running"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["workflow-workflow_native_running"].exists)
        XCTAssertFalse(app.staticTexts["emptyWorkflows"].exists)
        capture(app, "Mac workflow list")
        // Capturing a screenshot can leave the test runner in front of the app
        // on hosted macOS. Activate the target before synthesizing a mouse click.
        app.activate()
        let row = app.buttons["workflow-frun_native_running"]
        XCTAssertTrue(row.isEnabled, app.debugDescription)
        XCTAssertTrue(row.isHittable, app.debugDescription)
        row.click()
        XCTAssertTrue(app.staticTexts["workflowTitle"].waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertTrue(app.staticTexts["Stages & attempts"].exists, app.debugDescription)
        capture(app, "Mac factory progress")
    }

    func testPublicProgressRendersAndPollingCatchesUpWithoutApproval() {
        let app = launch(run: "frun_native_running")
        XCTAssertTrue(app.staticTexts["Worker progress"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.staticTexts["Inspected synthetic workflow components."].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Synthetic tests passed; preparing review."].waitForExistence(timeout: 10))
        XCTAssertEqual(app.staticTexts.matching(identifier: "Synthetic tests passed; preparing review.").count, 1)
        XCTAssertFalse(app.buttons["Approve"].exists)
        capture(app, "Mac live worker commentary")
    }

    func testCustomDetailPreservesParentReviewAndResultsWithoutApprovalButtons() {
        let app = launch(run: "workflow_native_waiting")
        XCTAssertTrue(app.staticTexts["workflowTitle"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.staticTexts["Parent review required"].firstMatch.exists)
        XCTAssertFalse(app.buttons["Approve"].exists)
        XCTAssertFalse(app.buttons["Retry"].exists)
        capture(app, "Mac custom parent review")
    }

    func testProjectWithNoRunsIsDifferentFromAClosedRuntime() {
        var app = launch(project: "C0RESEARCH")
        XCTAssertTrue(app.staticTexts["emptyWorkflows"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["workflow-frun_native_running"].exists)
        app.terminate()
        app = launch(project: "C0ARCHIVE")
        let unavailable = app.descendants(matching: .any)["workflowAvailability"].firstMatch
        XCTAssertTrue(unavailable.waitForExistence(timeout: 10), app.debugDescription)
        // macOS exposes StaticText through AXValue, not AXTitle/label.
        XCTAssertEqual(unavailable.value as? String, "This project's workflow runtime is not open in the harness.")
        capture(app, "Mac workflow runtime unavailable")
        XCTAssertFalse(app.staticTexts["emptyWorkflows"].exists)
    }

    private func capture(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name; attachment.lifetime = .keepAlways
        add(attachment)
    }
}
