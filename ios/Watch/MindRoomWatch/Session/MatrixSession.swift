import Combine
import Foundation
import MatrixRustSDK
import MindRoomWatchKit
import os

private let log = Logger(subsystem: "chat.mindroom.app.watchkitapp", category: "session")

/// The watch's Matrix account: signs in with the iPhone's login token, restores, syncs, signs out.
@MainActor
final class MatrixSession: ObservableObject {
    /// The app's session, for the notification controller and actions, which run in the app's process.
    static weak var shared: MatrixSession?

    enum State {
        case signedOut
        case connecting
        /// The login token ran out or was used: connect again from the iPhone.
        case expired
        case signedIn(Client)
        /// With what went wrong, for the person to pass on: a watch's log is out of reach.
        case failed(String)
    }

    @Published private(set) var state: State = .signedOut
    @Published private(set) var syncState: SyncServiceState = .idle
    @Published private(set) var serverConfig: WatchServerConfig?
    var isSyncUnavailable: Bool { [.offline, .error, .terminated].contains(syncState) }
    private(set) var apiSession = MindRoomAPISession()
    private(set) var syncService: SyncService?
    private var credential: Session?
    private var handles: [TaskHandle] = []
    private var syncPaused = false
    private var syncChange = 0
    private var callIsActive = false
    private var callObserver: AnyCancellable?
    private var callRevalidation: (id: UUID, task: Task<Void, Never>)?
    /// The last session change queued: connecting, restoring, applying config and signing out run one at a
    /// time, so two clients never open the one store and a sign-out never misses a client still starting.
    private var lastChange: Task<Void, Never>?
    /// Called with the new device (user id, device id, its Ed25519 key) after a sign-in, to tell the iPhone
    /// (WatchLink).
    var onSignedIn: ((String, String, String) -> Void)?

    var client: Client? {
        if case let .signedIn(client) = state { return client }
        return nil
    }

    init() {
        callObserver = AgentCallController.shared.$state.map { state in
            // `starting` includes microphone permission, before CallKit has given us audio time.
            if case .active = state.phase { return true }
            return false
        }.removeDuplicates().sink { [weak self] active in
            self?.callIsActive = active
            self?.updateCallRevalidation()
        }
    }

    private func serially(_ change: @escaping @MainActor () async -> Void) async {
        let previous = lastChange
        let task = Task { @MainActor in
            await previous?.value
            await change()
        }
        lastChange = task
        await task.value
    }

    /// Credentials not used yet: the sign-in runs only while the app is in front (WaitingCredentials).
    private var waiting = WaitingCredentials()
    /// Whether the app is in front, as its scene last said.
    private var inFront = false

    func connect(_ message: WatchLinkMessage) async {
        await serially {
            self.waiting.received(message)
            await self.connectWaiting()
        }
    }

    /// Asks whether the app is in front when its turn comes, not when the credentials did.
    private func connectWaiting() async {
        guard let pending = waiting.take(inFront: inFront) else { return }
        await connectNow(pending)
    }

    /// The app's scene came to the front or left it: sync follows, and credentials that waited sign in.
    func sceneChanged(inFront: Bool) async {
        self.inFront = inFront
        updateCallRevalidation()
        await setActive(inFront)
        if self.inFront, !waiting.isEmpty { await serially { await self.connectWaiting() } }
    }

    private func connectNow(_ pending: WaitingCredentials.Pending) async {
        let message = pending.message
        guard case let .credentials(homeserverUrl, userId, token, _, _) = message else { return }
        // A live session stays until the new one works: stale or repeated credentials must not sign the watch out.
        let signedIn = client != nil
        if TokenLoginRequest.isExpired(message, now: Date()) {
            if !signedIn { state = .expired }
            return
        }
        if !signedIn { state = .connecting }
        do {
            let (data, response) = try await URLSession.shared.data(for: TokenLoginRequest.make(homeserverUrl: homeserverUrl, token: token))
            let result = try TokenLoginRequest.parse(data: data, status: (response as? HTTPURLResponse)?.statusCode ?? 0, userId: userId)
            // Install the policy from pairing (or a newer staged update) before publishing .signedIn.
            // A new pairing without policy must not inherit the previous device's policy.
            let config = pending.serverConfig
            // Connecting again replaces the old device, which is logged out on the server: its client is
            // opened first when the credentials came before the app restored it.
            if client != nil || SessionStore.load() != nil {
                if client == nil { await restoreNow() }
                await endSession(logOut: true)
            }
            let session = Session(accessToken: result.accessToken, refreshToken: nil, userId: result.userId,
                                  deviceId: result.deviceId, homeserverUrl: homeserverUrl.absoluteString,
                                  oauthData: nil, slidingSyncVersion: .native)
            do { try await start(session, serverConfig: config) } catch {
                // Its store is this sign-in's alone: nothing else would ever delete it.
                SessionStore.removeStore(session)
                throw error
            }
            do { try SessionStore.save(session) } catch {
                // A session the Keychain did not keep could not be opened again: the sign-in is undone
                // (its device logged out) before the iPhone hears of it.
                await endSession(logOut: true)
                throw error
            }
            if let config {
                applyServerConfig(config)
            } else {
                ServerConfigStore.clear(userId: result.userId)
            }
            // The iPhone verifies the device by the key the watch names here, not by what the server lists.
            if let deviceKey = await client?.encryption().ed25519Key() {
                log.notice("reporting the device with key \(deviceKey, privacy: .public)")
                onSignedIn?(result.userId, result.deviceId, deviceKey)
            } else {
                log.error("the new device has no signing key to report")
            }
        } catch TokenLoginError.expired {
            if !signedIn { state = .expired }
        } catch {
            log.error("connect failed: \(String(describing: type(of: error)), privacy: .public)")
            // Only the sign-in request throws one: the token is tried again when the app next comes forward.
            if error is URLError { waiting.notSent(pending) }
            if !signedIn { state = .failed(Self.describe(error)) }
        }
    }

