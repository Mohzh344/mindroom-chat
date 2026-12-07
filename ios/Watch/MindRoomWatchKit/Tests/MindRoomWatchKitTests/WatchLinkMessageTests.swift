import XCTest
@testable import MindRoomWatchKit

final class WatchLinkMessageTests: XCTestCase {
    private let credentials: [String: Any] = [
        "v": 1, "kind": "credentials", "homeserverUrl": "https://mindroom.chat", "userId": "@bas:mindroom.chat",
        "loginToken": "tok", "expiresAt": 1_794_675_935_927.0,
    ]

    func testFieldlessCredentialsRoundTripWithoutServerConfig() throws {
        let message = try XCTUnwrap(WatchLinkMessage(dictionary: credentials))
        guard case let .credentials(url, user, token, expires, config) = message else { return XCTFail("\(message)") }
        XCTAssertEqual(url.absoluteString, "https://mindroom.chat")
        XCTAssertEqual(user, "@bas:mindroom.chat")
        XCTAssertEqual(token, "tok")
        XCTAssertEqual(expires.timeIntervalSince1970, 1_794_675_935.927, accuracy: 0.001)
        XCTAssertNil(config)
        XCTAssertNil(message.dictionary["defaultApiUrl"])
        XCTAssertNil(message.dictionary["trustedApiOrigins"])
        XCTAssertEqual(WatchLinkMessage(dictionary: message.dictionary), message)
    }

    func testCredentialsRoundTripWithInitialPolicy() throws {
        let policies: [(String?, [String]?)] = [
            ("https://api.example", nil), (nil, []), ("https://api.example", ["https://agent.example"]),
        ]
        for (defaultApiUrl, trustedApiOrigins) in policies {
            var wire = credentials
            wire["defaultApiUrl"] = defaultApiUrl
            wire["trustedApiOrigins"] = trustedApiOrigins
            let message = try XCTUnwrap(WatchLinkMessage(dictionary: wire))
            guard case let .credentials(_, _, _, _, config) = message else { return XCTFail("\(message)") }
            XCTAssertEqual(config, WatchServerConfig(userId: "@bas:mindroom.chat", defaultApiUrl: defaultApiUrl,
                                                     trustedApiOrigins: trustedApiOrigins))
            XCTAssertEqual(message.dictionary["defaultApiUrl"] as? String, defaultApiUrl)
            XCTAssertEqual(message.dictionary["trustedApiOrigins"] as? [String], trustedApiOrigins)
            XCTAssertEqual(WatchLinkMessage(dictionary: message.dictionary), message)
        }
    }

    func testSignedInAndSignOut() {
        let signedIn = WatchLinkMessage.signedIn(userId: "@bas:x", deviceId: "WATCH", deviceKey: "ed25519key")
        XCTAssertEqual(WatchLinkMessage(dictionary: signedIn.dictionary), signedIn)
        // The iPhone verifies only a device whose key the watch named.
        XCTAssertNil(WatchLinkMessage(dictionary: ["v": 1, "kind": "signedIn", "userId": "@bas:x", "deviceId": "WATCH"]))
        XCTAssertEqual(WatchLinkMessage(dictionary: ["v": 1, "kind": "signOut"]), .signOut)
    }

    func testSecretsBundle() {
        let message = WatchLinkMessage.secrets(userId: "@bas:x", bundle: #"{"cross_signing":{}}"#)
        XCTAssertEqual(WatchLinkMessage(dictionary: message.dictionary), message)
        XCTAssertNil(WatchLinkMessage(dictionary: ["v": 1, "kind": "secrets", "userId": "@bas:x"]))
        XCTAssertNil(WatchLinkMessage(dictionary: ["v": 1, "kind": "secrets", "userId": "bas", "bundle": "{}"]))
    }

    func testServerConfigRoundTrip() {
        let message = WatchLinkMessage.serverConfig(userId: "@bas:x", defaultApiUrl: "https://api.example",
                                                   trustedApiOrigins: ["https://api.example", "http://10.0.0.2"])
        XCTAssertEqual(message.dictionary["defaultApiUrl"] as? String, "https://api.example")
        XCTAssertEqual(message.dictionary["trustedApiOrigins"] as? [String], ["https://api.example", "http://10.0.0.2"])
        XCTAssertEqual(WatchLinkMessage(dictionary: message.dictionary), message)
    }

    func testServerConfigOptionalFieldsAndEmptyAllowlist() {
        let absent = WatchLinkMessage.serverConfig(userId: "@bas:x", defaultApiUrl: nil, trustedApiOrigins: nil)
        let empty = WatchLinkMessage.serverConfig(userId: "@bas:x", defaultApiUrl: nil, trustedApiOrigins: [])
        XCTAssertNil(absent.dictionary["defaultApiUrl"])
        XCTAssertNil(absent.dictionary["trustedApiOrigins"])
        XCTAssertEqual(empty.dictionary["trustedApiOrigins"] as? [String], [])
        XCTAssertEqual(WatchLinkMessage(dictionary: absent.dictionary), absent)
        XCTAssertEqual(WatchLinkMessage(dictionary: empty.dictionary), empty)
    }

    func testPersistedServerConfigDistinguishesNoAllowlistFromEmptyAllowlist() throws {
        for origins in [nil, []] as [[String]?] {
            let config = WatchServerConfig(userId: "@bas:x", defaultApiUrl: nil, trustedApiOrigins: origins)
            let data = try JSONEncoder().encode(config)
            XCTAssertEqual(try JSONDecoder().decode(WatchServerConfig.self, from: data), config)
        }
    }

    func testRejectsMalformedPolicyInBothMessageKinds() {
        let serverConfig: [String: Any] = ["v": 1, "kind": "serverConfig", "userId": "@bas:x"]
        let invalidFields: [(String, Any)] = [
            ("userId", "bas"), ("defaultApiUrl", 3), ("trustedApiOrigins", ["https://api.example", 3] as [Any]),
        ]
        for valid in [serverConfig, credentials] {
            for (key, value) in invalidFields {
                var invalid = valid
                invalid[key] = value
                XCTAssertNil(WatchLinkMessage(dictionary: invalid), "\(invalid)")
            }
        }
    }

    func testRejectsMalformedMessages() {
        var wrongVersion = credentials; wrongVersion["v"] = 2
        var noToken = credentials; noToken.removeValue(forKey: "loginToken")
        var badUser = credentials; badUser["userId"] = "bas"
        var badUrl = credentials; badUrl["homeserverUrl"] = "not a url"
        XCTAssertNil(WatchLinkMessage(dictionary: wrongVersion))
        XCTAssertNil(WatchLinkMessage(dictionary: noToken))
        XCTAssertNil(WatchLinkMessage(dictionary: badUser))
        XCTAssertNil(WatchLinkMessage(dictionary: badUrl))
        XCTAssertNil(WatchLinkMessage(dictionary: ["v": 1, "kind": "other"]))
    }

    func testPastExpiryStillParses() {
        var old = credentials; old["expiresAt"] = 0.0
        XCTAssertNotNil(WatchLinkMessage(dictionary: old))
    }
}
