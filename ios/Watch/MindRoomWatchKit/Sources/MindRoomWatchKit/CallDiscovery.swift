import Combine
import Foundation

/// One room's latest call directory, shared by the room, its threads, and the picker.
@MainActor
public final class CallDiscovery {
    public struct State: Equatable, Sendable {
        public fileprivate(set) var server: ResolvedCallServer?
        public fileprivate(set) var response: CallAgentsResponse?
        public fileprivate(set) var error: String?
        public fileprivate(set) var unavailable = false

        /// A trusted route can open the picker while discovery is starting or after a transient failure.
        /// Hide it once the homeserver cannot bind tokens or the directory confirms no voice agents.
        public var offersCalls: Bool { server != nil && !unavailable && response?.hasVoiceAgents != false }
    }

    public typealias Fetch = @MainActor (ResolvedCallServer) async throws -> CallAgentsResponse

    @Published public private(set) var state = State()
    private let clock = ContinuousClock()
    private let retryAfter: Duration
    private let refreshAfter: Duration
    private var nextRead: ContinuousClock.Instant?
    private var load: Task<Void, Never>?
    private var wake: Task<Void, Never>?
    private var observers = 0

    public init(retryAfter: Duration = .seconds(12), refreshAfter: Duration = .seconds(30)) {
        self.retryAfter = retryAfter
        self.refreshAfter = refreshAfter
    }

    deinit {
        load?.cancel()
        wake?.cancel()
    }

    public func useServer(_ server: ResolvedCallServer?) {
        guard state.server != server else { return }
        cancelWork()
        nextRead = nil
        state = State(server: server)
    }

    /// Keep the shared directory fresh only while at least one foreground screen needs it.
    /// The stream has no values: canceling the view task ends the subscription.
    public func watch(using fetch: @escaping Fetch) async {
        guard !Task.isCancelled else { return }
        observers += 1
        defer {
            observers -= 1
            if observers == 0 { cancelWork() }
        }
        refresh(ifDue: true, using: fetch)
        for await _ in AsyncStream<Void>(bufferingPolicy: .bufferingNewest(0), { _ in }) {}
    }

    /// Trust changes invalidate an in-flight lookup, even if the resulting origin is unchanged.
    public func trustChanged(using fetch: @escaping Fetch) {
        nextRead = nil
        if observers > 0 { refresh(restart: true, using: fetch) }
    }

    @discardableResult
    public func refresh(restart: Bool = false, ifDue: Bool = false, using fetch: @escaping Fetch) -> Task<Void, Never>? {
        guard let server = state.server, !ifDue || observers > 0 else { return nil }
        if let load {
            if !restart { return load }
            load.cancel()
        }
        if ifDue, let nextRead, clock.now < nextRead {
            schedule(using: fetch)
            return nil
        }
        wake?.cancel()
        wake = nil
        let task = Task { [weak self] in
            let result: Result<CallAgentsResponse, Error>
            do {
                try Task.checkCancellation()
                result = .success(try await fetch(server))
            } catch { result = .failure(error) }
            guard let self, !Task.isCancelled else { return }
            load = nil
            var next = state
            switch result {
            case let .success(response):
                next.response = response
                next.error = nil
                next.unavailable = false
                nextRead = clock.now.advanced(by: refreshAfter)
            case let .failure(error):
                next.error = error.localizedDescription
                if (error as? CallConnectionError) == .unboundHomeserver {
                    next.unavailable = true
                    next.response = nil
                    nextRead = nil
                } else {
                    nextRead = next.unavailable ? nil : clock.now.advanced(by: retryAfter)
                }
            }
            if state != next { state = next }
            if nextRead != nil { schedule(using: fetch) }
        }
        load = task
        return task
    }

    private func schedule(using fetch: @escaping Fetch) {
        guard observers > 0, wake == nil, let nextRead else { return }
        wake = Task { [weak self, clock] in
            do { try await clock.sleep(until: nextRead) } catch { return }
            guard let self, !Task.isCancelled else { return }
            wake = nil
            refresh(using: fetch)
        }
    }

    private func cancelWork() {
        load?.cancel()
        load = nil
        wake?.cancel()
        wake = nil
    }
}
