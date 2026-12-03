import Foundation
import XCTest
@testable import MindRoomWatchKit

final class MatrixDeviceRevalidationTests: XCTestCase {
    private static let whoAmI = #"{"user_id":"@me:matrix.example","device_id":"WATCH"}"#

    func testUnauthorizedWhoAmIRevokesTheDevice() async {
        let result = await MatrixDeviceRevalidation.probe(homeserver: "https://matrix.example/proxy/",
                                                          accessToken: "watch-token") { request in
            XCTAssertEqual(request.url?.absoluteString, "https://matrix.example/proxy/_matrix/client/v3/account/whoami")
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer watch-token")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Cache-Control"), "no-cache, no-store")
            XCTAssertFalse(request.httpShouldHandleCookies)
            return try Self.response(to: request, status: 401)
        }
        XCTAssertEqual(result, .authRevoked)
    }

    func testExplicitUnknownTokenRevokesOnAnAuthError() async {
        let result = await MatrixDeviceRevalidation.probe(homeserver: "https://matrix.example",
                                                          accessToken: "watch-token") { request in
            try Self.response(to: request, status: 403, body: #"{"errcode":"M_UNKNOWN_TOKEN","soft_logout":true}"#)
        }
        XCTAssertEqual(result, .authRevoked)
    }

    func testNonAuthErrorsAndInvalidSuccessBodiesAreInconclusive() async {
        for (status, body) in [
            (200, "<html>Network login required</html>"),
            (302, ""),
            (403, #"{"errcode":"M_FORBIDDEN"}"#),
            (429, #"{"errcode":"M_LIMIT_EXCEEDED"}"#),
            (503, #"{"errcode":"M_UNKNOWN_TOKEN"}"#),
        ] {
            let result = await MatrixDeviceRevalidation.probe(homeserver: "https://matrix.example",
                                                              accessToken: "watch-token") { request in
                try Self.response(to: request, status: status, body: body)
            }
            XCTAssertEqual(result, .inconclusive, "HTTP \(status)")
        }
    }

    func testSuccessfulWhoAmIResetsTheConsecutiveFailureCount() async {
        let probe = ScriptedProbe([.offline, .http(503), .http(200, Self.whoAmI), .offline, .http(503), .http(401)])
        let reason = await Self.watch(probe)
        let checks = await probe.checks
        XCTAssertEqual(reason, .authRevoked)
        XCTAssertEqual(checks, 6, "The two outages were separated by a successful verification")
    }

    func testThreeConsecutiveInconclusiveProbesStopTheCallWithoutRevoking() async {
        let probe = ScriptedProbe([.offline, .http(503), .http(429), .http(401)])
        let reason = await Self.watch(probe)
        let checks = await probe.checks
        XCTAssertEqual(reason, .verificationUnavailable)
        XCTAssertEqual(checks, 3)
    }

    func testUnauthorizedStopsPollingImmediately() async {
        let probe = ScriptedProbe([.http(401)])
        let reason = await Self.watch(probe)
        let checks = await probe.checks
        XCTAssertEqual(reason, .authRevoked)
        XCTAssertEqual(checks, 1)
    }

    func testForegroundCancellationDropsALateReplyAndTheNextWatcherStartsFresh() async {
        let started = expectation(description: "third whoami started")
        let probe = ScriptedProbe([.offline, .http(503), .offline, .http(503), .http(401)])
        let watcher = Task {
            await MatrixDeviceRevalidation.watch(homeserver: "https://matrix.example", accessToken: "watch-token",
                                                interval: .zero) { request in
                if await probe.checks < 2 { return try await probe.load(request) }
                started.fulfill()
                // Simulate a load that returns a definitive auth error even after cancellation.
                try? await Task.sleep(for: .seconds(30))
                return try Self.response(to: request, status: 401)
            }
        }
        await fulfillment(of: [started], timeout: 1)
        watcher.cancel()
        let canceled = await watcher.value
        XCTAssertNil(canceled)

        let reason = await Self.watch(probe)
        let checks = await probe.checks
        XCTAssertEqual(reason, .authRevoked)
        XCTAssertEqual(checks, 5, "The new watcher does not inherit the canceled watcher's failures")
    }

    private static func watch(_ probe: ScriptedProbe) async -> MatrixDeviceRevalidation.StopReason? {
        await MatrixDeviceRevalidation.watch(homeserver: "https://matrix.example", accessToken: "watch-token",
                                            interval: .zero) { request in
            try await probe.load(request)
        }
    }

    private enum Reply: Sendable {
        case offline
        case http(Int, String = "")
    }

    private actor ScriptedProbe {
        private let replies: [Reply]
        private(set) var checks = 0

        init(_ replies: [Reply]) { self.replies = replies }

        func load(_ request: URLRequest) throws -> (Data, URLResponse) {
            checks += 1
            guard checks <= replies.count else {
                XCTFail("Unexpected whoami request")
                return try response(to: request, status: 401)
            }
            switch replies[checks - 1] {
            case .offline: throw URLError(.notConnectedToInternet)
            case let .http(status, body): return try response(to: request, status: status, body: body)
            }
        }
    }

    private static func response(to request: URLRequest, status: Int, body: String = "") throws -> (Data, URLResponse) {
        let url = try XCTUnwrap(request.url)
        let response = try XCTUnwrap(HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil))
        return (Data(body.utf8), response)
    }
}
