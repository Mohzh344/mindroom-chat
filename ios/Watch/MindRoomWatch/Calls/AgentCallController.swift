import AVFoundation
import Combine
import Foundation
import MatrixRustSDK
import MindRoomWatchKit

struct AgentCallTarget: Equatable {
    let server: ResolvedCallServer
    let userId: String
    let roomId: String
    let threadId: String?
}

@MainActor
final class AgentCallController: ObservableObject {
    static let shared = AgentCallController()

    @Published private(set) var state = AgentCallStateMachine()
    @Published private(set) var connectedAt: Date?
    @Published private(set) var level = 0.0
    @Published private(set) var micDenied = false

    private lazy var callKit = CallKitCoordinator()
    private var audio: CallAudioEngine?
    private var socket: CallSocket?
    private var callLease: (MindRoomAPISession, MindRoomAPISession.CallSession)?
    private var workflow: Task<Void, Never>?
    private var microphone: Task<Void, Never>?
    private var deadline: Task<Void, Never>?
    private var owner: UUID?
    var isInCall: Bool { owner != nil }

    private init() {}

    /// Only one presentation owns the process-wide call and audio session.
    func start(owner: UUID, target: AgentCallTarget, agent: CallAgent, session: MatrixSession) -> Bool {
        guard !isInCall else { return false }
        self.owner = owner
        micDenied = false
        connectedAt = nil
        state.start(agentDisplayName: agent.displayName)
        Speaker.playing?.stop()
        workflow = Task { [weak self] in
            guard let self else { return }
            let allowed = await AVAudioApplication.requestRecordPermission()
            guard !Task.isCancelled else { return }
            guard allowed else {
                micDenied = true
                fail(String(localized: "Allow microphone access to make voice calls."))
                return
            }
            guard let matrix = try? session.client?.session(), matrix.userId == target.userId else {
                fail(String(localized: "Sign in again to make calls."))
                return
            }
            let api = session.apiSession
            callKit.onActivate = { [weak self] in self?.connect(target, agent: agent, api: api, matrix: matrix) }
            callKit.onEnd = { [weak self] in self?.hangUp() }
            callKit.onMute = { [weak self] in self?.applyMute($0) }
            callKit.onError = { [weak self] in self?.fail($0.localizedDescription) }
            after(.seconds(10)) { $0.fail(CallConnectionError.timeout.localizedDescription) }
            do { try await callKit.start(name: agent.displayName) }
            catch { if !Task.isCancelled { fail(error.localizedDescription) } }
        }
        return true
    }

    func toggleMute() {
        guard state.callId != nil, let owner else { return }
        let muted = !state.muted
        Task { [weak self] in
            guard let self, self.owner == owner else { return }
            do { try await callKit.setMuted(muted) }
            catch { if self.owner == owner { fail(error.localizedDescription) } }
        }
    }

    func hangUp() {
        guard isInCall, state.phase != .ending else { return }
        state.beginEnding()
        stopAudio()
        guard let socket, state.callId != nil else { finishHangUp(); return }
        socket.dropMicrophone()
        socket.send(.end())
        // Wait briefly for the server’s transcript status, but never let a stuck socket hold the call.
        if isInCall { after(.seconds(3)) { $0.finishHangUp() } }
    }

    func sessionVerificationFailed() {
        guard case .active = state.phase else { return }
        fail(String(localized: "Couldn’t verify your session. Try calling again."))
    }

    /// Sign-out/revocation and dismiss force immediate teardown, even during permission or auth.
    func stop(owner: UUID? = nil) {
        if let current = self.owner, let owner, current != owner { return }
        if isInCall { tearDown() }
        state.reset()
        connectedAt = nil
        micDenied = false
    }

    private func connect(_ target: AgentCallTarget, agent: CallAgent, api: MindRoomAPISession, matrix: MatrixRustSDK.Session) {
        guard state.phase == .starting, let owner else { return }
        after(.seconds(35)) { $0.fail(CallConnectionError.timeout.localizedDescription) }
        let audio = CallAudioEngine(playout: { [weak self] message in self?.socket?.send(message) },
                                    lostAudio: { [weak self] message in
                                        guard let self, self.owner == owner, self.audio != nil else { return }
                                        fail(message)
                                    })
        self.audio = audio
        do { try audio.start(muted: true) }
        catch { fail(error.localizedDescription); return }
        microphone = Task { [weak self] in
            for await frame in audio.microphone {
                guard !Task.isCancelled, let self, self.owner == owner else { break }
                guard case let .active(turn) = state.phase, !state.muted, audio.accepts(frame) else { continue }
                socket?.sendAudio(frame.data)
                if turn == .listening { level = frame.level }
            }
        }
        workflow = Task { [weak self] in
            await self?.stream(target, agent: agent, api: api, matrix: matrix)
        }
    }

