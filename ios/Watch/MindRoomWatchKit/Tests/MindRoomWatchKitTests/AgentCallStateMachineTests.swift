import XCTest
@testable import MindRoomWatchKit

final class AgentCallStateMachineTests: XCTestCase {
    func testHandshakeIsRequiredAndReportsConnectedOnlyOnce() {
        var call = AgentCallStateMachine()
        XCTAssertEqual(call.phase, .idle)
        XCTAssertFalse(call.receive(.ready(callId: "stale", agentDisplayName: "Old")))
        call.start(agentDisplayName: "Dev (preview)")
        XCTAssertEqual(call.phase, .starting)
        XCTAssertEqual(call.agentDisplayName, "Dev (preview)")
        call.setMuted(true)
        XCTAssertTrue(call.muted)
        XCTAssertFalse(call.receive(.state(.speaking)))
        XCTAssertEqual(call.phase, .starting)
        XCTAssertTrue(call.receive(.ready(callId: "c1", agentDisplayName: "Dev")))
        XCTAssertEqual(call.callId, "c1")
        XCTAssertEqual(call.agentDisplayName, "Dev")
        XCTAssertEqual(call.phase, .active(.connecting))
        XCTAssertFalse(call.receive(.ready(callId: "other", agentDisplayName: "Other")))
        call.start(agentDisplayName: "Other")
        XCTAssertEqual(call.callId, "c1")
        call.receive(.state(.listening))
        XCTAssertEqual(call.phase, .active(.listening))
        call.receive(.state(.thinking))
        XCTAssertEqual(call.phase, .active(.thinking))
        call.receive(.state(.speaking))
        XCTAssertEqual(call.phase, .active(.speaking))
    }

    func testKeepsFinalRatherThanPartialTranscript() {
        var call = activeCall()
        let final = CallTranscript(role: .user, text: "Hello", isFinal: true)
        call.receive(.transcript(final))
        call.receive(.transcript(CallTranscript(role: .assistant, text: "Hel", isFinal: false)))
        XCTAssertEqual(call.lastTranscript, final)
    }

    func testRecoverableErrorPreservesTranscriptUntilSpeaking() {
        var call = activeCall()
        call.receive(.state(.listening))
        let final = CallTranscript(role: .user, text: "Hello", isFinal: true)
        call.receive(.transcript(final))
        call.receive(.error(code: "warning", message: "Try again.", fatal: false))
        XCTAssertEqual(call.phase, .active(.listening))
        XCTAssertEqual(call.notice, "Try again.")
        XCTAssertEqual(call.lastTranscript, final)

        call.receive(.state(.thinking))
        XCTAssertEqual(call.notice, "Try again.")
        call.receive(.state(.speaking))
        XCTAssertNil(call.notice)
        XCTAssertEqual(call.lastTranscript, final)
    }

    func testAssistantTranscriptClearsNoticeEvenWhenPartial() {
        var call = activeCall()
        call.receive(.error(code: "warning", message: "Try again.", fatal: false))
        let final = CallTranscript(role: .user, text: "Hello", isFinal: true)
        call.receive(.transcript(final))
        XCTAssertEqual(call.notice, "Try again.")

        call.receive(.transcript(CallTranscript(role: .assistant, text: "Hi", isFinal: false)))
        XCTAssertNil(call.notice)
        XCTAssertEqual(call.lastTranscript, final)
    }

    func testRecoverableErrorCanShowDuringStartButNotDuringHangup() {
        var call = AgentCallStateMachine()
        let warning = CallServerMessage.error(code: "warning", message: "Try again.", fatal: false)
        call.receive(warning)
        XCTAssertNil(call.notice)
        call.start(agentDisplayName: "Dev")
        call.receive(warning)
        XCTAssertEqual(call.phase, .starting)
        XCTAssertEqual(call.notice, "Try again.")

        call.receive(.ready(callId: "c1", agentDisplayName: "Dev"))
        XCTAssertEqual(call.notice, "Try again.")
        call.beginEnding()
        XCTAssertNil(call.notice)
        call.receive(warning)
        XCTAssertNil(call.notice)
    }

    func testOutputSegmentEventsDoNotChangeCallState() {
        var call = activeCall()
        call.receive(.state(.speaking))
        let before = call
        call.receive(.outputSegment(segmentId: 4, event: .start))
        call.receive(.outputSegment(segmentId: 4, event: .flush))
        call.receive(.clearOutput(segmentId: 4))
        XCTAssertEqual(call, before)
    }

    func testFinalEndedKeepsWritebackAndCannotBeOverwrittenByDisconnect() {
        var call = activeCall()
        call.receive(.transcript(CallTranscript(role: .user, text: "Hello", isFinal: true)))
        call.setMuted(true)
        call.beginEnding()
        call.receive(.state(.listening))
        XCTAssertEqual(call.phase, .ending)
        call.receive(.ended(reason: "hangup", willWriteback: true))
        XCTAssertEqual(call.phase, .ended(reason: "hangup", willWriteback: true))
        call.fail("Connection closed")
        XCTAssertEqual(call.phase, .ended(reason: "hangup", willWriteback: true))
        call.start(agentDisplayName: "Dev")
        XCTAssertEqual(call.phase, .starting)
        XCTAssertNil(call.callId)
        XCTAssertNil(call.lastTranscript)
        XCTAssertFalse(call.muted)
    }

    func testOnlyFatalServerErrorChangesPhase() {
        var call = activeCall()
        call.receive(.error(code: "warning", message: "Recoverable", fatal: false))
        XCTAssertEqual(call.phase, .active(.connecting))
        call.receive(.error(code: "provider_error", message: "Unavailable", fatal: true))
        XCTAssertEqual(call.phase, .failed("Unavailable"))
        XCTAssertNil(call.notice)
        call.receive(.ended(reason: "error", willWriteback: false))
        XCTAssertEqual(call.phase, .failed("Unavailable"))
        call.reset()
        XCTAssertEqual(call.phase, .idle)
    }

    private func activeCall() -> AgentCallStateMachine {
        var call = AgentCallStateMachine()
        call.start(agentDisplayName: "Dev")
        call.receive(.ready(callId: "c1", agentDisplayName: "Dev"))
        return call
    }
}
