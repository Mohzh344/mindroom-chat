import MindRoomWatchKit
import SwiftUI
import UserNotifications

@main
struct MindRoomWatchApp: App {
    @StateObject private var session: MatrixSession
    @Environment(\.scenePhase) private var scenePhase
    private let link: WatchLink?
    private let notificationDelegate = NotificationDelegate()

    init() {
        #if DEBUG
        if E2EHooks.callFixture != nil {
            _session = StateObject(wrappedValue: MatrixSession())
            link = nil
            return
        }
        E2EHooks.setUpTracing()
        #endif
        let session = MatrixSession()
        _session = StateObject(wrappedValue: session)
        MatrixSession.shared = session
        link = WatchLink(session: session)
        UNUserNotificationCenter.current().delegate = notificationDelegate
    }

    var body: some Scene {
        WindowGroup {
            #if DEBUG
            if let fixture = E2EHooks.callFixture { WatchCallFixtureView(fixture: fixture) }
            else { liveContent }
            #else
            liveContent
            #endif
        }
        // From the start: credentials that came before the app was in front wait for this.
        .onChange(of: scenePhase, initial: true) { _, phase in
            guard link != nil else { return }
            Task { await session.sceneChanged(inFront: phase == .active) }
            if phase == .background { BackgroundRefresh.schedule() }
        }
        WKNotificationScene(controller: NotificationController.self, category: PushedEvent.category)
        .backgroundTask(.appRefresh(BackgroundRefresh.identifier)) {
            guard link != nil else { return }
            await BackgroundRefresh.run(session)
        }
    }

    private var liveContent: some View {
        signedInContent
            .environmentObject(session)
            .task { await start() }
            .onOpenURL { url in
                // The complication opens the app recording (`mindroom-watch://record`). At a cold launch
                // the URL comes before the session is restored, so before the home screen is there.
                if url.host == "record" { RecordRequest.shared.pending = true }
            }
    }

    @ViewBuilder private var signedInContent: some View {
        if let client = session.client, let userId = try? client.userId() {
            HomeView(client: client, userId: userId)
        } else {
            ConnectView()
        }
    }

    private func start() async {
        #if DEBUG
        // The simulator e2e run hands the credentials over in the launch environment; they replace any session.
        if let json = ProcessInfo.processInfo.environment["MINDROOM_WATCH_E2E_CREDENTIALS"],
           let dictionary = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any],
           let message = WatchLinkMessage(dictionary: dictionary) {
            await session.connect(message)
            return
        }
        #endif
        await session.restore()
        #if DEBUG
        // The secrets bundle the iPhone would send after the sign-in.
        if let bundle = ProcessInfo.processInfo.environment["MINDROOM_WATCH_E2E_SECRETS"],
           let userId = try? session.client?.userId() {
            await session.importSecrets(userId: userId, bundle: bundle)
        }
        #endif
    }
}
