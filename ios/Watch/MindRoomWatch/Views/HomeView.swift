import MatrixRustSDK
import MindRoomWatchKit
import SwiftUI
import UserNotifications

/// The signed-in watch: the default room's mic and its threads, or the room picker when there is none.
struct HomeView: View {
    let client: Client
    let userId: String
    @EnvironmentObject private var session: MatrixSession
    @StateObject private var rooms = RoomList()
    @State private var model: RoomModel?
    @State private var picking = false
    @State private var path: [ThreadTarget] = []
    /// Rooms other than the default one whose thread a notification opened.
    @State private var otherRooms: [String: RoomModel] = [:]
    @ObservedObject private var openThread = OpenThreadRequest.shared

    var body: some View {
        NavigationStack(path: $path) {
            Group {
                if let model {
                    RoomHome(model: model, path: $path, isPickingRoom: picking, pick: { picking = true }, roomGone: roomGone)
                        // Another default room starts without the last one's "Not sent".
                        .id(model.room.id())
                        .navigationDestination(for: ThreadTarget.self) { target in
                            if let roomModel = model.room.id() == target.roomId ? model : otherRooms[target.roomId] {
                                // A notification can replace the open thread: each thread is a view of its own,
                                // or the new one would keep the old one's model.
                                ThreadView(roomModel: roomModel, rootId: target.rootId).id(target)
                            }
                        }
                } else {
                    RoomPickerView(rooms: rooms, selected: nil, pick: select)
                }
            }
            .sheet(isPresented: $picking) {
                NavigationStack {
                    RoomPickerView(rooms: rooms, selected: model?.room.id(), pick: select)
                }
            }
        }
        .task {
            #if DEBUG
            if let roomId = E2EHooks.room { DefaultRoom.set(roomId, userId: userId) }
            E2EHooks.logCrypto(client)
            #endif
            if model == nil, let roomId = DefaultRoom.get(userId: userId) { open(roomId) }
            if let syncService = session.syncService { await rooms.start(syncService) }
        }
        // The watch's own "Not sent" notice needs the permission; a push the iPhone forwards does not.
        .task {
            #if DEBUG
            // No prompt over the simulator run's screenshots.
            if E2EHooks.room != nil { return }
            #endif
            _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
        }
        .onChange(of: rooms.rooms) { _, entries in
            // At launch the default room may reach the room list only after the first sync.
            if model == nil, let roomId = DefaultRoom.get(userId: userId) { open(roomId) }
            for entry in entries {
                if model?.room.id() == entry.id { model?.updateRoomName(entry.name) }
                otherRooms[entry.id]?.updateRoomName(entry.name)
            }
        }
        .onChange(of: path) { _, path in
            model?.setSuspended(!path.isEmpty)
            discardOtherRooms(except: path.last?.roomId)
        }
        .onDisappear { discardRoomModels() }
        .onChange(of: openThread.target?.threadId, initial: true) { _, _ in openRequestedThread() }
        // On a cold launch the tap may come before the default room is open.
        .onChange(of: model?.room.id()) { _, _ in openRequestedThread() }
        .onChange(of: session.syncState) { _, state in
            // A notification tapped offline opens its thread now.
            guard state == .running, let tap = openThread.unread else { return }
            openThread.unread = nil
            Task { await NotificationActions.perform("open", userInfo: tap) }
        }
    }

    /// A tapped notification opens its thread; another room's thread opens without making it the default.
    private func openRequestedThread() {
        guard model != nil, let target = openThread.target else { return }
        openThread.target = nil
        guard !target.threadId.isEmpty else { return }
        if model?.room.id() != target.roomId, otherRooms[target.roomId] == nil {
            guard let room = try? client.getRoom(roomId: target.roomId) else { return }
            otherRooms[target.roomId] = RoomModel(room: room, userId: userId, client: client)
        }
        path = [ThreadTarget(roomId: target.roomId, rootId: target.threadId)]
    }

    private func select(_ roomId: String) {
        DefaultRoom.set(roomId, userId: userId)
        picking = false
        open(roomId)
    }

    private func roomGone() {
        // The room was left or replaced: choose another.
        DefaultRoom.set(nil, userId: userId)
        path = []
        discardRoomModels()
    }

    private func discardOtherRooms(except roomId: String? = nil) {
        for (id, other) in otherRooms where id != roomId { other.stop(); otherRooms[id] = nil }
    }

    private func discardRoomModels() {
        model?.trust.persist = nil
        model?.stop()
        model = nil
        discardOtherRooms()
    }

    private func open(_ roomId: String) {
        guard model?.room.id() != roomId, let room = try? client.getRoom(roomId: roomId) else { return }
        path = []
        discardRoomModels()
        let model = RoomModel(room: room, userId: userId, client: client, persistsResolved: true)
        model.updateRoomName(rooms.rooms.first { $0.id == roomId }?.name)
        self.model = model
        model.trust.expire()
        model.start()
    }
}

/// A request to start recording from outside the home screen (complication, App Shortcut).
@MainActor
final class RecordRequest: ObservableObject {
    static let shared = RecordRequest()
    @Published var pending = false
}

/// A thread to show: its room (the default one, or another a notification named) and its root.
struct ThreadTarget: Hashable {
    let roomId: String
    let rootId: String
}