    /// Opens the saved session, if there is one (and none is open or opening).
    func restore() async {
        await serially { await self.restoreNow() }
    }

    private func restoreNow() async {
        guard client == nil, let session = SessionStore.load() else { return }
        // The app was deleted and installed again: the Keychain kept the session, the store with the
        // device's keys is gone. A new store would give the old device new keys, which nothing trusts:
        // the watch is signed out, and Disconnect on the iPhone deletes the device.
        guard SessionStore.hasStore(session) else {
            log.notice("the saved session has no store: signed out")
            await endSession(logOut: false)
            return
        }
        state = .connecting
        do {
            try await start(session, serverConfig: ServerConfigStore.load(userId: session.userId))
        } catch {
            log.error("restore failed: \(String(describing: error), privacy: .public)")
            state = .failed(Self.describe(error))
        }
    }

    /// The system's words for a network error, the error's own name for the rest.
    private static func describe(_ error: Error) -> String {
        error is URLError ? error.localizedDescription : String(describing: error)
    }

    /// Forgets the device on the watch and logs it out on the server when it can.
    func signOut() async {
        await serially {
            // In its turn: a sign-in still under way puts its credentials back when the network fails it.
            self.waiting.clear()
            await self.endSession(logOut: true)
        }
    }

    private func endSession(logOut: Bool) async {
        let endingClient = client
        let endingCredential = credential ?? SessionStore.load()
        let endingSync = syncService
        let endingAPI = apiSession
        let endState: State
        do {
            try SessionStore.forget()
            endState = .signedOut
        } catch {
            // Still end the revoked/abandoned call and try cleanup, but don't claim a durable sign-out.
            log.error("could not prevent session restore: \(String(describing: error), privacy: .public)")
            endState = .failed(String(localized: "Could not clear the saved session. Try disconnecting again."))
        }
        if let endingCredential { ServerConfigStore.clear(userId: endingCredential.userId) }
        credential = nil
        serverConfig = nil
        apiSession = MindRoomAPISession()
        tearDown()
        state = endState
        AgentCallController.shared.stop()
        await endingSync?.stop()
        async let revoke: Void = endingAPI.revoke()
        if logOut, let endingClient { try? await endingClient.logout() }
        if let endingCredential { SessionStore.removeStore(endingCredential) }
        await revoke
    }

    func receiveServerConfig(_ config: WatchServerConfig) async {
        await serially {
            // Credentials can wait for the foreground. Hold their config for after login, without
            // applying it to another account in the meantime.
            _ = self.waiting.stageServerConfig(config, now: Date())
            self.applyServerConfig(config)
        }
    }

    private func applyServerConfig(_ config: WatchServerConfig) {
        // The saved account can get updates before its client restores. A delayed transfer after
        // sign-out has no account to attach to.
        let activeUserId = try? client?.userId()
        guard (activeUserId ?? SessionStore.load()?.userId) == config.userId else { return }
        ServerConfigStore.save(config)
        if activeUserId == config.userId, serverConfig != config { serverConfig = config }
    }

    /// Imports the account's secrets bundle the iPhone sent: verifies this device and turns key backup on,
    /// so the account's devices trust it and messages from before it signed in decrypt.
    func importSecrets(userId: String, bundle: String) async {
        await serially { await self.importSecretsNow(userId: userId, bundle: bundle) }
    }

    private func importSecretsNow(userId: String, bundle: String) async {
        // The bundle may arrive while the app is still opening its session.
        if client == nil { await restoreNow() }
        guard let client, (try? client.userId()) == userId else {
            log.error("secrets bundle for another account or no session")
            return
        }
        do {
            let secrets = try SecretsBundleWithUserId.fromJson(userId: userId, json: bundle)
            try await client.encryption().importSecretsBundle(secretsBundle: secrets)
            log.notice("imported the secrets bundle")
        } catch {
            log.error("secrets import failed: \(String(describing: type(of: error)), privacy: .public)")
        }
    }