    private func stream(_ target: AgentCallTarget, agent: CallAgent, api: MindRoomAPISession, matrix: MatrixRustSDK.Session) async {
        do {
            for attempt in 0...1 {
                let lease = try await api.mintCallSession(server: target.server, roomId: target.roomId,
                                                          agentUserId: agent.id, matrix: matrix.callCredentials)
                guard !Task.isCancelled else { await api.revokeCallSession(lease); return }
                callLease = (api, lease)
                let socket = CallSocket(request: lease.request) { [weak self] error in
                    // Only local write failures come here. The receive loop handles transport closure.
                    guard let self, state.callId != nil else { return }
                    if state.phase == .ending { finishHangUp() }
                    else { fail(error.localizedDescription) }
                }
                self.socket = socket
                socket.send(.start(threadId: target.threadId))
                do {
                    while !Task.isCancelled {
                        let message = try await socket.receive()
                        try Task.checkCancellation()
                        try receive(message)
                    }
                    return
                } catch {
                    try Task.checkCancellation()
                    if let rejection = socket.authorizationRejection(receivedReady: state.callId != nil,
                                                                        retryAvailable: attempt == 0) {
                        // A pre-ready rejection gets one new dedicated lease. After ready, teardown
                        // retires the rejected bearer without reconnecting the ended call.
                        guard rejection == .invalidateAndRetry else { throw CallConnectionError.response(401) }
                        socket.close()
                        self.socket = nil
                        releaseCallSession()
                    } else if let rejection = socket.upgradeRejection {
                        throw rejection
                    } else {
                        throw error
                    }
                }
            }
        } catch {
            guard !Task.isCancelled else { return }
            if state.phase == .ending { finishHangUp() }
            else if error is DecodingError { fail(String(localized: "The call server sent an unsupported message.")) }
            else if state.callId != nil, error is URLError { fail(CallConnectionError.disconnected.localizedDescription) }
            else { fail(error.localizedDescription) }
        }
    }

    private func receive(_ message: URLSessionWebSocketTask.Message) throws {
        switch message {
        case let .data(data):
            if case .active = state.phase, let audio { level = try audio.play(data) }
        case let .string(text):
            let event = try JSONDecoder().decode(CallServerMessage.self, from: Data(text.utf8))
            let connected = state.receive(event)
            switch state.phase {
            case .ended, .failed: tearDown(); return
            default: break
            }
            if connected {
                deadline?.cancel()
                connectedAt = Date()
                callKit.reportConnected()
                if state.muted { socket?.send(.mute(muted: true)) }
                audio?.setMuted(state.muted)
            }
            guard case .active = state.phase else { return }
            switch event {
            case let .outputSegment(id, .start): audio?.startSegment(id)
            // A flush marks the end of the segment; scheduled samples must still play.
            case let .outputSegment(id, .flush): audio?.finishSegment(id)
            case let .clearOutput(id):
                if audio?.clearOutput(segmentId: id) == true { level = 0 }
            case .state: level = 0
            default: break
            }
        @unknown default: break
        }
    }

    private func applyMute(_ muted: Bool) {
        state.setMuted(muted)
        if state.callId == nil || state.phase == .ending { return }
        audio?.setMuted(muted)
        if muted {
            level = 0
            socket?.dropMicrophone()
        }
        socket?.send(.mute(muted: muted))
    }

    private func fail(_ message: String) {
        state.fail(message)
        tearDown()
    }

    private func finishHangUp() {
        state.receive(.ended(reason: "hangup", willWriteback: false))
        tearDown()
    }

    private func after(_ duration: Duration, _ action: @escaping (AgentCallController) -> Void) {
        deadline?.cancel()
        deadline = Task { [weak self] in
            try? await Task.sleep(for: duration)
            if !Task.isCancelled, let self { action(self) }
        }
    }

    private func stopAudio() {
        microphone?.cancel()
        microphone = nil
        audio?.stop()
        audio = nil
        level = 0
    }

    private func releaseCallSession() {
        guard let (api, lease) = callLease else { return }
        callLease = nil
        Task { await api.revokeCallSession(lease) }
    }

    private func tearDown() {
        owner = nil
        deadline?.cancel()
        deadline = nil
        workflow?.cancel()
        workflow = nil
        stopAudio()
        socket?.close()
        socket = nil
        releaseCallSession()
        callKit.end()
        callKit.onActivate = nil
        callKit.onEnd = nil
        callKit.onMute = nil
        callKit.onError = nil
    }
}
