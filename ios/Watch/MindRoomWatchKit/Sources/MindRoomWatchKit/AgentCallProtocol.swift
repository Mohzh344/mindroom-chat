import Foundation

public struct CallAgent: Decodable, Equatable, Identifiable, Sendable {
    public let agentName: String
    public let userId: String
    public let displayName: String
    public let voiceAvailable: Bool
    public let busy: Bool
    public var id: String { userId }
    public var canCall: Bool { voiceAvailable && !busy }

    public init(agentName: String, userId: String, displayName: String, voiceAvailable: Bool, busy: Bool) {
        self.agentName = agentName
        self.userId = userId
        self.displayName = displayName
        self.voiceAvailable = voiceAvailable
        self.busy = busy
    }

    private enum CodingKeys: String, CodingKey {
        case agentName = "agent_name", userId = "user_id", displayName = "display_name"
        case voiceAvailable = "voice_available", busy
    }
}

public struct CallAgentsResponse: Decodable, Equatable, Sendable {
    public let callsEnabled: Bool
    public let agents: [CallAgent]
    public var hasVoiceAgents: Bool { callsEnabled && agents.contains(where: \.voiceAvailable) }

    public init(callsEnabled: Bool, agents: [CallAgent]) {
        self.callsEnabled = callsEnabled
        self.agents = agents
    }

    private enum CodingKeys: String, CodingKey {
        case callsEnabled = "calls_enabled", agents
    }
}

/// The single audio format negotiated by watchOS for the v1 stream, with signed PCM16LE samples.
public enum CallAudioFormat {
    public static let sampleRate = 16_000
    public static let channels = 1
    public static let frameMs = 20
    public static let frameSamples = sampleRate * frameMs / 1_000
    public static let frameBytes = frameSamples * channels * MemoryLayout<Int16>.size
}

public enum CallAuthorizationRejection: Equatable, Sendable {
    case invalidateAndRetry
    case invalidate

    /// A rejected bearer may be refreshed for an unconnected call, never for an active one.
    public init?(httpStatus: Int?, closeCode: Int, receivedReady: Bool, retryAvailable: Bool) {
        guard httpStatus == 401 || closeCode == 4401 else { return nil }
        self = !receivedReady && retryAvailable ? .invalidateAndRetry : .invalidate
    }
}

public enum CallPlayoutEvent: String, Encodable, Sendable {
    case started, progressed, finished, interrupted
}

public enum CallClientMessage: Encodable, Equatable, Sendable {
    case start(threadId: String?)
    case mute(muted: Bool)
    case playout(segmentId: Int, event: CallPlayoutEvent, playedSamples: Int)
    case end(reason: String = "hangup")

    private enum CodingKeys: String, CodingKey {
        case type, version, sampleRate = "sample_rate", channels, frameMs = "frame_ms", threadId = "thread_id"
        case muted, segmentId = "segment_id", event, playedSamples = "played_samples", reason
    }

    public func encode(to encoder: Encoder) throws {
        var frame = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case let .start(threadId):
            try frame.encode("start", forKey: .type)
            try frame.encode(1, forKey: .version)
            try frame.encode(CallAudioFormat.sampleRate, forKey: .sampleRate)
            try frame.encode(CallAudioFormat.channels, forKey: .channels)
            try frame.encode(CallAudioFormat.frameMs, forKey: .frameMs)
            try frame.encode(threadId, forKey: .threadId)
        case let .mute(muted):
            try frame.encode("mute", forKey: .type)
            try frame.encode(muted, forKey: .muted)
        case let .playout(segmentId, event, playedSamples):
            try frame.encode("playout", forKey: .type)
            try frame.encode(segmentId, forKey: .segmentId)
            try frame.encode(event, forKey: .event)
            try frame.encode(playedSamples, forKey: .playedSamples)
        case let .end(reason):
            try frame.encode("end", forKey: .type)
            try frame.encode(reason, forKey: .reason)
        }
    }

    public func encodedText() throws -> String {
        String(decoding: try JSONEncoder().encode(self), as: UTF8.self)
    }
}

public enum AgentCallTurnState: String, Decodable, Sendable {
    case connecting, listening, thinking, speaking
}

public enum CallTranscriptRole: String, Decodable, Sendable {
    case user, assistant
}

public struct CallTranscript: Equatable, Sendable {
    public let role: CallTranscriptRole
    public let text: String
    public let isFinal: Bool

    public init(role: CallTranscriptRole, text: String, isFinal: Bool) {
        self.role = role
        self.text = text
        self.isFinal = isFinal
    }
}

public enum CallOutputSegmentEvent: String, Decodable, Sendable {
    case start, flush
}

public enum CallServerMessage: Decodable, Equatable, Sendable {
    case ready(callId: String, agentDisplayName: String)
    case state(AgentCallTurnState)
    case transcript(CallTranscript)
    case outputSegment(segmentId: Int, event: CallOutputSegmentEvent)
    case clearOutput(segmentId: Int)
    case error(code: String, message: String, fatal: Bool)
    case ended(reason: String, willWriteback: Bool)

