import Foundation
import MatrixRustSDK

/// The joined rooms that are not spaces, most recently active first (the SDK's room list order).
@MainActor
final class RoomList: ObservableObject {
    struct Entry: Identifiable, Equatable {
        let id: String
        let name: String
    }

    @Published private(set) var rooms: [Entry] = []
    private var result: RoomListEntriesWithDynamicAdaptersResult?
    @Published private(set) var hasLoaded = false
    @Published private(set) var unavailable = false
    private var loadingState: TaskHandle?
    private var starting = false

    func start(_ syncService: SyncService) async {
        guard result == nil, !starting else { return }
        starting = true
        unavailable = false
        defer { starting = false }
        do {
            let list = try await syncService.roomListService().allRooms()
            guard !Task.isCancelled else { return }
            let loading = try list.loadingState(listener: RoomListLoadingListener { [weak self] state in
                self?.updateLoading(state)
            })
            updateLoading(loading.state)
            loadingState = loading.stateStream
            let feed = RoomFeed { [weak self] rooms in
                self?.rooms = rooms.map { Entry(id: $0.id(), name: $0.rawName() ?? $0.displayName() ?? $0.id()) }
            }
            let result = list.entriesWithDynamicAdapters(pageSize: 50, listener: feed)
            _ = result.controller().setFilter(kind: .all(filters: [.joined, .nonSpace, .deduplicateVersions]))
            self.result = result
        } catch {
            if !Task.isCancelled { unavailable = true }
        }
    }

    private func updateLoading(_ state: RoomListLoadingState) {
        if case .loaded = state { hasLoaded = true }
    }

    deinit {
        result?.entriesStream().cancel()
        loadingState?.cancel()
    }

    /// Loads the next 50 rooms (the picker reached its end).
    func loadMore() {
        result?.controller().addOnePage()
    }
}

private final class RoomListLoadingListener: RoomListLoadingStateListener {
    private let change: @MainActor @Sendable (RoomListLoadingState) -> Void

    init(_ change: @escaping @MainActor @Sendable (RoomListLoadingState) -> Void) { self.change = change }

    func onUpdate(state: RoomListLoadingState) { Task { @MainActor in change(state) } }
}

private final class RoomFeed: RoomListEntriesListener, @unchecked Sendable {
    private let lock = NSLock()
    private var rooms: [Room] = []
    private let onChange: @MainActor ([Room]) -> Void

    init(onChange: @escaping @MainActor ([Room]) -> Void) { self.onChange = onChange }

    func onUpdate(roomEntriesUpdate: [RoomListEntriesUpdate]) {
        lock.lock()
        for change in roomEntriesUpdate {
            switch change {
            case let .append(values): rooms += values
            case .clear: rooms = []
            case let .pushFront(value): rooms.insert(value, at: 0)
            case let .pushBack(value): rooms.append(value)
            case .popFront: if !rooms.isEmpty { rooms.removeFirst() }
            case .popBack: if !rooms.isEmpty { rooms.removeLast() }
            case let .insert(index, value): rooms.insert(value, at: min(Int(index), rooms.count))
            case let .set(index, value): if Int(index) < rooms.count { rooms[Int(index)] = value }
            case let .remove(index): if Int(index) < rooms.count { rooms.remove(at: Int(index)) }
            case let .truncate(length): rooms = Array(rooms.prefix(Int(length)))
            case let .reset(values): rooms = values
            }
        }
        let snapshot = rooms
        lock.unlock()
        Task { @MainActor in onChange(snapshot) }
    }
}
