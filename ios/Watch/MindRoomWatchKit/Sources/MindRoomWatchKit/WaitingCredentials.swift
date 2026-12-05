import Foundation

/// The newest credentials the watch has not signed in with yet. WatchConnectivity delivers them in the background
/// too, where URLSession sends no request (Apple, "Making default and ephemeral requests"), so they are used
/// only while the app is in front, and wait for that otherwise.
public struct WaitingCredentials: Sendable {
    public struct Pending: Sendable {
        public let message: WatchLinkMessage
        public fileprivate(set) var serverConfig: WatchServerConfig?
    }

    private var pending: Pending?

    public init() {}

    public var isEmpty: Bool { pending == nil }

    /// Credentials from the iPhone: they replace any that waited.
    public mutating func received(_ message: WatchLinkMessage) {
        guard case let .credentials(_, _, _, _, serverConfig) = message else { return }
        pending = Pending(message: message, serverConfig: serverConfig)
    }

    /// A config sent after credentials may arrive before the watch can actually sign in.
    public mutating func stageServerConfig(_ config: WatchServerConfig, now: Date) -> Bool {
        guard case let .credentials(_, userId, _, expiresAt, _)? = pending?.message,
              userId == config.userId, expiresAt > now else { return false }
        pending?.serverConfig = config
        return true
    }

    /// The credentials to sign in with now: none while the app is not in front.
    public mutating func take(inFront: Bool) -> Pending? {
        guard inFront, let pending else { return nil }
        self.pending = nil
        return pending
    }

    /// The network failed a sign-in, which may never have reached the server: its credentials wait again,
    /// unless newer ones came.
    public mutating func notSent(_ pending: Pending) {
        if self.pending == nil { self.pending = pending }
    }

    public mutating func clear() {
        pending = nil
    }
}