    private enum Kind: String, Decodable {
        case ready, state, transcript, outputSegment = "output_segment", clearOutput = "clear_output", error, ended
    }

    private enum CodingKeys: String, CodingKey {
        case type, version, callId = "call_id", sampleRate = "sample_rate", channels, frameMs = "frame_ms"
        case agentDisplayName = "agent_display_name", state, role, text, isFinal = "final"
        case segmentId = "segment_id", event, code, message, fatal, reason, willWriteback = "will_writeback"
    }

    public init(from decoder: Decoder) throws {
        let frame = try decoder.container(keyedBy: CodingKeys.self)
        switch try frame.decode(Kind.self, forKey: .type) {
        case .ready:
            guard try frame.decode(Int.self, forKey: .version) == 1,
                  try frame.decode(Int.self, forKey: .sampleRate) == CallAudioFormat.sampleRate,
                  try frame.decode(Int.self, forKey: .channels) == CallAudioFormat.channels,
                  try frame.decode(Int.self, forKey: .frameMs) == CallAudioFormat.frameMs else {
                throw DecodingError.dataCorruptedError(forKey: .type, in: frame,
                                                       debugDescription: "Unsupported voice call version or audio format")
            }
            self = .ready(callId: try frame.decode(String.self, forKey: .callId),
                          agentDisplayName: try frame.decode(String.self, forKey: .agentDisplayName))
        case .state:
            self = .state(try frame.decode(AgentCallTurnState.self, forKey: .state))
        case .transcript:
            self = .transcript(CallTranscript(role: try frame.decode(CallTranscriptRole.self, forKey: .role),
                                              text: try frame.decode(String.self, forKey: .text),
                                              isFinal: try frame.decode(Bool.self, forKey: .isFinal)))
        case .outputSegment:
            self = .outputSegment(segmentId: try frame.decode(Int.self, forKey: .segmentId),
                                  event: try frame.decode(CallOutputSegmentEvent.self, forKey: .event))
        case .clearOutput:
            self = .clearOutput(segmentId: try frame.decode(Int.self, forKey: .segmentId))
        case .error:
            self = .error(code: try frame.decode(String.self, forKey: .code),
                          message: try frame.decode(String.self, forKey: .message),
                          fatal: try frame.decode(Bool.self, forKey: .fatal))
        case .ended:
            self = .ended(reason: try frame.decode(String.self, forKey: .reason),
                          willWriteback: try frame.decode(Bool.self, forKey: .willWriteback))
        }
    }
}

public enum CallURLs {
    public static func agentsURL(origin: String, roomId: String) -> URL? {
        guard let path = agentsPath(roomId: roomId) else { return nil }
        return apiEndpoint(origin: origin, path: path)
    }

    public static func webSocketURL(origin: String, roomId: String, agentUserId: String) -> URL? {
        guard let path = agentsPath(roomId: roomId), let agent = segment(agentUserId) else { return nil }
        return apiEndpoint(origin: origin, path: "\(path)/\(agent)", socket: true)
    }

    public static func clientSessionsURL(origin: String) -> URL? {
        apiEndpoint(origin: origin, path: "/api/client-sessions")
    }

    public static func openIdTokenURL(homeserver: String, userId: String) -> URL? {
        guard let user = segment(userId) else { return nil }
        return matrixEndpoint(homeserver: homeserver, path: "/_matrix/client/v3/user/\(user)/openid/request_token")
    }

    public static func versionsURL(homeserver: String) -> URL? {
        matrixEndpoint(homeserver: homeserver, path: "/_matrix/client/versions")
    }

    static func whoAmIURL(homeserver: String) -> URL? {
        matrixEndpoint(homeserver: homeserver, path: "/_matrix/client/v3/account/whoami")
    }

    private static func agentsPath(roomId: String) -> String? {
        segment(roomId).map { "/api/calls/v1/rooms/\($0)/agents" }
    }

    private static func segment(_ value: String) -> String? {
        guard !value.isEmpty, value != ".", value != ".." else { return nil }
        return value.addingPercentEncoding(withAllowedCharacters: CharacterSet(charactersIn:
            "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"))
    }

    private static func apiEndpoint(origin: String, path: String, socket: Bool = false) -> URL? {
        // Authorization, including the debug loopback policy, is decided by the resolver before building requests.
        guard let base = CallServerResolver.normalizeOrigin(origin, allowLoopback: true) else { return nil }
        let prefix = socket ? (base.hasPrefix("https:") ? "wss" : "ws") + base.drop(while: { $0 != ":" }) : base
        return RequestURL.make(prefix + path)
    }

    private static func matrixEndpoint(homeserver: String, path: String) -> URL? {
        guard var base = URLComponents(string: homeserver), let scheme = base.scheme?.lowercased(),
              scheme == "https" || scheme == "http", base.host?.isEmpty == false,
              base.user == nil, base.password == nil, base.query == nil, base.fragment == nil else { return nil }
        while base.percentEncodedPath.hasSuffix("/") { base.percentEncodedPath.removeLast() }
        base.percentEncodedPath += path
        return base.string.flatMap(RequestURL.make)
    }
}
