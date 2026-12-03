import Foundation

/// Counts playback-confirmed samples, not received samples. Only the completion callback
/// and the main-actor owner share this state; wakeups coalesce without losing sample counts.
public final class CallPlayoutSegment: @unchecked Sendable {
    // Bound queued audio, not the length of a steadily playing segment.
    private static let queueLimit = 60 * CallAudioFormat.sampleRate
    // A playback completion is at most one 200 ms wire packet past this threshold.
    private static let progressInterval = 300 * CallAudioFormat.sampleRate / 1_000

    public let id: Int
    public let updates: AsyncStream<Void>
    private let continuation: AsyncStream<Void>.Continuation
    private let lock = NSLock()
    private var scheduled = 0
    private var played = 0
    private var lastAck = 0
    private var flushed = false
    private var closed = false

    public init(id: Int) {
        self.id = id
        (updates, continuation) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
    }

    /// Reserve queue space and return this buffer's cumulative end offset.
    public func schedule(_ count: Int) -> Int? {
        lock.withLock {
            guard !flushed, !closed, count > 0, count <= Self.queueLimit - (scheduled - played) else { return nil }
            scheduled += count
            return scheduled
        }
    }

    public func didPlay(through end: Int) {
        let needsAck = lock.withLock {
            guard !closed, end > played, end <= scheduled else { return false }
            played = end
            return progressDue || (flushed && played == scheduled)
        }
        if needsAck { continuation.yield(()) }
    }

    /// A flush ends scheduling, but acknowledges completion only after all audio plays.
    public func takeAcknowledgements(flushing: Bool = false) -> [CallClientMessage] {
        let (messages, finished): ([CallClientMessage], Bool) = lock.withLock {
            guard !closed else { return ([], false) }
            if flushing { flushed = true }
            var messages: [CallClientMessage] = []
            if progressDue {
                messages.append(.playout(segmentId: id, event: lastAck == 0 ? .started : .progressed, playedSamples: played))
                lastAck = played
            }
            let finished = flushed && played == scheduled
            if finished {
                closed = true
                messages.append(.playout(segmentId: id, event: .finished, playedSamples: played))
            }
            return (messages, finished)
        }
        if finished { continuation.finish() }
        return messages
    }

    /// Close before stopping the player, which can invoke callbacks for unplayed buffers.
    @discardableResult
    public func interrupt() -> CallClientMessage? {
        let message: CallClientMessage? = lock.withLock {
            guard !closed else { return nil }
            closed = true
            return .playout(segmentId: id, event: .interrupted, playedSamples: played)
        }
        continuation.finish()
        return message
    }

    // Accessed with the lock held.
    private var progressDue: Bool {
        played > lastAck && (lastAck == 0 || played - lastAck >= Self.progressInterval)
    }
}
