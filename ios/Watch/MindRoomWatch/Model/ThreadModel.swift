import Combine
import Foundation
import MatrixRustSDK
import MindRoomWatchKit
import os
import WatchKit

private let log = Logger(subsystem: "chat.mindroom.app.watchkitapp", category: "thread")

/// One thread, live: its root and every reply, read from a thread-focused timeline.
@MainActor
final class ThreadModel: ObservableObject {
    let room: Room
    let rootId: String
    let userId: String
    @Published private(set) var snapshot: ThreadSnapshot?
    @Published private(set) var error: String?
    @Published var actionError: String?
    /// Cards and questions answered from this watch, until the thread shows the outcome.
    @Published private(set) var answered: Set<String> = [] { didSet { updatePolling() } }
    /// The transaction ids of this person's replies the server refused: they hold up the room's queue
    /// until deleted.
    @Published private(set) var failedReplies: [String] = []
    private var timeline: Timeline?
    private let feed: TimelineFeed
    private var handle: TaskHandle?
    private weak var roomModel: RoomModel?
    private let trust: RoomTrust
    private var trustChanges: AnyCancellable?
    private var read: ThreadRead?
    private var setupTask: Task<Void, Never>?
    private var fetchTask: Task<Void, Never>?
    private var feedTask: Task<Void, Never>?
    private var lastFetchStarted: ContinuousClock.Instant?
    private var pollTask: Task<Void, Never>?
    private var burstTask: Task<Void, Never>?
    private var trustTask: Task<Void, Never>?
    private var fetchAgain = false
    private var stopped = true
    private var foreground = false
    private var pollInterval: Duration?

    init(roomModel: RoomModel, rootId: String) {
        room = roomModel.room
        userId = roomModel.userId
        self.rootId = rootId
        self.roomModel = roomModel
        trust = roomModel.trust
        read = roomModel.cachedRead(of: rootId)
        // A card the list saw waiting may be past its deadline by now.
        snapshot = read?.snapshot.at(Date())
        weak var model: ThreadModel?
        feed = TimelineFeed { model?.timelineChanged() }
        model = self
    }

    func start() {
        guard stopped else { return }
        stopped = false
        trustChanges = trust.changed.sink { [weak self] in self?.trustChanged() }
        trustChanged()
        roomModel?.readStateIfDue()
        updatePolling()
        requestFetch()
        setupTask = Task { [weak self, room, rootId, feed] in
            do {
                let timeline = try await mindroomTimeline(room, focus: .thread(rootEventId: rootId))
                guard !Task.isCancelled, self?.stopped == false else { return }
                self?.timeline = timeline
                let handle = await timeline.addListener(listener: feed)
                guard !Task.isCancelled, self?.stopped == false else { handle.cancel(); return }
                self?.handle = handle
                // Coalesce listener replay. The first authoritative read does not wait for pagination.
                _ = try? await timeline.paginateBackwards(numEvents: 50)
            } catch {
                log.error("thread timeline failed: \(String(describing: type(of: error)), privacy: .public)")
            }
            guard !Task.isCancelled, let self, !stopped else { return }
            setupTask = nil
            timelineChanged()
        }
    }

    func setForeground(_ foreground: Bool) {
        self.foreground = foreground
        updatePolling()
    }

    func stop() {
        stopped = true
        cancelWork()
        setupTask = nil
        fetchTask = nil
        feedTask = nil
        lastFetchStarted = nil
        pollTask = nil
        handle = nil
        pollInterval = nil
        fetchAgain = false
        // The recording cover still needs the focused timeline to send its voice reply.
    }

    isolated deinit { cancelWork() }

    private func cancelWork() {
        setupTask?.cancel()
        fetchTask?.cancel()
        feedTask?.cancel()
        pollTask?.cancel()
        burstTask?.cancel()
        trustTask?.cancel()
        handle?.cancel()
        trustChanges?.cancel()
    }

