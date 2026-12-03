public enum AgentCallPhase: Equatable, Sendable {
    case idle
    case starting
    case active(AgentCallTurnState)
    case ending
    case ended(reason: String, willWriteback: Bool)
    case failed(String)
}

public struct AgentCallStateMachine: Equatable, Sendable {
    public private(set) var phase: AgentCallPhase = .idle
    public private(set) var callId: String?
    public private(set) var agentDisplayName = ""
    public private(set) var muted = false
    public private(set) var lastTranscript: CallTranscript?
    public private(set) var notice: String?

    public init() {}

    public mutating func start(agentDisplayName: String) {
        guard !isInCall else { return }
        reset()
        self.agentDisplayName = agentDisplayName
        phase = .starting
    }

    public mutating func setMuted(_ value: Bool) {
        guard phase == .starting || isActive else { return }
        muted = value
    }

    public mutating func beginEnding() {
        guard phase == .starting || isActive else { return }
        phase = .ending
        notice = nil
    }

    /// Return true only on the first accepted ready message.
    @discardableResult
    public mutating func receive(_ message: CallServerMessage) -> Bool {
        guard isInCall else { return false }
        switch message {
        case let .ready(id, name) where phase == .starting:
            callId = id
            agentDisplayName = name
            phase = .active(.connecting)
            return true
        case let .state(turn) where isActive:
            phase = .active(turn)
            if turn == .speaking { notice = nil }
        case let .transcript(transcript) where callId != nil:
            if transcript.isFinal { lastTranscript = transcript }
            if transcript.role == .assistant { notice = nil }
        case let .error(_, message, true):
            fail(message)
        case let .error(_, message, false) where phase == .starting || isActive:
            notice = message
        case let .ended(reason, willWriteback):
            phase = .ended(reason: reason, willWriteback: willWriteback)
            notice = nil
        default:
            break
        }
        return false
    }

    public mutating func fail(_ message: String) {
        guard isInCall else { return }
        phase = .failed(message)
        notice = nil
    }

    public mutating func reset() {
        phase = .idle
        callId = nil
        agentDisplayName = ""
        muted = false
        lastTranscript = nil
        notice = nil
    }

    private var isActive: Bool {
        if case .active = phase { return true }
        return false
    }

    private var isInCall: Bool { isActive || phase == .starting || phase == .ending }
}
