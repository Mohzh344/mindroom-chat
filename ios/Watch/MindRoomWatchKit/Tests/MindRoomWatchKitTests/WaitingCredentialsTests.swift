import XCTest
@testable import MindRoomWatchKit

final class WaitingCredentialsTests: XCTestCase {
    private func credentials(_ token: String, serverConfig: WatchServerConfig? = nil) -> WatchLinkMessage {
        .credentials(homeserverUrl: URL(string: "https://matrix.example")!, userId: "@bas:matrix.example",
                     loginToken: token, expiresAt: Date(timeIntervalSince1970: 2_000_000_000), serverConfig: serverConfig)
    }

    func testWaitUntilTheAppIsInFront() {
        var waiting = WaitingCredentials()
        waiting.received(credentials("a"))
        XCTAssertNil(waiting.take(inFront: false))
        XCTAssertEqual(waiting.take(inFront: true)?.message, credentials("a"))
        XCTAssertNil(waiting.take(inFront: true))
    }

    func testTheNewestReplaceWhatWaited() {
        var waiting = WaitingCredentials()
        waiting.received(credentials("a"))
        waiting.received(credentials("b"))
        XCTAssertEqual(waiting.take(inFront: true)?.message, credentials("b"))
        XCTAssertNil(waiting.take(inFront: true))
    }

    func testASignInTheNetworkFailedWaitsAgain() throws {
        var waiting = WaitingCredentials()
        waiting.received(credentials("a"))
        let pending = try XCTUnwrap(waiting.take(inFront: true))
        XCTAssertEqual(pending.message, credentials("a"))
        waiting.notSent(pending)
        XCTAssertEqual(waiting.take(inFront: true)?.message, credentials("a"))
    }

    func testAFailedSignInDoesNotReplaceNewerCredentials() throws {
        var waiting = WaitingCredentials()
        waiting.received(credentials("a"))
        let pending = try XCTUnwrap(waiting.take(inFront: true))
        XCTAssertEqual(pending.message, credentials("a"))
        waiting.received(credentials("b"))
        waiting.notSent(pending)
        XCTAssertEqual(waiting.take(inFront: true)?.message, credentials("b"))
    }

    func testForgetsThem() {
        var waiting = WaitingCredentials()
        waiting.received(credentials("a"))
        waiting.clear()
        XCTAssertNil(waiting.take(inFront: true))
    }

    func testForegroundSignInHasThePolicyFromTheCredentialsImmediately() throws {
        var waiting = WaitingCredentials()
        let config = WatchServerConfig(userId: "@bas:matrix.example", defaultApiUrl: nil, trustedApiOrigins: [])
        let message = try XCTUnwrap(WatchLinkMessage(dictionary: credentials("a", serverConfig: config).dictionary))
        waiting.received(message)
        let pending = try XCTUnwrap(waiting.take(inFront: true))
        XCTAssertEqual(pending.serverConfig, config)
    }

    func testStagingConfirmedNoAllowlistPreservesItWithFieldlessCredentials() throws {
        var waiting = WaitingCredentials()
        let message = try XCTUnwrap(WatchLinkMessage(dictionary: credentials("a").dictionary))
        waiting.received(message)
        let config = WatchServerConfig(userId: "@bas:matrix.example", defaultApiUrl: nil, trustedApiOrigins: nil)
        XCTAssertTrue(waiting.stageServerConfig(config, now: Date(timeIntervalSince1970: 1_900_000_000)))
        let pending = try XCTUnwrap(waiting.take(inFront: true))
        XCTAssertEqual(pending.message, message)
        XCTAssertEqual(pending.serverConfig, config)
    }

    func testOnlyMatchingUnexpiredCredentialsCanReplaceTheInitialConfig() throws {
        var waiting = WaitingCredentials()
        let initial = WatchServerConfig(userId: "@bas:matrix.example", defaultApiUrl: nil, trustedApiOrigins: [])
        let config = WatchServerConfig(userId: "@bas:matrix.example", defaultApiUrl: "https://api.example",
                                      trustedApiOrigins: ["https://api.example"])
        let foreign = WatchServerConfig(userId: "@other:matrix.example", defaultApiUrl: "https://other.example",
                                       trustedApiOrigins: nil)
        let now = Date(timeIntervalSince1970: 1_900_000_000)
        XCTAssertFalse(waiting.stageServerConfig(config, now: now))
        waiting.received(credentials("a", serverConfig: initial))
        XCTAssertFalse(waiting.stageServerConfig(foreign, now: now))
        XCTAssertFalse(waiting.stageServerConfig(config, now: Date(timeIntervalSince1970: 2_000_000_000)))
        XCTAssertTrue(waiting.stageServerConfig(config, now: now))
        XCTAssertFalse(waiting.stageServerConfig(foreign, now: now))
        XCTAssertNil(waiting.take(inFront: false))
        let pending = try XCTUnwrap(waiting.take(inFront: true))
        XCTAssertEqual(pending.serverConfig, config)
        waiting.notSent(pending)
        XCTAssertEqual(waiting.take(inFront: true)?.serverConfig, config)
    }

    func testReplacingOrClearingCredentialsDropsStagedConfig() throws {
        var waiting = WaitingCredentials()
        let config = WatchServerConfig(userId: "@bas:matrix.example", defaultApiUrl: nil, trustedApiOrigins: [])
        let now = Date(timeIntervalSince1970: 1_900_000_000)
        waiting.received(credentials("a"))
        XCTAssertTrue(waiting.stageServerConfig(config, now: now))
        waiting.received(credentials("b"))
        let replacement = try XCTUnwrap(waiting.take(inFront: true))
        XCTAssertEqual(replacement.message, credentials("b"))
        XCTAssertNil(replacement.serverConfig)
        waiting.received(credentials("c"))
        XCTAssertTrue(waiting.stageServerConfig(config, now: now))
        waiting.clear()
        XCTAssertNil(waiting.take(inFront: true))
        XCTAssertFalse(waiting.stageServerConfig(config, now: now))
    }
}
