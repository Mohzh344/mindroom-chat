import Foundation

/// Reserve one 500 ms tap callback at each hop, even though the requested tap size is one wire frame.
/// If a consumer cannot keep up, keep the newest audio rather than building delay.
public struct CallMicrophoneBuffer: Sendable {
    private static let capacity = 500 / CallAudioFormat.frameMs
    private var frames: [Data] = []

    public init() {}

    public static func makeTapStream<Frame: Sendable>(of _: Frame.Type)
        -> (stream: AsyncStream<Frame>, continuation: AsyncStream<Frame>.Continuation) {
        AsyncStream<Frame>.makeStream(bufferingPolicy: .bufferingNewest(capacity))
    }

    public mutating func append(_ frame: Data) {
        if frames.count == Self.capacity { frames.removeFirst() }
        frames.append(frame)
    }

    public mutating func popFirst() -> Data? { frames.isEmpty ? nil : frames.removeFirst() }

    public mutating func removeAll() { frames.removeAll(keepingCapacity: true) }
}
