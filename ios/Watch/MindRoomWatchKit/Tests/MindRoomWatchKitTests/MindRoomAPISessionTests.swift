import Foundation
import XCTest
@testable import MindRoomWatchKit

final class MindRoomAPISessionTests: XCTestCase {
    private let credentials = MindRoomAPISession.Credentials(userId: "@caller:matrix.example",
                                                             homeserverUrl: "https://matrix.example", accessToken: "matrix-token")
    private let server = ResolvedCallServer(origin: "https://calls.example", requiresAudienceBinding: false)
    private let roomID = "!room:matrix.example"
    private let agentID = "@atlas:matrix.example"

    func testAgingDiscoverySessionIsReusedForDiscoveryButNeverForACall() async throws {
        let transport = Transport()
        let api = api(using: transport)
        _ = try await api.fetchCallAgents(server: server, roomId: roomID, matrix: credentials)
        let first = try await api.mintCallSession(server: server, roomId: roomID, agentUserId: agentID, matrix: credentials)
        let second = try await api.mintCallSession(server: server, roomId: roomID, agentUserId: agentID, matrix: credentials)
        XCTAssertEqual(first.request.url?.scheme, "wss")
        XCTAssertEqual(first.request.allHTTPHeaderFields, ["Authorization": "Bearer token-2"])
        XCTAssertEqual(second.request.allHTTPHeaderFields, ["Authorization": "Bearer token-3"])
        await api.revokeCallSession(first)
        _ = try await api.fetchCallAgents(server: server, roomId: roomID, matrix: credentials)
        let beforeSignOut = await transport.snapshot()
        XCTAssertEqual(beforeSignOut.discovery, ["Bearer token-1", "Bearer token-1"])
        XCTAssertEqual(beforeSignOut.deleted, ["Bearer token-2"])
        await api.revoke()
        let afterSignOut = await transport.snapshot()
        XCTAssertEqual(afterSignOut.deleted.sorted(), ["Bearer token-1", "Bearer token-2", "Bearer token-3"])
        XCTAssertEqual(afterSignOut.mints, 3)
    }

    func testConcurrentDiscoverySharesOneMint() async throws {
        let transport = Transport()
        let api = api(using: transport)
        async let home = api.fetchCallAgents(server: server, roomId: roomID, matrix: credentials)
        async let thread = api.fetchCallAgents(server: server, roomId: roomID, matrix: credentials)
        _ = try await (home, thread)
        let result = await transport.snapshot()
        XCTAssertEqual(result.mints, 1)
        XCTAssertEqual(result.discovery, ["Bearer token-1", "Bearer token-1"])
    }

    func testSignOutRevokesTokensFromBothInFlightMints() async throws {
        let waiting = expectation(description: "two exchanges sent before sign-out")
        waiting.expectedFulfillmentCount = 2
        let revoking = expectation(description: "sign-out has started revocation")
        let transport = Transport()
        let api = api(using: transport)
        _ = try await api.fetchCallAgents(server: server, roomId: roomID, matrix: credentials)
        await transport.pauseExchange(onWaiting: { waiting.fulfill() }, onDelete: { revoking.fulfill() })
        let first = Task { try await api.mintCallSession(server: server, roomId: roomID, agentUserId: agentID, matrix: credentials) }
        let second = Task { try await api.mintCallSession(server: server, roomId: roomID, agentUserId: agentID, matrix: credentials) }
        await fulfillment(of: [waiting], timeout: 2)
        let signOut = Task { await api.revoke() }
        await fulfillment(of: [revoking], timeout: 2)
        await transport.resumeExchange()
        await signOut.value
        for call in [first, second] {
            switch await call.result {
            case let .failure(error): XCTAssertTrue(error is CancellationError)
            case .success: XCTFail("Signed-out account received a lease")
            }
        }
        let result = await transport.snapshot()
        XCTAssertEqual(result.deleted.sorted(), ["Bearer token-1", "Bearer token-2", "Bearer token-3"])
    }

