import Foundation
import MindRoomWatchKit
import WatchConnectivity

/// The watch's end of WatchConnectivity: takes credentials, config and sign-out, reports the new device.
final class WatchLink: NSObject, WCSessionDelegate, @unchecked Sendable {
    private let session: MatrixSession

    @MainActor
    init(session: MatrixSession) {
        self.session = session
        super.init()
        session.onSignedIn = { [weak self] userId, deviceId, deviceKey in
            self?.send(.signedIn(userId: userId, deviceId: deviceId, deviceKey: deviceKey))
        }
        guard WCSession.isSupported() else { return }
        WCSession.default.delegate = self
        WCSession.default.activate()
    }

    private func send(_ message: WatchLinkMessage) {
        guard WCSession.default.activationState == .activated else { return }
        WCSession.default.transferUserInfo(message.dictionary)
    }

    /// The message being handled: each waits for the one before, so a sign-out and a new sign-in never interleave.
    private var last: Task<Void, Never>?
    private let lock = NSLock()

    private func receive(_ dictionary: [String: Any], ordered: Bool) {
        guard let message = WatchLinkMessage(dictionary: dictionary) else { return }
        // The iPhone queues config behind credentials, in the same FIFO as sign-out. An unordered
        // immediate message could overtake them and apply to the wrong sign-in.
        if case .serverConfig = message, !ordered { return }
        lock.lock()
        let previous = last
        let session = session
        last = Task { @MainActor in
            await previous?.value
            switch message {
            case .credentials: await session.connect(message)
            case let .secrets(userId, bundle): await session.importSecrets(userId: userId, bundle: bundle)
            case let .serverConfig(userId, defaultApiUrl, trustedApiOrigins):
                await session.receiveServerConfig(WatchServerConfig(userId: userId, defaultApiUrl: defaultApiUrl,
                                                                  trustedApiOrigins: trustedApiOrigins))
            case .signOut: await session.signOut()
            case .signedIn: break
            }
        }
        lock.unlock()
    }

    func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) {
        // Credentials sent while the app was not running arrive as user info once it activates.
    }

    func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
        receive(userInfo, ordered: true)
    }

    func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
        receive(message, ordered: false)
    }
}