    private func updatePolling() {
        let active = snapshot == nil || snapshot?.pendingApproval != nil || snapshot?.openQuestion != nil
            || snapshot?.reply?.run == .streaming || !answered.isEmpty
        let interval: Duration? = stopped || !foreground ? nil : .seconds(active ? 5 : 60)
        guard interval != pollInterval else { return }
        pollInterval = interval
        pollTask?.cancel()
        guard let interval else { pollTask = nil; return }
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: interval)
                guard !Task.isCancelled else { return }
                self?.roomModel?.readStateIfDue()
                self?.requestFetch()
            }
        }
    }

    private func timelineChanged() {
        guard !stopped else { return }
        failedReplies = feed.events.compactMap { item in
            guard item.isOwn, case let .sendingFailed(_, isRecoverable) = item.localSendState, !isRecoverable,
                  case let .transactionId(transactionId) = item.eventOrTransactionId else { return nil }
            return transactionId
        }
        guard setupTask == nil, feedTask == nil else { return }
        feedTask = Task { [weak self] in
            let clock = ContinuousClock()
            try? await clock.sleep(for: .milliseconds(150))
            // Fast startup, poll and post-action reads can advance this deadline while it sleeps.
            while !Task.isCancelled, let last = self?.lastFetchStarted,
                  clock.now < last.advanced(by: .seconds(1)) {
                try? await clock.sleep(until: last.advanced(by: .seconds(1)))
            }
            guard !Task.isCancelled, let self, !stopped else { return }
            feedTask = nil
            requestFetch()
        }
    }

    /// The timeline signals changes; the JSON read is authoritative for edits and cards.
    @discardableResult
    private func requestFetch() -> Task<Void, Never>? {
        guard !stopped else { return nil }
        if let fetchTask {
            fetchAgain = true
            return fetchTask
        }
        let task = Task { [weak self, room, rootId, userId] in
            repeat {
                guard !Task.isCancelled, let self, !stopped else { return }
                fetchAgain = false
                lastFetchStarted = .now
                let accounts = trust.accounts
                let next = await ThreadRead.fetch(room: room, rootId: rootId, userId: userId, accounts: accounts)
                guard !Task.isCancelled, !stopped else { return }
                if let next {
                    if accounts == trust.accounts {
                        read = next
                        show(next.snapshot)
                        roomModel?.acceptDetail(next)
                    } else {
                        fetchAgain = true
                    }
                }
                if !fetchAgain { fetchTask = nil; return }
            } while !Task.isCancelled
        }
        fetchTask = task
        return task
    }

    private func trustChanged() {
        trustTask?.cancel()
        let accounts = trust.accounts
        guard let read, read.accounts != accounts, read.echoJSON != nil else { return }
        trustTask = Task { [weak self, userId] in
            guard let next = await read.rebuild(userId: userId, accounts: accounts), !Task.isCancelled,
                  let self, !stopped, self.read?.startedAt == read.startedAt, trust.accounts == accounts else { return }
            self.read = next
            show(next.snapshot)
        }
    }

    /// One burst serves both kinds of action. Feed/poll reads already under way are shared.
    private func refreshAfterAction() {
        guard !answered.isEmpty else { return }
        burstTask?.cancel()
        burstTask = Task { [weak self] in
            for delay in [150, 450, 950] {
                try? await Task.sleep(for: .milliseconds(delay))
                guard !Task.isCancelled, let self, !stopped, !answered.isEmpty else { return }
                await requestFetch()?.value
            }
        }
    }

    private func show(_ next: ThreadSnapshot) {
        // A haptic when an agent's answer finishes while the thread is open.
        if snapshot?.reply?.run == .streaming, next.reply?.run == .finished {
            WKInterfaceDevice.current().play(.success)
        }
        if next != snapshot { snapshot = next }
        let stillPending = Set(next.approvals.filter { $0.status == .pending }.map(\.eventId))
        let unsettled = answered.filter { stillPending.contains($0) || next.openQuestion?.eventId == $0 }
        if answered != unsettled { answered = unsettled }
        if answered.isEmpty { burstTask?.cancel() }
        updatePolling()
        #if DEBUG
        E2EHooks.log("thread \(rootId) \(next.entries.map(\.id).joined(separator: ","))")
        for card in next.approvals { log.notice("card \(card.eventId, privacy: .public) \(card.status.rawValue, privacy: .public)") }
        E2EHooks.act(on: next, model: self)
        #endif
    }

    /// Approve or deny a tool call, as the web client does. A card answered elsewhere first is not pending
    /// any more, so the buttons are gone and nothing is sent.
    func approve(_ card: ApprovalCard, _ yes: Bool) async {
        // The card's deadline may have passed since the thread was read: then it shows as expired, and nothing is sent.
        guard !stopped else { return }
        snapshot = snapshot?.at(Date())
        guard snapshot?.pendingApproval?.eventId == card.eventId, !answered.contains(card.eventId),
              card.approvable || !yes else { return }
        actionError = nil
        answered.insert(card.eventId)
        let content = approvalResponseContent(cardId: card.eventId, threadId: card.threadId, approve: yes)
        do {
            let data = try JSONSerialization.data(withJSONObject: content)
            try await room.sendRaw(eventType: ApprovalCard.responseEventType, content: String(decoding: data, as: UTF8.self))
            guard !Task.isCancelled, !stopped else { return }
            refreshAfterAction()
        } catch {
            guard !Task.isCancelled, !stopped else { return }
            answered.remove(card.eventId)
            actionError = String(localized: "Could not send your response. Try again.")
            log.error("approval failed: \(String(describing: error), privacy: .public)")
        }
    }

    /// Answers an agent's question with the option's reaction, as the web client does.
    func answer(_ question: Question, key: String) async {
        guard !stopped, snapshot?.openQuestion?.eventId == question.eventId, !answered.contains(question.eventId) else { return }
        actionError = nil
        answered.insert(question.eventId)
        let content: [String: Any] = ["m.relates_to": ["rel_type": "m.annotation", "event_id": question.eventId, "key": key]]
        do {
            let data = try JSONSerialization.data(withJSONObject: content)
            try await room.sendRaw(eventType: "m.reaction", content: String(decoding: data, as: UTF8.self))
            guard !Task.isCancelled, !stopped else { return }
            refreshAfterAction()
        } catch {
            guard !Task.isCancelled, !stopped else { return }
            answered.remove(question.eventId)
            actionError = String(localized: "Could not send your response. Try again.")
            log.error("answer failed: \(String(describing: error), privacy: .public)")
        }
    }

    /// Drops a reply that could not be sent and turns the room's queue back on (`RoomModel.discard`).
    func discard(_ transactionId: String) async {
        try? await timeline?.redactEvent(eventOrTransactionId: .transactionId(transactionId: transactionId), reason: nil)
        guard !Task.isCancelled, !stopped else { return }
        room.enableSendQueue(enable: true)
    }

    func replyVoice(_ take: Take) async {
        error = nil
        guard let timeline else {
            error = String(localized: "Not sent")
            return
        }
        do {
            try await sendVoiceMessage(take, on: timeline)
        } catch {
            guard !Task.isCancelled, !stopped else { return }
            self.error = String(localized: "Not sent")
            log.error("reply failed: \(String(describing: error), privacy: .public)")
        }
    }
}
