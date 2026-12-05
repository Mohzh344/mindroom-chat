import XCTest
import MindRoomWatchKit

final class NotificationSenderNameTests: XCTestCase {
    private let bridgeSender = "@bridge_11111111-2222-3333-4444-555555555555:example.org"
    private let agentSender = "@mindroom_helper:example.org"

    func testRoomMemberNameWinsOverPushNameAndTitle() {
        XCTAssertEqual(NotificationSenderName.resolve(
            sender: bridgeSender, memberDisplayName: " \nAlex \t",
            userInfo: ["sender": bridgeSender, "sender_display_name": "Taylor", "mindroom_plain": true],
            fallbackTitle: "Jordan"
        ), "Alex")
    }

    func testPushNameWinsOverTitleWhenSendersMatchAfterTrimming() {
        XCTAssertEqual(NotificationSenderName.resolve(
            sender: " \(bridgeSender)\n", memberDisplayName: "\n\t",
            userInfo: ["sender": "\t\(bridgeSender) ", "sender_display_name": " Alex \n", "mindroom_plain": true],
            fallbackTitle: "Jordan"
        ), "Alex")
    }

    func testPushNameDoesNotRequireASenderOrGatewayFlag() {
        XCTAssertEqual(NotificationSenderName.resolve(
            sender: agentSender, memberDisplayName: nil,
            userInfo: ["sender_display_name": "Quiet Helper"]
        ), "Quiet Helper")
    }

    func testGatewayTitleAcceptsTrueOrOne() {
        let flags: [Any] = [true, 1]
        for flag in flags {
            XCTAssertEqual(NotificationSenderName.resolve(
                sender: bridgeSender, memberDisplayName: nil,
                userInfo: ["sender": " \n", "sender_display_name": " \t", "mindroom_plain": flag],
                fallbackTitle: " \tAlex\n"
            ), "Alex", "flag: \(flag)")
        }
    }

    func testTitleIsIgnoredWithoutAValidGatewayFlag() {
        let flags: [Any?] = [nil, false, 0, 2, 1.5, "1", NSNull()]
        for flag in flags {
            var userInfo: [AnyHashable: Any] = [:]
            userInfo["mindroom_plain"] = flag
            XCTAssertEqual(NotificationSenderName.resolve(
                sender: agentSender, memberDisplayName: nil, userInfo: userInfo, fallbackTitle: "Quiet Helper"
            ), "Helper", "flag: \(String(describing: flag))")
        }
    }

    func testDifferentPushSenderDisqualifiesBothPushNameAndTitle() {
        XCTAssertEqual(NotificationSenderName.resolve(
            sender: agentSender, memberDisplayName: nil,
            userInfo: ["sender": bridgeSender, "sender_display_name": "Alex", "mindroom_plain": 1],
            fallbackTitle: "Alex"
        ), "Helper")
    }

    func testRawOrTruncatedMatrixIDIsNotADisplayTitle() {
        for title in [" \(agentSender)\n", "@mindroom_helper:examp", "@mindroom_helper", " \n"] {
            XCTAssertEqual(NotificationSenderName.resolve(
                sender: agentSender, memberDisplayName: nil,
                userInfo: ["mindroom_plain": 1], fallbackTitle: title
            ), "Helper", "title: \(title)")
        }
    }

    func testFallbackUsesLocalpartWithoutDroppingTheFirstLetterOfBareNames() {
        XCTAssertEqual(NotificationSenderName.fallbackDisplayName(for: "  \(bridgeSender)\n"),
                       "bridge_11111111-2222-3333-4444-555555555555")
        XCTAssertEqual(NotificationSenderName.fallbackDisplayName(for: agentSender), "Helper")
        XCTAssertEqual(NotificationSenderName.fallbackDisplayName(for: "alex:example.org"), "alex")
        XCTAssertEqual(NotificationSenderName.fallbackDisplayName(for: " @:example.org \n"), "@:example.org")
    }

    func testEmptySenderHasNoFallbackAndDoesNotMatchAPayloadWithASender() {
        XCTAssertEqual(NotificationSenderName.fallbackDisplayName(for: " \n"), "")
        XCTAssertEqual(NotificationSenderName.resolve(
            sender: "", memberDisplayName: nil, userInfo: [:]
        ), "")
        XCTAssertEqual(NotificationSenderName.resolve(
            sender: " \n", memberDisplayName: nil,
            userInfo: ["sender": bridgeSender, "sender_display_name": "Alex", "mindroom_plain": true],
            fallbackTitle: "Alex"
        ), "")
    }
}
