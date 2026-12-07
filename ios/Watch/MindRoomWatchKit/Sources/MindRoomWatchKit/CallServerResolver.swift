import Darwin
import Foundation

public struct ResolvedCallServer: Equatable, Sendable {
    public let origin: String
    public let requiresAudienceBinding: Bool

    public init(origin: String, requiresAudienceBinding: Bool) {
        self.origin = origin
        self.requiresAudienceBinding = requiresAudienceBinding
    }
}

public enum CallServerResolver {
    public static func resolve(state: [JSON], userId: String, config: WatchServerConfig?,
                               allowLoopback: Bool = false) -> ResolvedCallServer? {
        // No config means the iPhone's policy is unknown, not that it permits discovery.
        guard let server = homeserver(userId), let config, config.userId == userId else { return nil }
        let defaultApiUrl = config.defaultApiUrl?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let hasAllowlist = config.trustedApiOrigins != nil || !defaultApiUrl.isEmpty
        let configuredDefault = normalizeOrigin(defaultApiUrl, allowLoopback: allowLoopback)
        var allowed = Set((config.trustedApiOrigins ?? []).compactMap { normalizeOrigin($0, allowLoopback: allowLoopback) })
        if let configuredDefault { allowed.insert(configuredDefault) }
        // An explicit but unusable policy must not fall back to discovery.
        guard !hasAllowlist || !allowed.isEmpty else { return nil }

        // As on iPhone, a room roster alone cannot authorize a new API origin.
        let trusted = hasAllowlist ? TrustedAccounts.inRoom(state: state) : []
        var agents = Set<String>()
        for event in state where event["type"] as? String == "m.room.member" {
            guard let id = event["state_key"] as? String, homeserver(id) == server,
                  trusted.isEmpty ? id.lowercased().hasPrefix("@mindroom_") : trusted.contains(id) else { continue }
            if event.content["membership"] as? String == "join" { agents.insert(id) } else { agents.remove(id) }
        }
        guard !agents.isEmpty else { return nil }

        let published = state.compactMap { event -> (origin: String, timestamp: Int)? in
            guard event["type"] as? String == "io.mindroom.server", !event.isRedacted,
                  let sender = event["sender"] as? String, sender == event["state_key"] as? String,
                  agents.contains(sender), let value = event.content["api_origin"] as? String,
                  let origin = normalizeOrigin(value, allowLoopback: allowLoopback),
                  !hasAllowlist || allowed.contains(origin) else { return nil }
            return (origin, jsonExactInt(event["origin_server_ts"]) ?? 0)
        }.max { $0.timestamp < $1.timestamp }

        if let published {
            return ResolvedCallServer(origin: published.origin, requiresAudienceBinding: published.origin != configuredDefault)
        }
        return configuredDefault.map { ResolvedCallServer(origin: $0, requiresAudienceBinding: false) }
    }

    /// A canonical HTTPS or literal private-IP HTTP origin, not a URL with credentials, a path, or a query.
    public static func normalizeOrigin(_ value: String, allowLoopback: Bool = false) -> String? {
        let value = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let delimiter = value.range(of: "://") else { return nil }
        let scheme = value[..<delimiter.lowerBound].lowercased()
        guard scheme == "https" || scheme == "http" else { return nil }
        let rest = value[delimiter.upperBound...]
        let authority = rest.hasSuffix("/") ? rest.dropLast() : rest
        guard let (host, port) = parseAuthority(authority),
              allowLoopback || host.scope != .loopback,
              scheme == "https" || host.scope != .remote else { return nil }
        let defaultPort = scheme == "https" ? 443 : 80
        let suffix = port.flatMap { $0 == defaultPort ? nil : ":\($0)" } ?? ""
        return "\(scheme)://\(host.name)\(suffix)"
    }

    private static func homeserver(_ userId: String) -> Substring? {
        guard userId.first == "@", let colon = userId.firstIndex(of: ":"),
              colon > userId.index(after: userId.startIndex) else { return nil }
        let server = userId[userId.index(after: colon)...]
        return server.isEmpty ? nil : server
    }

    private enum Scope { case loopback, privateIP, remote }

    private struct Host {
        let name: String
        let scope: Scope
    }

