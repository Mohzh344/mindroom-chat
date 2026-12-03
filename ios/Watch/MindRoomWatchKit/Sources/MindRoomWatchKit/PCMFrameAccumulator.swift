import Foundation

/// Packs converted 16 kHz mono samples from arbitrary audio tap chunks into complete call frames.
public struct PCMFrameAccumulator: Sendable {
    private var pending: [UInt8] = []

    public init() { pending.reserveCapacity(CallAudioFormat.frameBytes) }

    public mutating func append(_ samples: UnsafeBufferPointer<Int16>) -> [Data] {
        var frames: [Data] = []
        for sample in samples {
            pending.append(UInt8(truncatingIfNeeded: sample))
            pending.append(UInt8(truncatingIfNeeded: sample >> 8))
            if pending.count == CallAudioFormat.frameBytes {
                frames.append(Data(pending))
                pending.removeAll(keepingCapacity: true)
            }
        }
        return frames
    }

    public mutating func append(_ samples: [Int16]) -> [Data] {
        samples.withUnsafeBufferPointer { append($0) }
    }

    /// Drop any pre-mute or previous call samples that didn't fill a frame.
    public mutating func reset() { pending.removeAll(keepingCapacity: true) }

    public static func rmsLevel(_ samples: UnsafeBufferPointer<Int16>) -> Double {
        guard !samples.isEmpty else { return 0 }
        var sumSquares = 0.0
        for sample in samples {
            let value = Double(sample)
            sumSquares += value * value
        }
        return (sumSquares / Double(samples.count)).squareRoot() / 32_768
    }

    public static func rmsLevel(_ samples: [Int16]) -> Double {
        samples.withUnsafeBufferPointer { rmsLevel($0) }
    }
}
