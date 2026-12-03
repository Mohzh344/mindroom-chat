import Foundation

public enum CallConnectionError: LocalizedError, Equatable {
    case invalidAddress, unboundHomeserver, response(Int), timeout, disconnected, invalidAudio

    public var errorDescription: String? {
        switch self {
        case .invalidAddress: return String(localized: "Invalid call server address.")
        case .unboundHomeserver: return String(localized: "Your homeserver cannot bind sign-in tokens to this call server.")
        case .response(401), .response(403): return String(localized: "You aren’t authorized to call in this room.")
        case .response(404): return String(localized: "Voice calls aren’t available on this server.")
        case .response(503): return String(localized: "The call server is temporarily unavailable. Try again.")
        case .response: return String(localized: "The call server could not complete the request.")
        case .timeout: return String(localized: "The call did not connect in time.")
        case .disconnected: return String(localized: "The call connection was lost.")
        case .invalidAudio: return String(localized: "The call received unsupported audio.")
        }
    }

    public static func rejectedUpgrade(httpStatus: Int?) -> Self? {
        guard let httpStatus, (400..<600).contains(httpStatus) else { return nil }
        return .response(httpStatus)
    }
}

/// The account's discovery cache and the short-lived, dedicated lease of every call.
public actor MindRoomAPISession {
    public typealias Load = @Sendable (URLRequest) async throws -> (Data, URLResponse)

    public struct Credentials: Sendable {
        let userId: String
        let homeserverUrl: String
        let accessToken: String

        public init(userId: String, homeserverUrl: String, accessToken: String) {
            self.userId = userId
            self.homeserverUrl = homeserverUrl
            self.accessToken = accessToken
        }
    }

    public struct CallSession: Sendable {
        public let request: URLRequest
        fileprivate let id: UUID
    }

    private struct Key: Hashable {
        let userId: String
        let origin: String
        let requiresAudienceBinding: Bool
    }

    private struct Token: Decodable, Sendable {
        let session_token: String
        let expires_at: TimeInterval
    }

    private struct Issued: Sendable {
        let id: UUID
        let origin: String
        let token: Token
    }

    private struct Versions: Decodable {
        let unstable_features: [String: Bool]?
    }

    private struct OpenID: Codable {
        let access_token: String
        let token_type: String
        let matrix_server_name: String
        let expires_in: Int
    }

    private struct Exchange: Encodable { let openid_token: OpenID }

    private let load: Load
    private let now: @Sendable () -> Date
    private var discoveryCache: [Key: Issued] = [:]
    private var discoveryMints: [Key: Task<Issued, Error>] = [:]
    private var pendingMints: [UUID: Task<Issued, Error>] = [:]
    private var issued: [UUID: Issued] = [:]
    private var revocations: [UUID: Task<Void, Never>] = [:]
    private var revoked = false

    public init(now: @escaping @Sendable () -> Date = { Date() }, load: @escaping Load) {
        self.now = now
        self.load = load
    }

    public func fetchCallAgents(server: ResolvedCallServer, roomId: String, matrix: Credentials) async throws -> CallAgentsResponse {
        guard let url = CallURLs.agentsURL(origin: server.origin, roomId: roomId) else { throw CallConnectionError.invalidAddress }
        let key = Key(userId: matrix.userId, origin: server.origin, requiresAudienceBinding: server.requiresAudienceBinding)
        for attempt in 0...1 {
            let session = try await discoveryToken(for: key, server: server, matrix: matrix)
            do {
                return try await read(Self.request(url, bearer: session.token.session_token))
            } catch CallConnectionError.response(401) where attempt == 0 {
                if discoveryCache[key]?.id == session.id { discoveryCache[key] = nil }
            }
        }
        throw CallConnectionError.response(401)
    }

    public func mintCallSession(server: ResolvedCallServer, roomId: String, agentUserId: String,
                                matrix: Credentials) async throws -> CallSession {
        guard let url = CallURLs.webSocketURL(origin: server.origin, roomId: roomId, agentUserId: agentUserId) else {
            throw CallConnectionError.invalidAddress
        }
        try checkActive()
        let session = try await mint(server: server, matrix: matrix).value
        do { try checkActive() } catch {
            await retire(session.id)
            throw error
        }
        return CallSession(request: Self.request(url, bearer: session.token.session_token), id: session.id)
    }

    public func revokeCallSession(_ session: CallSession) async { await retire(session.id) }

    public func revoke() async {
        revoked = true
        discoveryCache.removeAll()
        let outstanding = pendingMints.values
        let ids = Array(issued.keys)
        await withTaskGroup(of: Void.self) { group in
            for id in ids { group.addTask { await self.retire(id) } }
            // A POST already in flight could have minted a token. Let it read the response and revoke it.
            for task in outstanding { group.addTask { _ = await task.result } }
        }
    }

    private func discoveryToken(for key: Key, server: ResolvedCallServer, matrix: Credentials) async throws -> Issued {
        try checkActive()
        if let session = discoveryCache[key], session.token.expires_at > now().timeIntervalSince1970 + 60 { return session }
        let task = discoveryMints[key] ?? mint(server: server, matrix: matrix, discoveryKey: key)
        let session = try await task.value
        try checkActive()
        return session
    }

    /// Keep the exchange alive independently of any canceled caller so its bearer can be retired.
    private func mint(server: ResolvedCallServer, matrix: Credentials, discoveryKey: Key? = nil) -> Task<Issued, Error> {
        let id = UUID()
        let task = Task {
            defer {
                pendingMints[id] = nil
                if let discoveryKey { discoveryMints[discoveryKey] = nil }
            }
            let token = try await exchange(server: server, matrix: matrix)
            let session = Issued(id: id, origin: server.origin, token: token)
            issued[id] = session
            guard !revoked else {
                await retire(id)
                throw CancellationError()
            }
            let timestamp = now().timeIntervalSince1970
            issued = issued.filter { $0.value.token.expires_at > timestamp }
            discoveryCache = discoveryCache.filter { $0.value.token.expires_at > timestamp }
            if let discoveryKey { discoveryCache[discoveryKey] = session }
            return session
        }
        pendingMints[id] = task
        if let discoveryKey { discoveryMints[discoveryKey] = task }
        return task
    }

    private func exchange(server: ResolvedCallServer, matrix: Credentials) async throws -> Token {
        guard let openIDURL = CallURLs.openIdTokenURL(homeserver: matrix.homeserverUrl, userId: matrix.userId),
              let exchangeURL = CallURLs.clientSessionsURL(origin: server.origin) else { throw CallConnectionError.invalidAddress }
        try checkActive()
        if server.requiresAudienceBinding { try await checkBinding(homeserver: matrix.homeserverUrl) }
        try checkActive()
        let openID: OpenID = try await read(Self.request(openIDURL, method: "POST", bearer: matrix.accessToken,
            body: JSONEncoder().encode(["io.mindroom.audience": server.origin])))
        if server.requiresAudienceBinding { try await checkBinding(homeserver: matrix.homeserverUrl) }
        try checkActive()
        return try await read(Self.request(exchangeURL, method: "POST", body: JSONEncoder().encode(Exchange(openid_token: openID))))
    }

    private func checkActive() throws {
        try Task.checkCancellation()
        if revoked { throw CancellationError() }
    }

    private func checkBinding(homeserver: String) async throws {
        guard let url = CallURLs.versionsURL(homeserver: homeserver) else { throw CallConnectionError.invalidAddress }
        var request = Self.request(url)
        request.setValue("no-cache, no-store", forHTTPHeaderField: "Cache-Control")
        let versions: Versions = try await read(request)
        guard versions.unstable_features?["io.mindroom.openid_audience"] == true else {
            throw CallConnectionError.unboundHomeserver
        }
    }

    private func read<T: Decodable>(_ request: URLRequest) async throws -> T {
        let (data, response) = try await load(request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else { throw CallConnectionError.response(status) }
        return try JSONDecoder().decode(T.self, from: data)
    }

    private func retire(_ id: UUID) async {
        if let pending = revocations[id] { await pending.value; return }
        guard let session = issued[id], let url = CallURLs.clientSessionsURL(origin: session.origin) else { return }
        let task = Task {
            defer { revocations[id] = nil }
            let request = Self.request(url, method: "DELETE", bearer: session.token.session_token)
            if let (_, response) = try? await load(request), let status = (response as? HTTPURLResponse)?.statusCode,
               (200..<300).contains(status) || status == 401 {
                issued[id] = nil
            }
        }
        revocations[id] = task
        await task.value
    }

    private static func request(_ url: URL, method: String = "GET", bearer: String? = nil, body: Data? = nil) -> URLRequest {
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        request.httpMethod = method
        request.httpShouldHandleCookies = false
        request.httpBody = body
        if let bearer { request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization") }
        if body != nil { request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        return request
    }
}