    /// Parse only a literal authority. URL parsers can repair malformed URLs or interpret noncanonical IPv4
    /// spellings differently, which would undermine the authorization comparison.
    private static func parseAuthority(_ authority: Substring) -> (Host, Int?)? {
        let host: Host?
        let suffix: Substring
        if authority.first == "[", let bracket = authority.firstIndex(of: "]") {
            host = ipv6(authority[authority.index(after: authority.startIndex)..<bracket])
            suffix = authority[authority.index(after: bracket)...]
        } else {
            let end = authority.firstIndex(of: ":") ?? authority.endIndex
            host = hostname(authority[..<end])
            suffix = authority[end...]
        }
        guard let host else { return nil }
        if suffix.isEmpty { return (host, nil) }
        guard suffix.first == ":", let port = decimal(suffix.dropFirst()), (1...65_535).contains(port) else { return nil }
        return (host, port)
    }

    private static func decimal(_ text: Substring) -> Int? {
        guard !text.isEmpty, text.utf8.allSatisfy({ (48...57).contains($0) }) else { return nil }
        return Int(text)
    }

    private static func hostname(_ raw: Substring) -> Host? {
        // An absolute DNS name (trailing dot) has the same loopback semantics, but is a distinct HTTPS origin.
        let bare = raw.hasSuffix(".") ? raw.dropLast() : raw
        let labels = bare.split(separator: ".", omittingEmptySubsequences: false)
        guard let last = labels.last, labels.allSatisfy({ label in
            !label.isEmpty && label.utf8.allSatisfy {
                (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45
            }
        }) else { return nil }

        let octets = labels.compactMap { decimal($0).flatMap { UInt8(exactly: $0) } }
        if labels.count == 4, octets.count == 4, let first = octets.first {
            let address = octets.map { String($0) }.joined(separator: ".")
            guard address == bare else { return nil } // No octal or other leading-zero spellings.
            let second = octets[1]
            let privateIP = first == 10 || (first == 172 && (16...31).contains(second)) || (first == 192 && second == 168)
            return Host(name: address, scope: first == 127 ? .loopback : privateIP ? .privateIP : .remote)
        }

        // Reject ambiguous address spellings rather than handing them to DNS or to a URL parser (127.1,
        // 2130706433, 0x7f000001, etc.). Such spellings aren't valid DNS hosts under browser URL rules either.
        let lastLabel = last.lowercased()
        if lastLabel.utf8.allSatisfy({ (48...57).contains($0) }) ||
            (lastLabel.hasPrefix("0x") && lastLabel.dropFirst(2).allSatisfy(\.isHexDigit)) { return nil }

        let name = bare.lowercased()
        let loopback = name == "localhost" || name.hasSuffix(".localhost")
        return Host(name: raw.lowercased(), scope: loopback ? .loopback : .remote)
    }

    private static func ipv6(_ host: Substring) -> Host? {
        // In particular, don't let an embedded NUL truncate the address passed to inet_pton.
        guard host.allSatisfy({ $0.isHexDigit || $0 == ":" || $0 == "." }) else { return nil }
        var bytes = [UInt8](repeating: 0, count: 16)
        let parsed = String(host).withCString { input in
            bytes.withUnsafeMutableBytes { inet_pton(AF_INET6, input, $0.baseAddress) == 1 }
        }
        guard parsed else { return nil }
        let words = stride(from: 0, to: 16, by: 2).map { UInt16(bytes[$0]) << 8 | UInt16(bytes[$0 + 1]) }
        let loopback = words.prefix(7).allSatisfy { $0 == 0 } && words[7] == 1
        let mappedLoopback = words.prefix(5).allSatisfy { $0 == 0 } && words[5] == 0xffff && bytes[12] == 127
        let scope: Scope = loopback || mappedLoopback ? .loopback : (bytes[0] & 0xfe) == 0xfc ? .privateIP : .remote
        return Host(name: "[\(ipv6Presentation(words))]", scope: scope)
    }

    /// IPv6's canonical all-hex origin form (also for IPv4-mapped hosts). Compress the first longest zero run.
    private static func ipv6Presentation(_ words: [UInt16]) -> String {
        let fields = words.map { String($0, radix: 16) }
        var longest = 0..<0
        var index = 0
        while index < words.count {
            guard words[index] == 0 else { index += 1; continue }
            let start = index
            while index < words.count, words[index] == 0 { index += 1 }
            if index - start > longest.count { longest = start..<index }
        }
        guard longest.count >= 2 else { return fields.joined(separator: ":") }
        return fields[..<longest.lowerBound].joined(separator: ":") + "::" +
            fields[longest.upperBound...].joined(separator: ":")
    }
}
