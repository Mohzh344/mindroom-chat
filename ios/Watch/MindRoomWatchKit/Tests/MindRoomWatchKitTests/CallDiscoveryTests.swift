import Combine
import XCTest
@testable import MindRoomWatchKit

final class CallDiscoveryTests: XCTestCase {
    private let server = ResolvedCallServer(origin: "https://calls.example.org", requiresAudienceBinding: false)
    private let disabled = CallAgentsResponse(callsEnabled: false, agents: [])

    func testRoomAvailabilityIncludesBusyVoiceAgentsButNotDisabledOrVoicelessRooms() {
        let busy = CallAgent(agentName: "busy", userId: "@busy:example.org", displayName: "Busy", voiceAvailable: true, busy: true)
        let offline = CallAgent(agentName: "offline", userId: "@offline:example.org", displayName: "Offline", voiceAvailable: false, busy: false)
        let ready = CallAgent(agentName: "ready", userId: "@ready:example.org", displayName: "Ready", voiceAvailable: true, busy: false)

        XCTAssertTrue(CallAgentsResponse(callsEnabled: true, agents: [busy, offline]).hasVoiceAgents)
        XCTAssertFalse(CallAgentsResponse(callsEnabled: true, agents: [offline]).hasVoiceAgents)
        XCTAssertFalse(CallAgentsResponse(callsEnabled: true, agents: []).hasVoiceAgents)
        XCTAssertFalse(CallAgentsResponse(callsEnabled: false, agents: [ready]).hasVoiceAgents)
        XCTAssertEqual([busy, offline, ready].filter(\.canCall), [ready])
    }

    @MainActor
    func testRoomAndThreadSharePendingRefreshAndKeepThePreviousResponseWhileLoading() async throws {
        let disabled = self.disabled
        let discovery = CallDiscovery()
        XCTAssertNil(discovery.refresh { _ in XCTFail("No trusted server"); return disabled })
        discovery.useServer(server)
        let initial = try XCTUnwrap(discovery.refresh { _ in disabled })
        await initial.value
        XCTAssertEqual(discovery.state.response, disabled)

        let updated = CallAgentsResponse(callsEnabled: true, agents: [])
        let refresh = try XCTUnwrap(discovery.refresh { _ in updated })
        let shared = try XCTUnwrap(discovery.refresh { _ in XCTFail("Duplicate lookup"); return disabled })
        XCTAssertEqual(discovery.state.response, disabled)
        await refresh.value
        await shared.value
        XCTAssertEqual(discovery.state.response, updated)
    }

    @MainActor
    func testOriginAndAudiencePolicyChangesClearCacheAndRejectLateReplies() async throws {
        let disabled = self.disabled
        let discovery = CallDiscovery()
        discovery.useServer(server)
        let initial = try XCTUnwrap(discovery.refresh { _ in disabled })
        await initial.value

        var pending: Task<Void, Never>?
        var finishOldFetch: CheckedContinuation<CallAgentsResponse, Never>?
        await withCheckedContinuation { (started: CheckedContinuation<Void, Never>) in
            pending = discovery.refresh { _ in
                await withCheckedContinuation {
                    finishOldFetch = $0
                    started.resume()
                }
            }
        }
        discovery.useServer(ResolvedCallServer(origin: server.origin, requiresAudienceBinding: true))
        XCTAssertNil(discovery.state.response)
        let newServer = ResolvedCallServer(origin: "https://other.example.org", requiresAudienceBinding: true)
        discovery.useServer(newServer)
        let newResponse = CallAgentsResponse(callsEnabled: true, agents: [])
        let fresh = try XCTUnwrap(discovery.refresh { server in
            XCTAssertEqual(server, newServer)
            return newResponse
        })
        await fresh.value
        finishOldFetch?.resume(returning: disabled)
        await pending?.value
        XCTAssertEqual(discovery.state.server, newServer)
        XCTAssertEqual(discovery.state.response, newResponse)
    }

    @MainActor
    func testConfigAndStateRefreshRestartARequestEvenWhenTheOriginIsUnchanged() async throws {
        let discovery = CallDiscovery()
        discovery.useServer(server)
        let old = try XCTUnwrap(discovery.refresh { _ in throw CancellationError() })
        let updated = CallAgentsResponse(callsEnabled: true, agents: [])
        let fresh = try XCTUnwrap(discovery.refresh(restart: true) { _ in updated })
        XCTAssertTrue(old.isCancelled)
        await old.value
        await fresh.value
        XCTAssertEqual(discovery.state.response, updated)
    }

    private static let enabled = CallAgentsResponse(callsEnabled: true, agents: [
        CallAgent(agentName: "atlas", userId: "@atlas:example.org", displayName: "Atlas", voiceAvailable: true, busy: false),
    ])

    @MainActor
    func testTransientFailureKeepsConfirmedAvailabilityUntilAConfirmedDisable() async throws {
        let enabled = Self.enabled
        let disabled = self.disabled
        let discovery = CallDiscovery()
        XCTAssertFalse(discovery.state.offersCalls)
        discovery.useServer(server)
        XCTAssertTrue(discovery.state.offersCalls, "A trusted route may open the picker before discovery finishes")
        let initial = try XCTUnwrap(discovery.refresh { _ in enabled })
        await initial.value
        let failure = try XCTUnwrap(discovery.refresh { _ in throw URLError(.timedOut) })
        await failure.value
        XCTAssertEqual(discovery.state.response, enabled)
        XCTAssertTrue(discovery.state.offersCalls)
        XCTAssertNotNil(discovery.state.error)
        let confirmedDisable = try XCTUnwrap(discovery.refresh { _ in disabled })
        await confirmedDisable.value
        XCTAssertEqual(discovery.state.response, disabled)
        XCTAssertFalse(discovery.state.offersCalls)
        XCTAssertNil(discovery.state.error)
    }

    @MainActor
    func testVisibleDirectoryRetriesStartupFailureAndRecoversWithoutARoomStateRead() async {
        let discovery = CallDiscovery(retryAfter: .milliseconds(5))
        discovery.useServer(server)
        let recovered = expectation(description: "automatic retry publishes recovery")
        let subscription = discovery.$state.filter { $0.response == Self.enabled }.sink { _ in recovered.fulfill() }
        var attempts = 0
        let watcher = Task {
            await discovery.watch { _ in
                attempts += 1
                if attempts == 1 { throw URLError(.timedOut) }
                return Self.enabled
            }
        }
        await fulfillment(of: [recovered], timeout: 1)
        watcher.cancel()
        await watcher.value
        subscription.cancel()
        XCTAssertEqual(attempts, 2)
        XCTAssertTrue(discovery.state.offersCalls)
        XCTAssertNil(discovery.state.error)
    }

    @MainActor
    func testLeavingTheLastVisibleScreenCancelsItsInFlightFetch() async {
        let discovery = CallDiscovery()
        discovery.useServer(server)
        let started = expectation(description: "lookup started")
        let canceled = expectation(description: "lookup canceled")
        let watcher = Task {
            await discovery.watch { _ in
                started.fulfill()
                do { try await Task.sleep(for: .seconds(30)) }
                catch { canceled.fulfill(); throw error }
                return Self.enabled
            }
        }
        await fulfillment(of: [started], timeout: 1)
        watcher.cancel()
        await watcher.value
        await fulfillment(of: [canceled], timeout: 1)
        XCTAssertNil(discovery.state.error)
    }
}
