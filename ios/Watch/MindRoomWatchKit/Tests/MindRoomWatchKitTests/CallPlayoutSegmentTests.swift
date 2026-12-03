import XCTest
@testable import MindRoomWatchKit

final class CallPlayoutSegmentTests: XCTestCase {
    private let frame = CallAudioFormat.frameSamples

    func testSteadyProgressReportsCumulativeSamplesEvery300Milliseconds() throws {
        let segment = CallPlayoutSegment(id: 1)
        var acknowledgements: [CallClientMessage] = []
        for _ in 0..<50 {
            let end = try XCTUnwrap(segment.schedule(frame))
            segment.didPlay(through: end)
            acknowledgements += segment.takeAcknowledgements()
        }

        XCTAssertEqual(acknowledgements, [
            .playout(segmentId: 1, event: .started, playedSamples: frame),
            .playout(segmentId: 1, event: .progressed, playedSamples: 16 * frame),
            .playout(segmentId: 1, event: .progressed, playedSamples: 31 * frame),
            .playout(segmentId: 1, event: .progressed, playedSamples: 46 * frame),
        ])
    }

    func testSteadyPlayoutCanExceed60SecondsWithABoundedLead() {
        let segment = CallPlayoutSegment(id: 1)
        let leadFrames = 5
        for _ in 0..<leadFrames { XCTAssertNotNil(segment.schedule(frame)) }

        let playedFrames = 65_000 / CallAudioFormat.frameMs
        for index in 1...playedFrames {
            segment.didPlay(through: index * frame)
            XCTAssertEqual(segment.schedule(frame), (index + leadFrames) * frame)
            _ = segment.takeAcknowledgements()
        }

        _ = segment.takeAcknowledgements(flushing: true)
        let total = (playedFrames + leadFrames) * frame
        segment.didPlay(through: total)
        XCTAssertEqual(segment.takeAcknowledgements().last,
                       .playout(segmentId: 1, event: .finished, playedSamples: total))
    }

    func testQueueRejectsTheFirstSampleOver60Seconds() {
        let segment = CallPlayoutSegment(id: 1)
        for _ in 1..<(60_000 / CallAudioFormat.frameMs) {
            XCTAssertNotNil(segment.schedule(frame))
        }
        let limit = 60 * CallAudioFormat.sampleRate
        XCTAssertEqual(segment.schedule(frame - 1), limit - 1)
        XCTAssertNil(segment.schedule(2))
        XCTAssertEqual(segment.schedule(1), limit)
        XCTAssertNil(segment.schedule(1))

        // Free space as soon as the player completes a buffer, even before the main actor sends its ack.
        segment.didPlay(through: frame)
        XCTAssertEqual(segment.schedule(frame), limit + frame)
    }

    func testFlushWaitsForPlaybackAndFinishesWithTheExactTail() throws {
        let segment = CallPlayoutSegment(id: 1)
        let first = try XCTUnwrap(segment.schedule(frame))
        let end = try XCTUnwrap(segment.schedule(137))
        XCTAssertTrue(segment.takeAcknowledgements(flushing: true).isEmpty)

        segment.didPlay(through: first)
        XCTAssertEqual(segment.takeAcknowledgements(), [.playout(segmentId: 1, event: .started, playedSamples: frame)])
        segment.didPlay(through: end)
        XCTAssertEqual(segment.takeAcknowledgements(), [.playout(segmentId: 1, event: .finished, playedSamples: frame + 137)])
        XCTAssertTrue(segment.takeAcknowledgements(flushing: true).isEmpty)
    }

    func testFlushFinishesFromCoalescedCompletionsBeforeTheConsumerRuns() async throws {
        let segment = CallPlayoutSegment(id: 1)
        let first = try XCTUnwrap(segment.schedule(frame))
        let end = try XCTUnwrap(segment.schedule(frame))
        segment.didPlay(through: first)
        segment.didPlay(through: end)

        XCTAssertEqual(segment.takeAcknowledgements(flushing: true), [
            .playout(segmentId: 1, event: .started, playedSamples: end),
            .playout(segmentId: 1, event: .finished, playedSamples: end),
        ])
        XCTAssertNil(segment.interrupt())

        // The stream is finished, but the two callbacks buffered only one wakeup.
        var updates = segment.updates.makeAsyncIterator()
        let firstWakeup = await updates.next()
        let secondWakeup = await updates.next()
        XCTAssertNotNil(firstWakeup)
        XCTAssertNil(secondWakeup)
    }

    func testInterruptIncludesPlaybackNotYetAcknowledgedButNotTheQueuedTail() throws {
        let segment = CallPlayoutSegment(id: 1)
        let first = try XCTUnwrap(segment.schedule(frame))
        let second = try XCTUnwrap(segment.schedule(frame))
        let tail = try XCTUnwrap(segment.schedule(frame))
        segment.didPlay(through: first)
        XCTAssertEqual(segment.takeAcknowledgements(), [.playout(segmentId: 1, event: .started, playedSamples: frame)])

        segment.didPlay(through: second)
        segment.didPlay(through: first) // A delayed completion must not move the sample count backwards.
        XCTAssertEqual(segment.interrupt(), .playout(segmentId: 1, event: .interrupted, playedSamples: 2 * frame))

        segment.didPlay(through: tail) // Stopping AVAudioPlayerNode can fire outstanding callbacks.
        XCTAssertTrue(segment.takeAcknowledgements(flushing: true).isEmpty)
        XCTAssertNil(segment.interrupt())
    }
}
