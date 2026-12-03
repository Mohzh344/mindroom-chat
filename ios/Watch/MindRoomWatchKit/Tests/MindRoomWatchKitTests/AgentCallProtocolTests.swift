import Foundation
import XCTest
@testable import MindRoomWatchKit

final class AgentCallProtocolTests: XCTestCase {
    func testDiscoveryDecodesBackendAgentFields() throws {
        let wire = #"""
        {"calls_enabled":true,"agents":[
          {"agent_name":"dev","user_id":"@mindroom_dev:example.org","display_name":"Dev","voice_available":true,"busy":false},
          {"agent_name":"ops","user_id":"@mindroom_ops:example.org","display_name":"Ops","voice_available":true,"busy":true},
          {"agent_name":"ops2","user_id":"@mindroom_ops2:example.org","display_name":"Ops 2","voice_available":false,"busy":false}
        ]}
        """#
        let response = try JSONDecoder().decode(CallAgentsResponse.self, from: Data(wire.utf8))
        XCTAssertEqual(response, CallAgentsResponse(callsEnabled: true, agents: [
            CallAgent(agentName: "dev", userId: "@mindroom_dev:example.org", displayName: "Dev", voiceAvailable: true, busy: false),
            CallAgent(agentName: "ops", userId: "@mindroom_ops:example.org", displayName: "Ops", voiceAvailable: true, busy: true),
            CallAgent(agentName: "ops2", userId: "@mindroom_ops2:example.org", displayName: "Ops 2", voiceAvailable: false, busy: false),
        ]))
        XCTAssertEqual(response.agents.first?.id, "@mindroom_dev:example.org")
        let disabled = Data(#"{"calls_enabled":false,"agents":[]}"#.utf8)
        XCTAssertEqual(try JSONDecoder().decode(CallAgentsResponse.self, from: disabled),
                       CallAgentsResponse(callsEnabled: false, agents: []))
    }

    func testEncodesAllClientControlMessages() throws {
        try assertWire(.start(threadId: nil),
                       #"{"type":"start","version":1,"sample_rate":16000,"channels":1,"frame_ms":20,"thread_id":null}"#)
        try assertWire(.start(threadId: "$abc/def"),
                       #"{"type":"start","version":1,"sample_rate":16000,"channels":1,"frame_ms":20,"thread_id":"$abc/def"}"#)
        try assertWire(.mute(muted: true), #"{"type":"mute","muted":true}"#)
        try assertWire(.mute(muted: false), #"{"type":"mute","muted":false}"#)
        try assertWire(.playout(segmentId: 5, event: .started, playedSamples: 0),
                       #"{"type":"playout","segment_id":5,"event":"started","played_samples":0}"#)
        try assertWire(.playout(segmentId: 5, event: .progressed, playedSamples: 320),
                       #"{"type":"playout","segment_id":5,"event":"progressed","played_samples":320}"#)
        try assertWire(.playout(segmentId: 5, event: .finished, playedSamples: 640),
                       #"{"type":"playout","segment_id":5,"event":"finished","played_samples":640}"#)
        try assertWire(.playout(segmentId: 6, event: .interrupted, playedSamples: 123),
                       #"{"type":"playout","segment_id":6,"event":"interrupted","played_samples":123}"#)
        try assertWire(.end(), #"{"type":"end","reason":"hangup"}"#)
        XCTAssertEqual(CallAudioFormat.frameSamples, 320)
        XCTAssertEqual(CallAudioFormat.frameBytes, 640)
    }

    func testDecodesAllServerControlMessages() throws {
        XCTAssertEqual(try decode(#"{"type":"ready","version":1,"call_id":"c1","sample_rate":16000,"channels":1,"frame_ms":20,"agent_display_name":"Dev"}"#),
                       .ready(callId: "c1", agentDisplayName: "Dev"))
        let turns: [AgentCallTurnState] = [.connecting, .listening, .thinking, .speaking]
        for turn in turns {
            XCTAssertEqual(try decode(#"{"type":"state","state":"\#(turn.rawValue)"}"#), .state(turn))
        }
        XCTAssertEqual(try decode(#"{"type":"transcript","role":"user","text":"Hi","final":false}"#),
                       .transcript(CallTranscript(role: .user, text: "Hi", isFinal: false)))
        XCTAssertEqual(try decode(#"{"type":"transcript","role":"assistant","text":"Hello","final":true}"#),
                       .transcript(CallTranscript(role: .assistant, text: "Hello", isFinal: true)))
        XCTAssertEqual(try decode(#"{"type":"output_segment","segment_id":5,"event":"start"}"#),
                       .outputSegment(segmentId: 5, event: .start))
        XCTAssertEqual(try decode(#"{"type":"output_segment","segment_id":5,"event":"flush"}"#),
                       .outputSegment(segmentId: 5, event: .flush))
        XCTAssertEqual(try decode(#"{"type":"clear_output","segment_id":5}"#), .clearOutput(segmentId: 5))
        XCTAssertEqual(try decode(#"{"type":"error","code":"provider_error","message":"Unavailable","fatal":true}"#),
                       .error(code: "provider_error", message: "Unavailable", fatal: true))
        XCTAssertEqual(try decode(#"{"type":"ended","reason":"hangup","will_writeback":true}"#),
                       .ended(reason: "hangup", willWriteback: true))
    }

    func testRejectsIncompatibleReadyAndMalformedControlFrames() {
        let ready = #"{"type":"ready","version":1,"call_id":"c1","sample_rate":16000,"channels":1,"frame_ms":20,"agent_display_name":"Dev"}"#
        for (key, badValue) in [(#""version":1"#, #""version":2"#), (#""sample_rate":16000"#, #""sample_rate":24000"#),
                                (#""channels":1"#, #""channels":2"#), (#""frame_ms":20"#, #""frame_ms":40"#)] {
            XCTAssertThrowsError(try decode(ready.replacingOccurrences(of: key, with: badValue)), badValue)
        }
        for wire in [#"{"type":"state","state":"unknown"}"#, #"{"type":"clear_output","segment_id":"5"}"#,
                     #"{"type":"transcript","role":"user","text":"Hi","final":1}"#, #"{"type":"unknown"}"#,
                     #"{"type":"ended","reason":"hangup"}"#] {
            XCTAssertThrowsError(try decode(wire), wire)
        }
    }

    func testAuthorizationRejectionOnlyRetriesBeforeReadyAndOnlyOnce() {
        XCTAssertEqual(CallAuthorizationRejection(httpStatus: 401, closeCode: 0, receivedReady: false, retryAvailable: true),
                       .invalidateAndRetry)
        XCTAssertEqual(CallAuthorizationRejection(httpStatus: 101, closeCode: 4401, receivedReady: false, retryAvailable: true),
                       .invalidateAndRetry)
        XCTAssertEqual(CallAuthorizationRejection(httpStatus: nil, closeCode: 4401, receivedReady: true, retryAvailable: true),
                       .invalidate)
        XCTAssertEqual(CallAuthorizationRejection(httpStatus: 401, closeCode: 0, receivedReady: false, retryAvailable: false),
                       .invalidate)
        XCTAssertNil(CallAuthorizationRejection(httpStatus: 403, closeCode: 0, receivedReady: false, retryAvailable: true))
        XCTAssertNil(CallAuthorizationRejection(httpStatus: 101, closeCode: 1008, receivedReady: true, retryAvailable: true))
    }

    func testBuildsActualAPIURLsAndEscapesIDsAsOnePathComponent() {
        let room = "!room:matrix.example"
        let agent = "@mindroom_dev:matrix.example"
        let origin = "https://api.example"
        let calls = "api/calls/v1/rooms/%21room%3Amatrix.example/agents"
        XCTAssertEqual(CallURLs.agentsURL(origin: origin, roomId: room)?.absoluteString, "\(origin)/\(calls)")
        XCTAssertEqual(CallURLs.webSocketURL(origin: origin, roomId: room, agentUserId: agent)?.absoluteString,
                       "wss://api.example/\(calls)/%40mindroom_dev%3Amatrix.example")
        XCTAssertEqual(CallURLs.webSocketURL(origin: "http://192.168.0.4:8765/", roomId: "!r/%2F?#", agentUserId: "@a/b:c#d")?.absoluteString,
                       "ws://192.168.0.4:8765/api/calls/v1/rooms/%21r%2F%252F%3F%23/agents/%40a%2Fb%3Ac%23d")
        XCTAssertEqual(CallURLs.clientSessionsURL(origin: origin)?.absoluteString, "https://api.example/api/client-sessions")
        XCTAssertEqual(CallURLs.openIdTokenURL(homeserver: "https://matrix.example/proxy/", userId: "@me:matrix.example")?.absoluteString,
                       "https://matrix.example/proxy/_matrix/client/v3/user/%40me%3Amatrix.example/openid/request_token")
        XCTAssertEqual(CallURLs.versionsURL(homeserver: "https://matrix.example/")?.absoluteString,
                       "https://matrix.example/_matrix/client/versions")
        XCTAssertNil(CallURLs.agentsURL(origin: "https://api.example/path", roomId: room))
        XCTAssertNil(CallURLs.agentsURL(origin: origin, roomId: ".."))
        XCTAssertNil(CallURLs.versionsURL(homeserver: "https://matrix.example/?q=1"))
    }

    private func decode(_ wire: String) throws -> CallServerMessage {
        try JSONDecoder().decode(CallServerMessage.self, from: Data(wire.utf8))
    }

    private func assertWire(_ message: CallClientMessage, _ expected: String,
                            file: StaticString = #filePath, line: UInt = #line) throws {
        func canonical(_ text: String) throws -> Data {
            let object = try JSONSerialization.jsonObject(with: Data(text.utf8))
            return try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
        }
        XCTAssertEqual(try canonical(message.encodedText()), try canonical(expected), file: file, line: line)
    }
}
