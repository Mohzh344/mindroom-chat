import Capacitor
import Foundation
#if canImport(WatchConnectivity)
import WatchConnectivity
#endif

/// The Apple Watch app's iPhone side (`src/app/native/nativeWatch.ts`): WatchConnectivity to hand
/// the watch its login and take back the device it signed in as, and the threads the watch hands
/// off (Handoff activity `chat.mindroom.open-thread`).
@objc(MindRoomWatchPlugin)
public class MindRoomWatchPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "MindRoomWatchPlugin"
    public let jsName = "MindRoomWatch"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sendCredentials", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sendSecrets", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sendServerConfig", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "signOut", returnType: CAPPluginReturnPromise)
    ]

    /// The device the watch last reported, kept until Disconnect.
    static let deviceKey = "mindroom.watch.device"

    private var handoffObserver: NSObjectProtocol?

    override public func load() {
        WatchLink.shared.onSignedIn = { [weak self] device in
            self?.notifyListeners("watchSignedIn", data: device, retainUntilConsumed: true)
        }
        WatchLink.shared.onStatusChanged = { [weak self] in
            self?.notifyListeners("watchStatusChanged", data: nil)
        }
        WatchLink.shared.activate()
        handoffObserver = NotificationCenter.default.addObserver(
            forName: WatchHandoff.notification, object: nil, queue: .main
        ) { [weak self] _ in self?.deliverHandoff() }
        deliverHandoff()
    }

    deinit {
        if let handoffObserver { NotificationCenter.default.removeObserver(handoffObserver) }
    }

    private func deliverHandoff() {
        guard let thread = WatchHandoff.takePending() else { return }
        notifyListeners("openThread", data: thread, retainUntilConsumed: true)
    }

    @objc func status(_ call: CAPPluginCall) {
        var result = WatchLink.shared.status()
        if let device = UserDefaults.standard.dictionary(forKey: Self.deviceKey) { result["device"] = device }
        call.resolve(result)
    }

    @objc func sendCredentials(_ call: CAPPluginCall) {
        guard call.getInt("v") == 1, call.getString("kind") == "credentials",
              let homeserverUrl = call.getString("homeserverUrl"), let userId = call.getString("userId"),
              let loginToken = call.getString("loginToken"), let expiresAt = call.getDouble("expiresAt") else {
            return call.reject("Not a credentials message", "INVALID")
        }
        var message: [String: Any] = [
            "v": 1, "kind": "credentials", "homeserverUrl": homeserverUrl, "userId": userId,
            "loginToken": loginToken, "expiresAt": expiresAt,
        ]
        guard Self.appendServerConfig(from: call, to: &message) else {
            return call.reject("Not a credentials message", "INVALID")
        }
        guard WatchLink.shared.send(message) else { return call.reject("No Apple Watch app to send to", "NO_WATCH") }
        call.resolve()
    }

    /// The account's secrets bundle for the watch's device (see `WatchSecrets` in nativeWatch.ts). It travels
    /// over WatchConnectivity, the encrypted link between this iPhone and its paired watch.
    @objc func sendSecrets(_ call: CAPPluginCall) {
        guard call.getInt("v") == 1, call.getString("kind") == "secrets",
              let userId = call.getString("userId"), let bundle = call.getString("bundle") else {
            return call.reject("Not a secrets message", "INVALID")
        }
        let message: [String: Any] = ["v": 1, "kind": "secrets", "userId": userId, "bundle": bundle]
        guard WatchLink.shared.send(message) else { return call.reject("No Apple Watch app to send to", "NO_WATCH") }
        call.resolve()
    }

    @objc func sendServerConfig(_ call: CAPPluginCall) {
        guard call.getInt("v") == 1, call.getString("kind") == "serverConfig",
              let userId = call.getString("userId"), !userId.isEmpty else {
            return call.reject("Not a server config message", "INVALID")
        }
        var message: [String: Any] = ["v": 1, "kind": "serverConfig", "userId": userId]
        guard Self.appendServerConfig(from: call, to: &message) else {
            return call.reject("Not a server config message", "INVALID")
        }
        guard WatchLink.shared.send(message) else { return call.reject("No Apple Watch app to send to", "NO_WATCH") }
        call.resolve()
    }

    private static func appendServerConfig(from call: CAPPluginCall, to message: inout [String: Any]) -> Bool {
        let defaultApiUrl = call.options["defaultApiUrl"]
        let trustedApiOrigins = call.options["trustedApiOrigins"]
        guard defaultApiUrl == nil || defaultApiUrl is String,
              trustedApiOrigins == nil || trustedApiOrigins is [String] else { return false }
        message["defaultApiUrl"] = defaultApiUrl
        message["trustedApiOrigins"] = trustedApiOrigins
        return true
    }

    @objc func signOut(_ call: CAPPluginCall) {
        UserDefaults.standard.removeObject(forKey: Self.deviceKey)
        _ = WatchLink.shared.send(["v": 1, "kind": "signOut"])
        call.resolve()
    }
}

