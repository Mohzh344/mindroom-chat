import AVFoundation
@preconcurrency import CallKit
import MindRoomWatchKit

@MainActor
final class CallKitCoordinator: NSObject, CXProviderDelegate {
    private let provider: CXProvider
    private let controller = CXCallController()
    private var id: UUID?
    private var activated = false
    #if targetEnvironment(simulator)
    private var fallback: Task<Void, Never>?
    private var activatedLocally = false
    #endif

    var onActivate: (() -> Void)?
    var onEnd: (() -> Void)?
    var onMute: ((Bool) -> Void)?
    var onError: ((Error) -> Void)?

    override init() {
        let configuration = CXProviderConfiguration()
        configuration.maximumCallGroups = 1
        configuration.maximumCallsPerCallGroup = 1
        configuration.supportedHandleTypes = [.generic]
        configuration.includesCallsInRecents = false
        provider = CXProvider(configuration: configuration)
        super.init()
        provider.setDelegate(self, queue: .main)
    }

    func start(name: String) async throws {
        let id = UUID()
        self.id = id
        try await controller.request(CXTransaction(action: CXStartCallAction(call: id,
                                                                               handle: CXHandle(type: .generic, value: name))))
    }

    func reportConnected() {
        if let id { provider.reportOutgoingCall(with: id, connectedAt: Date()) }
    }

    func setMuted(_ muted: Bool) async throws {
        guard let id else { return }
        try await controller.request(CXTransaction(action: CXSetMutedCallAction(call: id, muted: muted)))
    }

    func end() {
        let id = forgetCall()
        guard let id else { return }
        controller.request(CXTransaction(action: CXEndCallAction(call: id))) { [provider] error in
            if error != nil { provider.reportCall(with: id, endedAt: Date(), reason: .remoteEnded) }
        }
    }

    private func forgetCall() -> UUID? {
        let call = id
        id = nil
        activated = false
        #if targetEnvironment(simulator)
        fallback?.cancel()
        fallback = nil
        if activatedLocally {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            activatedLocally = false
        }
        #endif
        return call
    }

    private func activate() {
        guard id != nil, !activated else { return }
        activated = true
        onActivate?()
    }

    // CallKit delivers these callbacks on the main queue supplied to setDelegate.
    nonisolated func providerDidReset(_ provider: CXProvider) {
        MainActor.assumeIsolated {
            if forgetCall() != nil { onEnd?() }
        }
    }

    nonisolated func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
        MainActor.assumeIsolated {
            guard action.callUUID == id else { action.fail(); return }
            do {
                // watchOS controls the hardware sample rate and IO buffer duration. The audio engine
                // converts hardware audio to the requested 16 kHz / 20 ms wire format.
                try AVAudioSession.sharedInstance().setCategory(.playAndRecord, mode: .voiceChat, options: [.allowBluetoothHFP])
                provider.reportOutgoingCall(with: action.callUUID, startedConnectingAt: Date())
                action.fulfill()
                #if targetEnvironment(simulator)
                fallback = Task { [weak self, uuid = action.callUUID] in
                    try? await Task.sleep(for: .seconds(2))
                    guard !Task.isCancelled, let self, id == uuid, !activated else { return }
                    do {
                        try AVAudioSession.sharedInstance().setActive(true)
                        activatedLocally = true
                        activate()
                    } catch { onError?(error) }
                }
                #endif
            } catch {
                action.fail()
                onError?(error)
            }
        }
    }

    nonisolated func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
        MainActor.assumeIsolated { activate() }
    }

    nonisolated func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
        MainActor.assumeIsolated {
            if activated { onEnd?() }
        }
    }

    nonisolated func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
        MainActor.assumeIsolated {
            if action.callUUID == id {
                _ = forgetCall()
                onEnd?()
            }
            action.fulfill()
        }
    }

    nonisolated func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
        MainActor.assumeIsolated {
            guard action.callUUID == id else { action.fail(); return }
            onMute?(action.isMuted)
            action.fulfill()
        }
    }
}