    /// Starts or stops sync as the app comes forward or goes to the background.
    func setActive(_ active: Bool) async {
        guard let syncService, let client else { return }
        syncChange += 1
        let change = syncChange
        if active {
            syncPaused = false
            updateCallRevalidation()
            await syncService.start()
            if syncChange == change, self.client === client { await client.enableAllSendQueues(enable: true) }
        } else {
            await syncService.stop()
            // A newer scene change or a temporary background sync can supersede this pause.
            guard syncChange == change, self.client === client else { return }
            syncPaused = true
            updateCallRevalidation()
        }
    }

    /// The call's audio keeps the app running when the wrist is down, but Matrix sync is paused.
    private func updateCallRevalidation() {
        guard !inFront, syncPaused, callIsActive, let credential else {
            cancelCallRevalidation()
            return
        }
        guard callRevalidation == nil else { return }
        let id = UUID()
        let task = Task { [weak self] in
            let reason = await MatrixDeviceRevalidation.watch(homeserver: credential.homeserverUrl,
                                                              accessToken: credential.accessToken) { request in
                try await CallNetwork.session.data(for: request)
            }
            guard let self, let reason, !Task.isCancelled else { return }
            defer { if self.callRevalidation?.id == id { self.callRevalidation = nil } }
            switch reason {
            case .authRevoked:
                await self.revoked(deviceId: credential.deviceId, accessToken: credential.accessToken)
            case .verificationUnavailable:
                AgentCallController.shared.sessionVerificationFailed()
            }
        }
        callRevalidation = (id, task)
    }

    private func cancelCallRevalidation() {
        callRevalidation?.task.cancel()
        callRevalidation = nil
    }

    private func start(_ session: Session, serverConfig: WatchServerConfig?) async throws {
        let paths = SessionStore.paths(session)
        let store = SqliteStoreBuilder(dataPath: paths.data.path, cachePath: paths.cache.path)
            .passphrase(passphrase: try SessionStore.passphrase())
        let builder = ClientBuilder()
            .homeserverUrl(url: session.homeserverUrl)
            .sqliteStore(config: store)
            .slidingSyncVersionBuilder(versionBuilder: .native)
            // Fetch a room's keys from the account's key backup when a message there does not decrypt. The
            // iPhone's secrets bundle turns that backup on here; the watch never creates one of its own.
            .backupDownloadStrategy(backupDownloadStrategy: .afterDecryptionFailure)
            // A watch gives an app no sockets: the SDK's requests go out through URLSession instead.
            .httpTransport(transport: URLSessionTransport.shared)
        #if DEBUG
        // The simulator allows the sockets a watch refuses, so there a request that went around the transport
        // would pass every run and fail on the wrist. Behind this dead proxy it fails in the simulator too.
        let client = try await builder.proxy(url: "http://127.0.0.1:9").build()
        #else
        let client = try await builder.build()
        #endif
        try await client.restoreSession(session: session)
        let deviceId = session.deviceId
        if let handle = try client.setDelegate(delegate: AuthErrorDelegate { [weak self] in
            Task { @MainActor in await self?.revoked(deviceId: deviceId) }
        }) { handles.append(handle) }
        // Offline mode: sync waits for the network to come back instead of stopping at the first error.
        let syncService = try await client.syncService().withOfflineMode().finish()
        handles.append(syncService.state(listener: SyncStateListener { [weak self] state in
            log.notice("sync \(String(describing: state), privacy: .public)")
            Task { @MainActor in
                guard let self, self.credential?.deviceId == deviceId else { return }
                self.syncState = state
                // A send that failed for want of a network stops the room's queue until it is turned on again.
                if state == .running { await client.enableAllSendQueues(enable: true) }
            }
        }))
        self.syncService = syncService
        credential = session
        self.serverConfig = serverConfig
        state = .signedIn(client)
        log.notice("signed in as device \(session.deviceId, privacy: .public)")
        await syncService.start()
    }

    /// The server no longer knows the token (signed out elsewhere, device deleted).
    private func revoked(deviceId: String, accessToken: String? = nil) async {
        await serially {
            // An error from a client that "Connect again" already replaced does not sign the new one out.
            guard self.credential?.deviceId == deviceId else { return }
            // A confirmed rejection still applies when the wrist comes up before this runs.
            // It must not sign out a replacement token on the same device.
            if let accessToken, self.credential?.accessToken != accessToken { return }
            log.notice("session revoked")
            await self.endSession(logOut: false)
        }
    }

    private func tearDown() {
        cancelCallRevalidation()
        handles.forEach { $0.cancel() }
        handles = []
        syncService = nil
        syncPaused = false
        syncState = .idle
    }
}

private final class AuthErrorDelegate: ClientDelegate, @unchecked Sendable {
    let onError: () -> Void
    init(_ onError: @escaping () -> Void) { self.onError = onError }
    func didReceiveAuthError(isSoftLogout: Bool) { onError() }
    func onBackgroundTaskErrorReport(taskName: String, error: BackgroundTaskFailureReason) {}
}

private final class SyncStateListener: SyncServiceStateObserver, @unchecked Sendable {
    let onChange: (SyncServiceState) -> Void
    init(_ onChange: @escaping (SyncServiceState) -> Void) { self.onChange = onChange }
    func onUpdate(state: SyncServiceState) { onChange(state) }
}
