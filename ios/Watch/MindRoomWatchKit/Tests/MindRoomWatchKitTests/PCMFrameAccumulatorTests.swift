import Foundation
import XCTest
@testable import MindRoomWatchKit

final class PCMFrameAccumulatorTests: XCTestCase {
    func testFragmentedTapInputProducesExactLittleEndianFrame() {
        var accumulator = PCMFrameAccumulator()
        let head: [Int16] = [0x1234, -2, .min, .max]
        XCTAssertTrue(head.withUnsafeBufferPointer { accumulator.append($0) }.isEmpty)
        XCTAssertTrue(accumulator.append([Int16](repeating: 0, count: 315)).isEmpty)
        let frames = accumulator.append([-0x1234])
        let prefix: [UInt8] = [0x34, 0x12, 0xfe, 0xff, 0x00, 0x80, 0xff, 0x7f]
        let expected = Data(prefix + [UInt8](repeating: 0, count: 630) + [0xcc, 0xed])
        XCTAssertEqual(frames, [expected])
        XCTAssertEqual(frames.first?.count, 640)
        XCTAssertTrue(accumulator.append([]).isEmpty)
    }

    func testOversizedTapInputProducesMultipleFramesAndRetainsTail() {
        var accumulator = PCMFrameAccumulator()
        let samples = [Int16](repeating: 0, count: 320) + [Int16](repeating: .min, count: 320) +
            [Int16](repeating: -1, count: 47)
        let minimumLE = Data((0..<640).map { $0.isMultiple(of: 2) ? UInt8(0) : UInt8(0x80) })
        XCTAssertEqual(accumulator.append(samples), [Data(repeating: 0, count: 640), minimumLE])
        XCTAssertEqual(accumulator.append([Int16](repeating: -1, count: 273)), [Data(repeating: 0xff, count: 640)])
    }

    func testResetDiscardsOldPartialFrame() {
        var accumulator = PCMFrameAccumulator()
        XCTAssertTrue(accumulator.append([Int16](repeating: 3, count: 100)).isEmpty)
        accumulator.reset()
        XCTAssertTrue(accumulator.append([Int16](repeating: -1, count: 319)).isEmpty)
        XCTAssertEqual(accumulator.append([-1]), [Data(repeating: 0xff, count: 640)])
    }

    func testRMSLevelForSilencePeakAndMixedSamples() {
        XCTAssertEqual(PCMFrameAccumulator.rmsLevel([]), 0)
        XCTAssertEqual(PCMFrameAccumulator.rmsLevel([0, 0]), 0)
        XCTAssertEqual(PCMFrameAccumulator.rmsLevel([.min]), 1)
        XCTAssertEqual(PCMFrameAccumulator.rmsLevel([.max]), Double(32_767) / 32_768, accuracy: 1e-9)
        let mixed: [Int16] = [-16_384, 0, 16_384, 0]
        XCTAssertEqual(mixed.withUnsafeBufferPointer { PCMFrameAccumulator.rmsLevel($0) }, 0.125.squareRoot(), accuracy: 1e-9)
    }
}