/// Threads the watch hands off; kept until the plugin can pass them to the web app.
enum WatchHandoff {
    static let activityType = "chat.mindroom.open-thread"
    static let notification = Notification.Name("MindRoomWatchHandoff")
    private static var pending: [String: String]?

    /// Takes a Handoff from the watch; false for any other activity.
    static func receive(_ activity: NSUserActivity) -> Bool {
        guard activity.activityType == activityType,
              let roomId = activity.userInfo?["roomId"] as? String,
              let threadId = activity.userInfo?["threadId"] as? String else { return false }
        pending = ["roomId": roomId, "threadId": threadId]
        if let userId = activity.userInfo?["userId"] as? String { pending?["userId"] = userId }
        NotificationCenter.default.post(name: notification, object: nil)
        return true
    }

    static func takePending() -> [String: String]? {
        defer { pending = nil }
        return pending
    }
}

/// The iPhone's end of WatchConnectivity.
final class WatchLink: NSObject {
    static let shared = WatchLink()
    var onSignedIn: (([String: Any]) -> Void)?
    var onStatusChanged: (() -> Void)?

    func activate() {
#if canImport(WatchConnectivity)
        guard WCSession.isSupported(), WCSession.default.delegate == nil else { return }
        WCSession.default.delegate = self
        WCSession.default.activate()
#endif
    }

    func status() -> [String: Any] {
#if canImport(WatchConnectivity)
        if WCSession.isSupported(), WCSession.default.activationState == .activated {
            let session = WCSession.default
            return ["paired": session.isPaired, "installed": session.isWatchAppInstalled, "reachable": session.isReachable]
        }
#endif
        return ["paired": false, "installed": false, "reachable": false]
    }

    /// Queues the message for the watch app, which gets it once, in order, as soon as it runs; false without one.
    func send(_ message: [String: Any]) -> Bool {
#if canImport(WatchConnectivity)
        let session = WCSession.default
        guard WCSession.isSupported(), session.activationState == .activated, session.isWatchAppInstalled else { return false }
        session.transferUserInfo(message)
        return true
#else
        return false
#endif
    }

    fileprivate func receive(_ message: [String: Any]) {
        guard (message["v"] as? NSNumber)?.intValue == 1, message["kind"] as? String == "signedIn",
              let userId = message["userId"] as? String, let deviceId = message["deviceId"] as? String,
              let deviceKey = message["deviceKey"] as? String else { return }
        let device = ["userId": userId, "deviceId": deviceId, "deviceKey": deviceKey]
        UserDefaults.standard.set(device, forKey: MindRoomWatchPlugin.deviceKey)
        DispatchQueue.main.async { self.onSignedIn?(device) }
    }
}

#if canImport(WatchConnectivity)
extension WatchLink: WCSessionDelegate {
    func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?) {
        if activationState == .activated { notifyStatusChanged() }
    }

    func sessionWatchStateDidChange(_ session: WCSession) { notifyStatusChanged() }

    private func notifyStatusChanged() {
        DispatchQueue.main.async { self.onStatusChanged?() }
    }

    func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) { receive(userInfo) }

    func session(_ session: WCSession, didReceiveMessage message: [String: Any]) { receive(message) }

    func sessionDidBecomeInactive(_ session: WCSession) {}

    func sessionDidDeactivate(_ session: WCSession) {
        // A new watch was paired: activate for it.
        WCSession.default.activate()
    }
}
#endif
