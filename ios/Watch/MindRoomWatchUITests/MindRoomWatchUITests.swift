import Foundation
import XCTest

final class MindRoomWatchUITests: XCTestCase {
    private let app = XCUIApplication(bundleIdentifier: "chat.mindroom.app.watchkitapp")
    private var now: TimeInterval { ProcessInfo.processInfo.systemUptime }
    private var talk: XCUIElementQuery { button("Record a voice message") }
    private var done: XCUIElementQuery { button("Done") }
    private var general: XCUIElementQuery { button("General") }
    private var reply: XCUIElementQuery { button("Reply") }
    private var long: XCUIElementQuery { button("Long architecture thread", contains: true) }
    private var latestAnswer: XCUIElementQuery { text("All sample benchmarks passed.", contains: true) }

    // Proxy control traffic is separate from Matrix traffic. Every check goes to the report, even on baseline.
    @discardableResult
    private func control(_ command: String, _ payload: [String: Any] = [:]) -> [String: Any] {
        var request = URLRequest(url: URL(string: watchUIControlURL + command)!, timeoutInterval: 15)
        request.httpMethod = "POST"
        request.httpBody = try! JSONSerialization.data(withJSONObject: payload)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let semaphore = DispatchSemaphore(value: 0)
        // A successful wait synchronizes this single write with the read below.
        nonisolated(unsafe) var result: [String: Any]?
        URLSession.shared.dataTask(with: request) { data, response, _ in
            defer { semaphore.signal() }
            if let data, (response as? HTTPURLResponse)?.statusCode == 200 {
                result = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            }
        }.resume()
        guard semaphore.wait(timeout: .now() + 16) == .success else {
            XCTFail("Watch UI proxy control request timed out: \(command)")
            return [:]
        }
        XCTAssertNotNil(result, "Watch UI proxy control request failed: \(command)")
        return result ?? [:]
    }

    private func phase(_ name: String) { control("phase", ["name": name]) }
    private func shot(_ name: String) { control("shot", ["name": name]) }

    @discardableResult
    private func check(_ name: String, _ passed: Bool?, _ detail: String = "") -> Bool {
        let status = passed.map { $0 ? "PASS" : "FAIL" } ?? "N/A"
        control("check", ["name": name, "status": status, "detail": detail])
        print("WATCH_UI \(status) \(name) \(detail)")
        if passed == false && ["streaming_open", "approval_open", "question_open", "switch_ops",
                               "switch_general", "offline_relaunch", "long_rendered", "work_fold", "approval_clearance", "question_clearance", "long_question", "long_approval"].contains(name) {
            print("WATCH_UI hierarchy for \(name)\n\(app.debugDescription)")
        }
        return passed == true
    }

    private func label(_ value: String, contains: Bool = false) -> NSPredicate {
        NSPredicate(format: contains ? "label CONTAINS %@" : "label == %@", value)
    }

    private func button(_ value: String, contains: Bool = false) -> XCUIElementQuery {
        app.buttons.matching(label(value, contains: contains))
    }

    private func text(_ value: String, contains: Bool = false) -> XCUIElementQuery {
        app.staticTexts.matching(label(value, contains: contains))
    }

    private func hit(_ query: XCUIElementQuery) -> XCUIElement? {
        // watchOS exposes hidden copies of toolbar buttons during navigation.
        query.allElementsBoundByIndex.first { $0.isHittable }
    }

    private func wait(_ seconds: TimeInterval, for condition: () -> Bool) -> Bool {
        let deadline = now + seconds
        repeat {
            if condition() { return true }
            Thread.sleep(forTimeInterval: 0.05)
        } while now < deadline
        return false
    }

    private func time(_ name: String, since start: TimeInterval, limit: TimeInterval, found: Bool) {
        let elapsed = now - start
        check(name, found && elapsed < limit,
              found ? String(format: "%.3fs (< %.1fs)", elapsed, limit) : "timed out waiting for the UI")
    }

