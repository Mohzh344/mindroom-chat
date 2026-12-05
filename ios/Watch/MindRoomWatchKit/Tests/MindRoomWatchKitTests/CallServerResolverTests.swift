import Foundation
import XCTest
@testable import MindRoomWatchKit

final class CallServerResolverTests: XCTestCase {
    private let viewer = "@me:example.org"
    private let agent = "@mindroom_dev:example.org"
    private let otherAgent = "@mindroom_ops:example.org"
    private let defaultOrigin = "https://api.example.org"
    private let preferredOrigin = "https://preferred.example.org"

    func testAutoDiscoversWithoutDeploymentPolicy() throws {
        let wire = #"""
        [
          {"type":"m.room.member","sender":"@mindroom_dev:example.org","state_key":"@mindroom_dev:example.org","content":{"membership":"join"}},
          {"type":"io.mindroom.server","sender":"@mindroom_dev:example.org","state_key":"@mindroom_dev:example.org","origin_server_ts":100,
           "content":{"api_origin":" HTTPS://API.EXAMPLE.ORG:443/ ","computer":false}}
        ]
        """#
        let state = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(wire.utf8)) as? [JSON])
        let expected = ResolvedCallServer(origin: defaultOrigin, requiresAudienceBinding: true)
        XCTAssertEqual(CallServerResolver.resolve(state: state, userId: viewer, config: nil), expected)
        for defaultApiUrl in [nil, "", " \t\n"] as [String?] {
            XCTAssertEqual(resolve(state, defaultApiUrl: defaultApiUrl), expected)
        }
        XCTAssertNil(CallServerResolver.resolve(state: [member(agent)], userId: viewer, config: nil))
    }

    func testRequiresViewerHomeserverAndRejectsWrongAccountConfig() {
        let state = [member(agent), published(agent, origin: defaultOrigin)]
        for invalidViewer in ["me:example.org", "@:example.org", "@me:"] {
            XCTAssertNil(CallServerResolver.resolve(state: state, userId: invalidViewer, config: nil))
        }
        let wrongAccount = WatchServerConfig(userId: "@other:example.org", defaultApiUrl: nil, trustedApiOrigins: nil)
        XCTAssertNil(CallServerResolver.resolve(state: state, userId: viewer, config: wrongAccount))
    }

    func testEmptyOrUnusableDeploymentPolicyFailsClosed() {
        let state = [member(agent), published(agent, origin: defaultOrigin)]
        XCTAssertNil(resolve(state, allowed: []))
        XCTAssertNil(resolve(state, allowed: ["http://public.example.org"]))
        for unusableDefault in ["http://localhost:8765", "https://api.example.org/path"] {
            XCTAssertNil(resolve(state, defaultApiUrl: unusableDefault), unusableDefault)
            XCTAssertEqual(resolve(state, defaultApiUrl: unusableDefault, allowed: [defaultOrigin]),
                           ResolvedCallServer(origin: defaultOrigin, requiresAudienceBinding: true))
        }
    }

    func testExplicitDefaultDoesNotRequireAudienceBinding() {
        let state = [member(agent), published(agent, origin: defaultOrigin)]
        XCTAssertEqual(resolve(state, allowed: ["https://api.example.org/"]),
                       ResolvedCallServer(origin: defaultOrigin, requiresAudienceBinding: true))
        XCTAssertEqual(resolve(state, defaultApiUrl: defaultOrigin),
                       ResolvedCallServer(origin: defaultOrigin, requiresAudienceBinding: false))
        XCTAssertEqual(resolve(state, defaultApiUrl: "https://API.EXAMPLE.ORG:443/", allowed: []),
                       ResolvedCallServer(origin: defaultOrigin, requiresAudienceBinding: false))
    }

    func testPicksNewestAuthorizedOriginNotNewestUnapprovedPublication() {
        let unlistedOrigin = "https://unlisted.example.org"
        let state = [member(agent), member(otherAgent), member("@mindroom_extra:example.org"),
                     published(otherAgent, origin: preferredOrigin, ts: 20),
                     published(agent, origin: defaultOrigin, ts: 10),
                     published("@mindroom_extra:example.org", origin: unlistedOrigin, ts: 30)]
        XCTAssertEqual(CallServerResolver.resolve(state: state, userId: viewer, config: nil),
                       ResolvedCallServer(origin: unlistedOrigin, requiresAudienceBinding: true))
        XCTAssertEqual(resolve(state, defaultApiUrl: defaultOrigin, allowed: ["HTTPS://PREFERRED.EXAMPLE.ORG:443/"]),
                       ResolvedCallServer(origin: preferredOrigin, requiresAudienceBinding: true))
        XCTAssertEqual(resolve(state, defaultApiUrl: defaultOrigin),
                       ResolvedCallServer(origin: defaultOrigin, requiresAudienceBinding: false))
        XCTAssertNil(resolve(state, allowed: ["https://preferred.example.org:8448"]))
    }

    func testPublicationMustBeSelfAuthoredAndFromAnAgentWithKnownJoinedMembership() {
        let foreign = "@mindroom_dev:elsewhere.org"
        let plain = "@ordinary:example.org"
        let leave = [member(agent, membership: "leave"), published(agent, origin: preferredOrigin)]
        let invite = [member(agent, membership: "invite"), published(agent, origin: preferredOrigin)]
        let unknown = [published(agent, origin: preferredOrigin)]
        let foreignState = [member(foreign), published(foreign, origin: preferredOrigin)]
        let plainState = [member(plain), published(plain, origin: preferredOrigin)]
        let ineligibleAgents = [leave, invite, unknown, foreignState, plainState]
        let forged = [member(agent), member(otherAgent), published(agent, stateKey: otherAgent, origin: preferredOrigin)]
        var redacted = published(agent, origin: preferredOrigin)
        redacted["unsigned"] = ["redacted_because": ["type": "m.room.redaction"]]
        for ineligible in ineligibleAgents + [forged, [member(agent), redacted]] {
            XCTAssertNil(CallServerResolver.resolve(state: ineligible, userId: viewer, config: nil))
            XCTAssertNil(resolve(ineligible, allowed: [preferredOrigin]))
        }
        for ineligible in ineligibleAgents {
            XCTAssertNil(resolve(ineligible, defaultApiUrl: defaultOrigin))
        }
        XCTAssertEqual(resolve([member(agent)], defaultApiUrl: defaultOrigin, allowed: []),
                       ResolvedCallServer(origin: defaultOrigin, requiresAudienceBinding: false))
        // A configured default can be used without a publication, but an allowlisted secondary cannot.
        XCTAssertNil(resolve([member(agent)], allowed: [preferredOrigin]))
    }

    func testTrustedRosterCanAuthorizePublishersOnlyUnderExplicitPolicy() {
        let router = "@router:example.org"
        let custom = "@custom:example.org"
        let foreign = "@custom:elsewhere.org"
        let trust: [JSON] = [
            ["type": "m.room.power_levels", "state_key": "", "content": ["users": [router: 100]]],
            ["type": "io.mindroom.router", "state_key": "", "sender": router, "content": ["user_id": router]],
            ["type": "io.mindroom.accounts", "state_key": router, "sender": router,
             "content": ["accounts": [custom, foreign]]],
        ]
        let state = trust + [member(foreign),
                             published(foreign, origin: defaultOrigin, ts: 40),
                             published(router, origin: defaultOrigin, ts: 50)]
        let withTrustedAgent = state + [member(custom), published(custom, origin: preferredOrigin, ts: 30)]
        let prefixed = "@MiNdRoOm_dev:example.org"
        let prefixedState = [member(prefixed), published(prefixed, origin: defaultOrigin, ts: 10)]
        let unset = WatchServerConfig(userId: viewer, defaultApiUrl: nil, trustedApiOrigins: nil)
        for config in [nil, unset] {
            XCTAssertNil(CallServerResolver.resolve(state: withTrustedAgent, userId: viewer, config: config))
            XCTAssertEqual(CallServerResolver.resolve(state: withTrustedAgent + prefixedState, userId: viewer, config: config),
                           ResolvedCallServer(origin: defaultOrigin, requiresAudienceBinding: true))
        }
        XCTAssertNil(resolve(state + prefixedState, defaultApiUrl: defaultOrigin, allowed: [preferredOrigin]))
        XCTAssertEqual(resolve(withTrustedAgent + prefixedState, defaultApiUrl: defaultOrigin, allowed: [preferredOrigin]),
                       ResolvedCallServer(origin: preferredOrigin, requiresAudienceBinding: true))
    }

    func testHomeserverComparisonKeepsPortAndIPv6ServerNameIntact() {
        let viewer = "@me:[fd00::10]:8448"
        let safe = "@mindroom_dev:[fd00::10]:8448"
        let wrongPort = "@mindroom_dev:[fd00::10]:8449"
        let config = WatchServerConfig(userId: viewer, defaultApiUrl: nil, trustedApiOrigins: [preferredOrigin])
        let state = [member(wrongPort), published(wrongPort, origin: preferredOrigin)]
        XCTAssertNil(CallServerResolver.resolve(state: state, userId: viewer, config: config))
        XCTAssertEqual(CallServerResolver.resolve(state: state + [member(safe), published(safe, origin: preferredOrigin)],
                                                   userId: viewer, config: config),
                       ResolvedCallServer(origin: preferredOrigin, requiresAudienceBinding: true))
    }

    func testCanonicalOriginsAndPrivateIPHTTP() {
        let cases = [
            (" HTTPS://API.Example.org:0443/\n", "https://api.example.org"),
            ("https://api.example.org.:8448/", "https://api.example.org.:8448"),
            ("http://10.1.2.3:80/", "http://10.1.2.3"),
            ("http://172.31.255.254:8765/", "http://172.31.255.254:8765"),
            ("http://192.168.0.4", "http://192.168.0.4"),
            ("http://[FD00:0:0:8:0:0:0:2]:80/", "http://[fd00:0:0:8::2]"),
            ("https://[::FFFF:7f0:1]", "https://[::ffff:7f0:1]"),
            ("https://[2001:0DB8:0:0:1:0:0:2]", "https://[2001:db8::1:0:0:2]"),
        ]
        for (input, output) in cases {
            XCTAssertEqual(CallServerResolver.normalizeOrigin(input), output, input)
        }
    }

    func testLoopbackIsRejectedForHTTPSAndHTTPUnlessExplicitlyEnabled() {
        let loopbacks = ["localhost", "LOCALHOST.", "api.localhost", "127.0.0.1", "127.42.0.2", "127.0.0.200.",
                         "[::1]", "[0:0:0:0:0:0:0:1]", "[::ffff:127.0.0.2]", "[::FFFF:7FFF:FFFF]"]
        for host in loopbacks {
            for scheme in ["https", "http"] {
                let origin = "\(scheme)://\(host):8765/"
                XCTAssertNil(CallServerResolver.normalizeOrigin(origin), origin)
                XCTAssertNotNil(CallServerResolver.normalizeOrigin(origin, allowLoopback: true), origin)
            }
        }
        let origin = "http://localhost:8765"
        let state = [member(agent), published(agent, origin: origin)]
        XCTAssertNil(CallServerResolver.resolve(state: state, userId: viewer, config: nil))
        XCTAssertEqual(CallServerResolver.resolve(state: state, userId: viewer, config: nil, allowLoopback: true),
                       ResolvedCallServer(origin: origin, requiresAudienceBinding: true))
        XCTAssertNil(resolve(state, defaultApiUrl: origin, allowed: [origin]))
        XCTAssertEqual(resolve(state, allowed: [origin], allowLoopback: true),
                       ResolvedCallServer(origin: origin, requiresAudienceBinding: true))
    }

    func testAutoDiscoveryRejectsPublicHTTP() {
        let state = [member(agent), published(agent, origin: "http://api.example.org")]
        XCTAssertNil(CallServerResolver.resolve(state: state, userId: viewer, config: nil))
    }

    func testRefusesNonOriginsPublicHTTPAndAmbiguousHosts() {
        for input in [
            "", "api.example.org", "ftp://api.example.org", "https://", "https:///", "https://:443", "https://api.example.org:",
            "https://api.example.org:65536", "https://api.example.org:0", "https://user:password@api.example.org",
            "https://@api.example.org", "https://api.example.org/a", "https://api.example.org//", "https://api.example.org/?",
            "https://api.example.org/#", "https://api.example.org/?key=value", "https://api.example.org\\@other.example.org",
            "http://api.example.org", "http://8.8.8.8", "http://172.32.0.1", "http://169.254.169.254", "http://[fe80::1]",
            "https://127.1", "https://2130706433", "https://0x7f000001", "https://0177.0.0.1", "https://%31%32%37.0.0.1",
            "https://[fd00::1\0hidden]", "https://[fe80::1%25en0]", "https://[::1]elsewhere.org",
        ] {
            XCTAssertNil(CallServerResolver.normalizeOrigin(input, allowLoopback: true), input)
        }
    }

    private func resolve(_ state: [JSON], defaultApiUrl: String? = nil, allowed: [String]? = nil,
                         allowLoopback: Bool = false) -> ResolvedCallServer? {
        let config = WatchServerConfig(userId: viewer, defaultApiUrl: defaultApiUrl, trustedApiOrigins: allowed)
        return CallServerResolver.resolve(state: state, userId: viewer, config: config, allowLoopback: allowLoopback)
    }

    private func member(_ id: String, membership: String = "join") -> JSON {
        ["type": "m.room.member", "sender": id, "state_key": id, "content": ["membership": membership]]
    }

    private func published(_ sender: String, stateKey: String? = nil, origin: String, ts: Int = 1) -> JSON {
        ["type": "io.mindroom.server", "sender": sender, "state_key": stateKey ?? sender,
         "content": ["api_origin": origin], "origin_server_ts": ts]
    }
}
