import Foundation
import MatrixRustSDK
import MindRoomWatchKit
import WatchKit

/// What a MindRoom push is about, read with the watch's own client using the push's room and event ids.
/// Its thread is read too, so a notification offers only what the thread screen would.
enum PushedEvent {
    /// `actionable` when the card waits for this person's decision.
    case approval(ApprovalCard, actionable: Bool, roomId: String)
    /// The thread's open question.
    case question(Question, roomId: String, threadId: String)
    case message(sender: String, senderName: String, text: String, roomId: String, threadId: String)

    static let category = "MINDROOM_EVENT"

    @MainActor
    static func load(
        userInfo: [AnyHashable: Any], session: MatrixSession, fallbackTitle: String? = nil
    ) async -> PushedEvent? {
        guard let roomId = userInfo["room_id"] as? String, let pushedId = userInfo["event_id"] as? String else { return nil }
        if session.client == nil { await session.restore() }
        guard let client = session.client, let userId = try? client.userId(),
              let room = try? client.getRoom(roomId: roomId) else { return nil }
        // The room's state is read beside the events when that is due, or the read under way is waited for: the
        // thread's screen folds voice echoes with the same trust, and what the push is must be the same there
        // and here. When it cannot be read, the trust the app last read stands, or none (nothing is hidden).
        let trust = RoomTrust.of(roomId, userId: userId, cached: ResolvedCache.get(userId: userId, roomId: roomId))
        let trustRead = Task { await trust.refresh { await roomState(client, roomId: roomId) } }
        var read = try? await room.loadOrFetchEventJsonWithRelations(eventId: pushedId)
        // A room's newer keys reach the watch only through sync, which runs while the app is in front: when
        // the event does not decrypt, sync for a few seconds and read it again.
        let locked = { (jsons: [String]?) in jsons?.first.flatMap(parse)?["type"] as? String == "m.room.encrypted" }
        if locked(read) {
            await session.setActive(true)
            for _ in 0..<5 where locked(read) {
                try? await Task.sleep(for: .seconds(1))
                read = try? await room.loadOrFetchEventJsonWithRelations(eventId: pushedId)
            }
            if WKApplication.shared().applicationState != .active { await session.setActive(false) }
        }
        guard var jsons = read, var event = jsons.first.flatMap(parse) else { return nil }
        // A finished agent reply is pushed as the edit that finished it: the push is about the reply.
        var eventId = pushedId
        let subject = ThreadSnapshot.pushedEventId(of: event)
        if subject != pushedId, let original = try? await room.loadOrFetchEventJsonWithRelations(eventId: subject),
           let originalEvent = original.first.flatMap(parse) {
            (eventId, jsons, event) = (subject, original, originalEvent)
        }
        let rootId = ThreadSnapshot.threadRootId(of: event)
        let threadJsons = rootId == eventId ? jsons : (try? await room.loadOrFetchEventJsonWithRelations(eventId: rootId)) ?? []
        if let events = threadEvents(threadJsons) {
            let accounts = trust.accounts
            var pushed = threadSnapshot(events, trust: trust, userId: userId).pushed(eventId: eventId)
            // A card is the same with any trust: it shows, and Approve and Deny act, without the room's state.
            // Whether a question is still the thread's open one can turn on a voice echo, so in a thread with
            // one that waits for the read, and is built again when the read changed whom the room trusts.
            if case .approval = pushed {} else if ThreadSnapshot.hasEcho(events) {
                await trustRead.value
                if trust.accounts != accounts { pushed = threadSnapshot(events, trust: trust, userId: userId).pushed(eventId: eventId) }
            }
            switch pushed {
            case let .approval(card, actionable): return .approval(card, actionable: actionable, roomId: roomId)
            case let .question(question): return .question(question, roomId: roomId, threadId: rootId)
            case .message: break
            }
        }
        // The message as its sender's newest edit that can be read says it.
        let sender = event["sender"] as? String
        let latestEdit = jsons.dropFirst().compactMap(parse)
            .filter { edit in
                let relation = (edit["content"] as? [String: Any])?["m.relates_to"] as? [String: Any]
                return relation?["rel_type"] as? String == "m.replace" && relation?["event_id"] as? String == eventId
                    && edit["sender"] as? String == sender && (edit["content"] as? [String: Any])?["m.new_content"] != nil
            }
            .max { ($0["origin_server_ts"] as? Int ?? 0) < ($1["origin_server_ts"] as? Int ?? 0) }
        let content = (latestEdit?["content"] as? [String: Any])?["m.new_content"] as? [String: Any] ?? event["content"] as? [String: Any] ?? [:]
        let text = content["msgtype"] as? String == "m.audio"
            ? AudioCaption.of(content) ?? String(localized: "Voice message")
            : PlainText.of(markdown: content["body"] as? String ?? "")
        let trimmedSender = sender?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let senderName = NotificationSenderName.resolve(
            sender: trimmedSender, memberDisplayName: nil, userInfo: userInfo, fallbackTitle: fallbackTitle
        )
        return .message(sender: trimmedSender, senderName: senderName, text: text, roomId: roomId, threadId: rootId)
    }
}