    private func drag(up: Bool, brake: Bool = false) {
        let lower = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.78))
        let upper = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.22))
        let start = up ? lower : app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.36))
        if brake {
            // Hold briefly before releasing so a short List row does not fly past the viewport.
            start.press(forDuration: 0.02, thenDragTo: up ? upper : lower,
                        withVelocity: .default, thenHoldForDuration: 0.25)
        } else {
            start.press(forDuration: 0.02, thenDragTo: up ? upper : lower)
        }
    }

    private func reveal(_ query: XCUIElementQuery, drags: Int = 7, up: Bool = true) -> XCUIElement? {
        for _ in 0..<drags {
            if let item = hit(query) { return item }
            drag(up: up)
        }
        return hit(query)
    }

    private func findRow(_ query: XCUIElementQuery) -> XCUIElement? {
        func visible() -> XCUIElement? {
            guard let row = hit(query) else { return nil }
            let center = row.frame.midY
            let bar = app.navigationBars.firstMatch
            let top = bar.exists ? bar.frame.maxY : app.frame.minY
            return center > top && center < app.frame.maxY - 12 ? row : nil
        }
        if let row = visible() { return row }
        // Rows materialize on scroll. Search both ways because returning from detail can preserve offset.
        for up in [true, false] {
            for _ in 0..<8 {
                drag(up: up, brake: true)
                if let row = visible() { return row }
            }
        }
        return nil
    }

    private func onHome(_ pill: XCUIElementQuery) -> Bool {
        hit(pill) != nil && hit(reply) == nil
    }

    private func home() -> Bool {
        if onHome(general) { return true }
        if let back = hit(button("Back")) ?? hit(app.buttons.matching(identifier: "BackButton")) {
            back.tap()
        }
        return wait(5) { self.onHome(self.general) }
    }

    private func open(_ title: String) -> Bool {
        guard home() else { return false }
        guard let row = findRow(button(title, contains: true)) else { return false }
        row.tap()
        return wait(4) { self.hit(self.reply) != nil }
    }

    private func dismissNotificationPrompt() {
        // The app suppresses this prompt while injecting the room at initial pairing, but not on restore.
        let carousel = XCUIApplication(bundleIdentifier: "com.apple.Carousel")
        let labels = NSPredicate(format: "label IN %@", ["Don’t Allow", "Don't Allow"])
        for scope in [carousel, app] where scope.state != .notRunning {
            if let deny = hit(scope.buttons.matching(labels)) { deny.tap(); return }
        }
    }

    private func coldLaunch(_ config: [String: Any]) throws {
        let credentials = try XCTUnwrap(config["credentials"] as? String)
        let room = try XCTUnwrap(config["room"] as? String)
        app.launchEnvironment = ["MINDROOM_WATCH_E2E_CREDENTIALS": credentials, "MINDROOM_WATCH_E2E_ROOM": room]
        dismissNotificationPrompt()  // also clear a prompt left by an interrupted previous run
        phase("cold_launch")
        let start = now
        app.launch()
        // Observe all three milestones in one loop; none has to wait for a different milestone's timeout.
        let milestones: [(String, XCUIElementQuery, TimeInterval)] = [
            ("cold_talk", talk, 10),
            ("cold_first_row", button("Sample approval", contains: true), 10),
            ("cold_needs_you", button("Needs you,", contains: true), 10),
        ]
        var times: [String: TimeInterval] = [:]
        _ = wait(20) {
            for (name, query, _) in milestones where times[name] == nil && query.firstMatch.exists {
                times[name] = self.now - start
            }
            return times.count == milestones.count
        }
        for (name, _, limit) in milestones {
            let value = times[name]
            check(name, value.map { $0 < limit } ?? false,
                  value.map { String(format: "%.3fs (< %.1fs)", $0, limit) } ?? "not present after 20s")
        }
        let reachedHome = check("general_pill", wait(4) { self.hit(self.general) != nil })
        shot("home")
        guard reachedHome else { return }
        // Keep in-progress cold hydration in its own bucket, not in the idle budget.
        phase("home_initial_hydration")
        Thread.sleep(forTimeInterval: 5)
        phase("home_idle_10s")
        Thread.sleep(forTimeInterval: 10)
        phase("home_idle_60s")
        Thread.sleep(forTimeInterval: 60)
    }

    private func longThread() {
        phase("long_open")
        guard home(), let row = findRow(long) else {
            check("long_cached_open", false, "long thread row not found on Home")
            for name in ["long_rendered", "long_scroll", "work_fold", "done_error_stays", "done_retry_ui"] { check(name, nil) }
            return
        }
        let start = now
        row.tap()
        let tapTime = now - start
        print(String(format: "WATCH_UI long XCTest tap wall time %.3fs", tapTime))
        let appeared = wait(8) { self.latestAnswer.firstMatch.exists }
        time("long_cached_open", since: start, limit: 0.8, found: appeared)
        let work = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Worked' OR label == '2 tools'"))
        let rendered = wait(3) {
            self.latestAnswer.firstMatch.exists && self.clearsBars([work])
                && self.latestAnswer.firstMatch.frame.minY <= self.toolbarTop - 30
        }
        shot("long-thread")
        guard check("long_rendered", rendered, "newest multi-screen answer starts above the toolbar with its work fold, despite a later user reply") || hit(done) != nil else {
            for name in ["long_scroll", "work_fold", "done_error_stays", "done_retry_ui"] { check(name, nil) }
            return
        }
        drag(up: false)
        let earlier = reveal(text("Sample history step 09", contains: true), drags: 2, up: false) != nil
        let backToAnswer = reveal(work, drags: 3) != nil || hit(latestAnswer) != nil
        check("long_scroll", earlier && backToAnswer, "older reply and newest answer after opposite drags")
        for _ in 0..<3 where !clearsBars([work]) {
            // XCTest may call the fold hittable while Back or the navigation bar still intercepts taps.
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.52)).press(
                forDuration: 0.02, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.71)),
                withVelocity: .slow, thenHoldForDuration: 0.25)
        }
        if clearsBars([work]), let fold = hit(work) {
            fold.tap()
            check("work_fold", wait(3) { self.text("run_benchmarks").firstMatch.exists }, "expand the two tools")
            shot("work-fold")
        } else {
            check("work_fold", false, "no work fold near newest answer")
        }
        phase("thread_idle_12s")
        Thread.sleep(forTimeInterval: 12)
        phase("thread_idle_27s")
        Thread.sleep(forTimeInterval: 27)
        longActions()
        doneFlow()
    }

    private var toolbarTop: CGFloat {
        [hit(done), hit(reply)].compactMap { $0?.frame.minY }.min() ?? app.frame.maxY
    }

    private var approvalControls: [XCUIElementQuery] {
        [app.staticTexts.matching(identifier: "approval-heading").matching(label("DevAgent asks to run", contains: true)),
         button("Approve"), button("Deny")]
    }

    private var questionControls: [XCUIElementQuery] {
        [app.staticTexts.matching(identifier: "question-heading").matching(label("Which fixture should I use?")),
         button("Green fixture", contains: true)]
    }

    private func clearsBars(_ queries: [XCUIElementQuery]) -> Bool {
        let navigation = app.navigationBars.firstMatch
        let back = app.buttons["BackButton"].firstMatch
        guard navigation.exists, back.exists, let done = hit(done), let reply = hit(reply) else { return false }
        let upper = max(navigation.frame.maxY, back.frame.maxY)
        let lower = min(done.frame.minY, reply.frame.minY)
        return queries.allSatisfy {
            guard let item = hit($0) else { return false }
            return item.isEnabled && item.frame.minY >= upper && item.frame.maxY <= lower
        }
    }

    private func longActions() {
        // Add cards after the idle budgets: active threads are intentionally read more often.
        for (name, controls) in [("long_question", questionControls), ("long_approval", approvalControls)] {
            phase(name)
            control(name)
            let arrived = wait(7) { controls[1].firstMatch.exists }
            let reopened = arrived && open("Long architecture thread")
            check(name, reopened && clearsBars(controls), "heading and controls clear both bars after reopening 100 replies; no drag")
            shot(name.replacingOccurrences(of: "_", with: "-"))
            let failure = name + "_send_failure"
            guard reopened, let action = hit(controls[1]) else { check(failure, nil); continue }
            phase(failure)
            control("fault", ["action": true])
            action.tap()
            let error = text("Could not send your response. Try again.")
            let ok = button("OK")
            let shown = wait(5) { self.hit(error) != nil && self.hit(ok) != nil }
            if shown {
                // watchOS exposes alert text before the presentation animation has drawn it.
                Thread.sleep(forTimeInterval: 0.5)
                shot(failure.replacingOccurrences(of: "_", with: "-"))
            }
            hit(ok)?.tap()
            control("fault")
            check(failure, shown && clearsBars(controls), "error visible without a drag; action remains available after dismissal")
        }
    }

    private func doneFlow() {
        phase("done_500")
        guard let doneButton = hit(done) else {
            check("done_error_stays", false, "Done button not hittable")
            check("done_retry_ui", nil)
            return
        }
        control("fault", ["done": true])
        doneButton.tap()
        let error = text("Could not mark this thread done. Try again.")
        _ = wait(8) { error.firstMatch.exists || self.onHome(self.general) }
        check("done_error_stays", hit(error) != nil && !onHome(general), "error shown; thread stays open")
        shot("done-500")
        phase("done_recovery")
        control("fault", ["redirectDone": true])
        // An old build may have dismissed the thread after the 500. Reopen it and measure the retry anyway.
        // On watchOS this dialog can be exposed as a Button without an Alert ancestor.
        hit(button("OK"))?.tap()
        if onHome(general) { _ = open("Long architecture thread") }
        guard !onHome(general), let retry = hit(done) else {
            check("done_retry_ui", nil, "could not reopen the thread for retry")
            return
        }
        phase("done_retry")
        retry.tap()
        check("done_retry_ui", wait(8) { self.onHome(self.general) && !self.long.firstMatch.exists },
              "back on General, resolved row gone")
    }

    private func streaming() {
        phase("streaming")
        guard check("streaming_open", open("Live sample check")) else {
            check("streaming_reply", nil); check("streaming_agent_name", nil); return
        }
        let message = text("Checking sample results…", contains: true)
        check("streaming_reply", wait(6) { self.hit(message) != nil })
        check("streaming_agent_name", wait(5) { self.hit(self.text("DevAgent")) != nil }, "full name, not a Matrix ID")
        shot("streaming")
    }

    private func approval() {
        phase("approval_open")
        guard check("approval_open", open("Sample approval")) else {
            check("approval_clearance", nil); check("approval_settle", nil); return
        }
        let approve = button("Approve")
        _ = wait(4) { approve.firstMatch.exists }
        check("approval_clearance", clearsBars(approvalControls), "heading, Approve and Deny clear both bars on open")
        shot("approval")
        // Still measure the action on older layouts if a drag can expose Approve.
        guard let yes = hit(approve) ?? reveal(approve, drags: 3) else { check("approval_settle", nil); return }
        phase("approval_tap")
        let start = now
        yes.tap()
        let settled = wait(10) { self.text("Approved", contains: true).firstMatch.exists && !approve.firstMatch.exists }
        time("approval_settle", since: start, limit: 1.5, found: settled)
        guard settled else { return }
        shot("approved")
        phase("approval_tail")
        Thread.sleep(forTimeInterval: 2)
        phase("approved_idle_12s")
        Thread.sleep(forTimeInterval: 12)
    }

    private func question() {
        phase("question_open")
        guard check("question_open", open("Choose a sample")) else {
            check("question_clearance", nil); check("question_settle", nil); return
        }
        let option = button("Green fixture", contains: true)
        _ = wait(4) { option.firstMatch.exists }
        check("question_clearance", clearsBars(questionControls), "heading and first option clear both bars on open")
        guard let choice = reveal(option, drags: 3) else {
            check("question_settle", false, "no hittable Green fixture option")
            return
        }
        shot("question")
        phase("question_tap")
        let start = now
        choice.tap()
        let settled = wait(10) { !option.firstMatch.exists && self.text("Green fixture selected.").firstMatch.exists }
        time("question_settle", since: start, limit: 1.5, found: settled)
    }

    private func rooms() {
        phase("switch_ops")
        guard home() else { check("switch_ops", false, "could not return to General"); check("switch_general", nil); return }
        _ = reveal(talk, drags: 6, up: false)
        let live = button("Live sample check", contains: true)
        let wasPresent = live.firstMatch.exists || findRow(live) != nil
        _ = reveal(talk, drags: 6, up: false)
        guard let current = hit(general) else {
            check("switch_ops", false, "General room pill not hittable"); check("switch_general", nil); return
        }
        let ops = button("Ops")
        current.tap()
        _ = wait(5) { self.hit(ops) != nil }
        hit(ops)?.tap()
        let arrived = wait(10) { self.onHome(ops) && self.button("Ops sample topic", contains: true).firstMatch.exists
            && !self.text("Rooms").firstMatch.exists }
        guard check("switch_ops", arrived, "Ops pill and Ops row; picker dismissed") else {
            check("switch_general", nil); return
        }
        shot("ops")
        control("remote_resolve")
        phase("switch_general")
        hit(ops)?.tap()
        let destination = button("General", contains: true)
        _ = wait(5) { self.hit(destination) != nil }
        hit(destination)?.tap()
        let returned = check("switch_general", wait(10) { self.onHome(self.general) && self.talk.firstMatch.exists
            && !self.text("Rooms").firstMatch.exists }, "General pill and Talk, picker dismissed")
        let stableRow = button("Choose a sample", contains: true)
        check("switch_general_remote_resolve", wasPresent && returned && wait(5) {
            stableRow.firstMatch.exists && !live.firstMatch.exists
        }, "a General thread resolved by another client while in Ops is absent on return")
    }

    private func offline() {
        phase("offline_terminate")
        app.terminate()
        app.launchEnvironment = [:]  // restore the stored session; never inject fresh credentials on this launch
        control("fault", ["offline": true])
        phase("offline_relaunch")
        app.launch()
        let offlineOrEmpty = wait(12) {
            self.dismissNotificationPrompt()
            return self.text("No connection").firstMatch.exists || self.text("No joined rooms").firstMatch.exists
                || self.hit(self.talk)?.value as? String == "No connection"
        }
        check("offline_relaunch", offlineOrEmpty && !app.progressIndicators.allElementsBoundByIndex.contains { $0.isHittable },
              "explicit offline/empty copy, no stuck loading indicator")
        shot("offline")
    }

    func testWatchFlows() throws {
        try coldLaunch(control("config"))
        approval()
        question()
        streaming()
        longThread()
        rooms()
        offline()
        control("finish")
    }
}
