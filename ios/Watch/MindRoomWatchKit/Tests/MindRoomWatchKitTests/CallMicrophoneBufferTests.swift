import Foundation
import XCTest
@testable import MindRoomWatchKit

final class CallMicrophoneBufferTests: XCTestCase {
    func testSingleTapBatchDrainsInOrderEvenIfWriterHasNotRun() async {
        for milliseconds in [100, 400, 500] {
            let samples = (0..<(CallAudioFormat.sampleRate * milliseconds / 1_000)).map { Int16($0) }
            var accumulator = PCMFrameAccumulator()
            let tapFrames = await drainTap(accumulator.append(samples))
            // The main actor can enqueue the entire tap burst before the socket writer runs.
            let sent = drainSocket(tapFrames)
            XCTAssertEqual(sent.count, milliseconds / 20, "\(milliseconds) ms tap batch")
            XCTAssertTrue(sent.allSatisfy { $0.count == 640 })
            XCTAssertEqual(pcmBytes(sent), littleEndianBytes(samples), "\(milliseconds) ms tap batch")
        }
    }

    func testEitherBlockedHopDropsOnlyOldestFrames() async {
        let capacityInSamples = CallAudioFormat.sampleRate / 2
        let samples = (0..<(capacityInSamples + CallAudioFormat.sampleRate / 10)).map { Int16($0) }
        var accumulator = PCMFrameAccumulator()
        var frames = accumulator.append(Array(samples.prefix(capacityInSamples)))
        frames += accumulator.append(Array(samples.dropFirst(capacityInSamples)))
        let expected = littleEndianBytes(Array(samples.suffix(capacityInSamples)))

        let tapFrames = await drainTap(frames)
        XCTAssertEqual(tapFrames.count, 25)
        XCTAssertEqual(pcmBytes(tapFrames), expected)

        // Bypass the tap cap so the writer queue independently sees the same sustained backlog.
        let socketFrames = drainSocket(frames)
        XCTAssertEqual(socketFrames.count, 25)
        XCTAssertEqual(pcmBytes(socketFrames), expected)
    }

    private func drainTap(_ frames: [Data]) async -> [Data] {
        let (stream, continuation) = CallMicrophoneBuffer.makeTapStream(of: Data.self)
        for frame in frames { continuation.yield(frame) }
        continuation.finish()
        var drained: [Data] = []
        for await frame in stream { drained.append(frame) }
        return drained
    }

    private func drainSocket(_ frames: [Data]) -> [Data] {
        var queue = CallMicrophoneBuffer()
        for frame in frames { queue.append(frame) }
        var drained: [Data] = []
        while let frame = queue.popFirst() { drained.append(frame) }
        return drained
    }

    private func pcmBytes(_ frames: [Data]) -> Data {
        frames.reduce(into: Data()) { $0.append($1) }
    }

    private func littleEndianBytes(_ samples: [Int16]) -> Data {
        samples.map(\.littleEndian).withUnsafeBufferPointer { Data(buffer: $0) }
    }
}
