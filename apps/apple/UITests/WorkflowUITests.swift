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
        XCTAssertTrue(app.otherElements["workflowBrowser"].waitForExistence(timeout: 15))
        return app
    }

    func testListShowsRunningFactoryAndCustomWorkWithoutConversationNodes() {
        let app = launch()
        XCTAssertTrue(app.buttons["workflow-frun_native_running"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["workflow-workflow_native_running"].exists)
        XCTAssertFalse(app.staticTexts["emptyWorkflows"].exists)
        capture(app, "Mac workflow list")
        app.buttons["workflow-frun_native_running"].click()
        XCTAssertTrue(app.staticTexts["workflowTitle"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Stages & attempts"].exists)
        capture(app, "Mac factory progress")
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
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "runtime is not open")).firstMatch.waitForExistence(timeout: 10))
        XCTAssertFalse(app.staticTexts["emptyWorkflows"].exists)
    }

    private func capture(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name; attachment.lifetime = .keepAlways
        add(attachment)
    }
}