    func testCancelDuringExchangeRevokesMintedToken() async {
        let waiting = expectation(description: "exchange sent before dismissal")
        let transport = Transport()
        await transport.pauseExchange(onWaiting: { waiting.fulfill() })
        let api = api(using: transport)
        let call = Task { try await api.mintCallSession(server: server, roomId: roomID, agentUserId: agentID, matrix: credentials) }
        await fulfillment(of: [waiting], timeout: 2)
        call.cancel()
        await transport.resumeExchange()
        switch await call.result {
        case let .failure(error): XCTAssertTrue(error is CancellationError)
        case .success: XCTFail("A canceled call received a lease")
        }
        let result = await transport.snapshot()
        XCTAssertEqual(result.deleted, ["Bearer token-1"])
    }

    func testPublishedOriginStillChecksAudienceImmediatelyBeforeAndAfterOpenID() async throws {
        let transport = Transport()
        let api = api(using: transport)
        let published = ResolvedCallServer(origin: server.origin, requiresAudienceBinding: true)
        _ = try await api.mintCallSession(server: published, roomId: roomID, agentUserId: agentID, matrix: credentials)
        let result = await transport.snapshot()
        XCTAssertEqual(result.authSteps, ["versions", "request_token", "versions", "client-sessions"])
    }

    func testUpgradeErrorsMapToTheirHTTPStatus() {
        XCTAssertEqual(CallConnectionError.rejectedUpgrade(httpStatus: 403), .response(403))
        XCTAssertEqual(CallConnectionError.rejectedUpgrade(httpStatus: 503), .response(503))
        XCTAssertNil(CallConnectionError.rejectedUpgrade(httpStatus: 101))
        XCTAssertNil(CallConnectionError.rejectedUpgrade(httpStatus: nil))
    }

    private func api(using transport: Transport) -> MindRoomAPISession {
        MindRoomAPISession(now: { Date(timeIntervalSince1970: 3_000) }) { try await transport.load($0) }
    }

    private actor Transport {
        private var count = 0
        private var discovery: [String] = []
        private var deletes: [String] = []
        private var steps: [String] = []
        private var onWaiting: (@Sendable () -> Void)?
        private var onDelete: (@Sendable () -> Void)?
        private var pending: [CheckedContinuation<Void, Never>] = []

        func pauseExchange(onWaiting: @escaping @Sendable () -> Void, onDelete: (@Sendable () -> Void)? = nil) {
            self.onWaiting = onWaiting
            self.onDelete = onDelete
        }

        func resumeExchange() {
            onWaiting = nil
            for continuation in pending { continuation.resume() }
            pending.removeAll()
        }

        func snapshot() -> (mints: Int, discovery: [String], deleted: [String], authSteps: [String]) {
            (count, discovery, deletes, steps)
        }

        func load(_ request: URLRequest) async throws -> (Data, URLResponse) {
            let url = try XCTUnwrap(request.url)
            let bearer = request.value(forHTTPHeaderField: "Authorization")
            let endpoint = url.lastPathComponent
            let status: Int
            let json: String
            switch (request.httpMethod, endpoint) {
            case ("GET", "versions"):
                steps.append(endpoint)
                XCTAssertEqual(request.cachePolicy, .reloadIgnoringLocalCacheData)
                status = 200
                json = #"{"unstable_features":{"io.mindroom.openid_audience":true}}"#
            case ("POST", "request_token"):
                steps.append(endpoint)
                XCTAssertEqual(bearer, "Bearer matrix-token")
                status = 200
                json = #"{"access_token":"openid","token_type":"Bearer","matrix_server_name":"matrix.example","expires_in":60}"#
            case ("POST", "client-sessions"):
                steps.append(endpoint)
                XCTAssertNil(bearer)
                count += 1
                let id = count
                if let onWaiting { await withCheckedContinuation { pending.append($0); onWaiting() } }
                status = 200
                // Existing discovery token has only 10 minutes left; a dedicated token has a fresh hour.
                json = "{\"session_token\":\"token-\(id)\",\"expires_at\":\(id == 1 ? 3_600 : 6_600)}"
            case ("DELETE", "client-sessions"):
                deletes.append(try XCTUnwrap(bearer))
                let notify = onDelete
                onDelete = nil
                notify?()
                status = 204
                json = ""
            case ("GET", "agents"):
                discovery.append(try XCTUnwrap(bearer))
                status = 200
                json = #"{"calls_enabled":true,"agents":[]}"#
            default:
                XCTFail("Unexpected request to \(url.path)")
                status = 500
                json = ""
            }
            return (Data(json.utf8), try XCTUnwrap(HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)))
        }
    }
}
