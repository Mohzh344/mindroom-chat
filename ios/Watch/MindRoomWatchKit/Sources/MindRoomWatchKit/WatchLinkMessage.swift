import Foundation

/// The iPhone's MindRoom API trust configuration for one Matrix account.
public struct WatchServerConfig: Codable, Equatable, Sendable {
    public let userId: String
    public let defaultApiUrl: String?
    public let trustedApiOrigins: [String]?

    public init(userId: String, defaultApiUrl: String?, trustedApiOrigins: [String]?) {
        self.userId = userId
        self.defaultApiUrl = defaultApiUrl
        self.trustedApiOrigins = trustedApiOrigins
    }
}

/// The messages between the iPhone app and the watch over WatchConnectivity (version 1).
public enum WatchLinkMessage: Equatable, Sendable {
    /// A one-time login token for the watch's own device, optionally with its initial deployment policy.
    case credentials(homeserverUrl: URL, userId: String, loginToken: String, expiresAt: Date,
                     serverConfig: WatchServerConfig? = nil)
    /// The watch signed in as this device. `deviceKey` is the device's own Ed25519 signing key: the iPhone
    /// verifies the device only when the homeserver lists that key for it.
    case signedIn(userId: String, deviceId: String, deviceKey: String)
    /// The account's secrets bundle (cross-signing keys, key backup key) as JSON, to verify the watch's
    /// device and turn key backup on.
    case secrets(userId: String, bundle: String)
    /// The deployment's API origins, scoped to the account on the iPhone.
    case serverConfig(userId: String, defaultApiUrl: String?, trustedApiOrigins: [String]?)
    /// Sign the watch out.
    case signOut

    public init?(dictionary: [String: Any]) {
        guard (dictionary["v"] as? NSNumber)?.intValue == 1 else { return nil }
        switch dictionary["kind"] as? String {
        case "credentials":
            guard let urlText = dictionary["homeserverUrl"] as? String,
                  let url = URL(string: urlText), let scheme = url.scheme, ["http", "https"].contains(scheme), url.host != nil,
                  let userId = dictionary["userId"] as? String, Self.isUserId(userId),
                  let token = dictionary["loginToken"] as? String, !token.isEmpty,
                  let expiresMs = (dictionary["expiresAt"] as? NSNumber)?.doubleValue,
                  let config = Self.parseServerConfig(dictionary, userId: userId) else { return nil }
            let hasPolicy = config.defaultApiUrl != nil || config.trustedApiOrigins != nil
            self = .credentials(homeserverUrl: url, userId: userId, loginToken: token,
                                expiresAt: Date(timeIntervalSince1970: expiresMs / 1000),
                                serverConfig: hasPolicy ? config : nil)
        case "signedIn":
            guard let userId = dictionary["userId"] as? String, Self.isUserId(userId),
                  let deviceId = dictionary["deviceId"] as? String, !deviceId.isEmpty,
                  let deviceKey = dictionary["deviceKey"] as? String, !deviceKey.isEmpty else { return nil }
            self = .signedIn(userId: userId, deviceId: deviceId, deviceKey: deviceKey)
        case "secrets":
            guard let userId = dictionary["userId"] as? String, Self.isUserId(userId),
                  let bundle = dictionary["bundle"] as? String, !bundle.isEmpty else { return nil }
            self = .secrets(userId: userId, bundle: bundle)
        case "serverConfig":
            guard let userId = dictionary["userId"] as? String, Self.isUserId(userId),
                  let config = Self.parseServerConfig(dictionary, userId: userId) else { return nil }
            self = .serverConfig(userId: userId, defaultApiUrl: config.defaultApiUrl,
                                 trustedApiOrigins: config.trustedApiOrigins)
        case "signOut":
            self = .signOut
        default:
            return nil
        }
    }

    public var dictionary: [String: Any] {
        switch self {
        case let .credentials(url, userId, token, expiresAt, config):
            var message: [String: Any] = [
                "v": 1, "kind": "credentials", "homeserverUrl": url.absoluteString, "userId": userId,
                "loginToken": token, "expiresAt": expiresAt.timeIntervalSince1970 * 1000,
            ]
            message["defaultApiUrl"] = config?.defaultApiUrl
            message["trustedApiOrigins"] = config?.trustedApiOrigins
            return message
        case let .signedIn(userId, deviceId, deviceKey):
            return ["v": 1, "kind": "signedIn", "userId": userId, "deviceId": deviceId, "deviceKey": deviceKey]
        case let .secrets(userId, bundle):
            return ["v": 1, "kind": "secrets", "userId": userId, "bundle": bundle]
        case let .serverConfig(userId, defaultApiUrl, trustedApiOrigins):
            var message: [String: Any] = ["v": 1, "kind": "serverConfig", "userId": userId]
            if let defaultApiUrl { message["defaultApiUrl"] = defaultApiUrl }
            if let trustedApiOrigins { message["trustedApiOrigins"] = trustedApiOrigins }
            return message
        case .signOut:
            return ["v": 1, "kind": "signOut"]
        }
    }

    private static func parseServerConfig(_ dictionary: [String: Any], userId: String) -> WatchServerConfig? {
        let defaultApiUrl = dictionary["defaultApiUrl"]
        let trustedApiOrigins = dictionary["trustedApiOrigins"]
        guard defaultApiUrl == nil || defaultApiUrl is String,
              trustedApiOrigins == nil || trustedApiOrigins is [String] else { return nil }
        return WatchServerConfig(userId: userId, defaultApiUrl: defaultApiUrl as? String,
                                 trustedApiOrigins: trustedApiOrigins as? [String])
    }

    private static func isUserId(_ value: String) -> Bool {
        value.hasPrefix("@") && value.dropFirst().contains(":") && !value.contains(" ")
    }
}
