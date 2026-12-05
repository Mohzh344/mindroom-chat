import Foundation

public enum NotificationSenderName {
    public static func fallbackDisplayName(for userId: String) -> String {
        let trimmed = userId.trimmingCharacters(in: .whitespacesAndNewlines)
        let bare = trimmed.hasPrefix("@") ? trimmed.dropFirst() : trimmed[...]
        guard let localpart = bare.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false).first,
              !localpart.isEmpty else { return trimmed }
        let agentPrefix = "mindroom_"
        return localpart.hasPrefix(agentPrefix) ? localpart.dropFirst(agentPrefix.count).capitalized : String(localpart)
    }

    public static func resolve(
        sender: String, memberDisplayName: String?, userInfo: [AnyHashable: Any], fallbackTitle: String? = nil
    ) -> String {
        if let name = trimmedNonEmpty(memberDisplayName) { return name }
        let trimmedSender = trimmedNonEmpty(sender) ?? ""
        let payloadSender = trimmedNonEmpty(userInfo["sender"] as? String)
        let payloadMatchesSender = payloadSender == nil || (!trimmedSender.isEmpty && payloadSender == trimmedSender)
        if payloadMatchesSender {
            if let name = trimmedNonEmpty(userInfo["sender_display_name"] as? String) { return name }
            // The gateway can use the raw Matrix ID as the title, truncated to fit the push.
            if isGatewayFormatted(userInfo["mindroom_plain"]), let title = trimmedNonEmpty(fallbackTitle),
               title != trimmedSender, !(trimmedSender.hasPrefix("@") && trimmedSender.hasPrefix(title)) {
                return title
            }
        }
        return fallbackDisplayName(for: trimmedSender)
    }

    private static func trimmedNonEmpty(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return nil }
        return trimmed
    }

    private static func isGatewayFormatted(_ value: Any?) -> Bool {
        jsonBool(value) == true || jsonExactInt(value) == 1
    }
}
