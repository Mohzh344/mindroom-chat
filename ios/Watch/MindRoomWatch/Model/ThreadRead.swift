import Foundation
import MatrixRustSDK
import MindRoomWatchKit

final class RoomNameListener: RoomInfoListener {
    private let change: @MainActor @Sendable (String?) -> Void

    init(_ change: @escaping @MainActor @Sendable (String?) -> Void) { self.change = change }

    func call(roomInfo: RoomInfo) {
        let name = roomInfo.rawName ?? roomInfo.displayName
        Task { @MainActor in change(name) }
    }
}

/// A room's state events are not encrypted. Use one time-bounded request for the read or the Done write.
@MainActor
func roomStateRequest(_ client: Client, roomId: String, suffix: [String]) -> URLRequest? {
    guard let session = try? client.session(), let base = URL(string: session.homeserverUrl) else { return nil }
    let allowed = CharacterSet.urlPathAllowed.subtracting(CharacterSet(charactersIn: "!:/%"))
    let path = ([roomId, "state"] + suffix).compactMap { $0.addingPercentEncoding(withAllowedCharacters: allowed) }
    guard path.count == suffix.count + 2,
          let url = URL(string: "\(base.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")))/_matrix/client/v3/rooms/\(path.joined(separator: "/"))") else { return nil }
    var request = URLRequest(url: url, timeoutInterval: 10)
    request.setValue("Bearer \(session.accessToken)", forHTTPHeaderField: "Authorization")
    return request
}

/// Reads the room's state in one request: nil when it could not be read.
@MainActor
func roomState(_ client: Client, roomId: String) async -> [JSON]? {
    guard let request = roomStateRequest(client, roomId: roomId, suffix: []), let url = request.url else { return nil }
    #if DEBUG
    E2EHooks.trace("http GET \(url.path)")
    #endif
    guard let (data, response) = try? await URLSessionTransport.shared.data(for: request) else { return nil }
    #if DEBUG
    E2EHooks.trace("http done \(url.path) \(data.count)")
    #endif
    guard (response as? HTTPURLResponse)?.statusCode == 200,
          let state = try? JSONSerialization.jsonObject(with: data) as? [JSON] else { return nil }
    return state
}

/// A thread's events from the JSON the SDK read them as: its root, then every event related to it.
func threadEvents(_ jsons: [String]) -> ThreadEvents? {
    guard let root = jsons.first.flatMap(parse) else { return nil }
    return (root, jsons.dropFirst().compactMap(parse))
}

/// A thread as the watch shows it, built with the room's trust as it is at this moment: the threads list, an
/// open thread and a notification all build here, so they fold the same voice echoes.
@MainActor
func threadSnapshot(_ events: ThreadEvents, trust: RoomTrust, userId: String) -> ThreadSnapshot {
    ThreadSnapshot.build(root: events.root, related: events.related, ownUserId: userId, now: Date(), trustedAccounts: trust.accounts)
}

/// Sendable payload shared by the list and an open thread. Only threads with echoes keep the JSON needed
/// to apply a trust change without going back to the server.
struct ThreadRead: Sendable {
    let snapshot: ThreadSnapshot
    let echoJSON: [String]?
    let undecrypted: Bool
    let accounts: Set<String>
    let startedAt: Date

    @concurrent
    static func fetch(room: Room, rootId: String, userId: String, accounts: Set<String>) async -> ThreadRead? {
        let startedAt = Date()
        guard let jsons = try? await room.loadOrFetchEventJsonWithRelations(eventId: rootId), !Task.isCancelled,
              let events = threadEvents(jsons) else { return nil }
        let kept = ThreadSnapshot.kept(events).map { kept in
            ([kept.root] + kept.related).compactMap { event in
                (try? JSONSerialization.data(withJSONObject: event)).map { String(decoding: $0, as: UTF8.self) }
            }
        }
        let undecrypted = events.root["type"] as? String == "m.room.encrypted"
            || events.related.contains { $0["type"] as? String == "m.room.encrypted" }
        let snapshot = ThreadSnapshot.build(root: events.root, related: events.related, ownUserId: userId,
                                            now: Date(), trustedAccounts: accounts)
        return Self(snapshot: snapshot, echoJSON: kept, undecrypted: undecrypted, accounts: accounts, startedAt: startedAt)
    }

    @concurrent
    func rebuild(userId: String, accounts: Set<String>) async -> ThreadRead? {
        guard !Task.isCancelled, let echoJSON, let events = threadEvents(echoJSON) else { return nil }
        let snapshot = ThreadSnapshot.build(root: events.root, related: events.related, ownUserId: userId,
                                            now: Date(), trustedAccounts: accounts)
        return Self(snapshot: snapshot, echoJSON: echoJSON, undecrypted: undecrypted, accounts: accounts, startedAt: startedAt)
    }
}

enum RoomModelError: Error {
    case notReady
}
