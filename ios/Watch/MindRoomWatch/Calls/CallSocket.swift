import Foundation
import MindRoomWatchKit

/// One writer, never a Task per microphone frame. Control frames stay in order; stale microphone
/// audio is the only thing we drop if the link falls behind. A stuck control queue ends the call.
@MainActor
final class CallSocket {
    private let task: URLSessionWebSocketTask
    private var writer: Task<Void, Never>?
    private var controls: [URLSessionWebSocketTask.Message] = []
    private var microphone = CallMicrophoneBuffer()
    private var writeFailed = false
    private let onLocalFailure: (Error) -> Void

    init(request: URLRequest, onLocalFailure: @escaping (Error) -> Void) {
        task = CallNetwork.session.webSocketTask(with: request)
        task.maximumMessageSize = 64 * 1024 // Server transcript frames can exceed the client control-frame limit.
        self.onLocalFailure = onLocalFailure
        task.resume()
    }

    private var httpStatus: Int? { (task.response as? HTTPURLResponse)?.statusCode }
    var upgradeRejection: CallConnectionError? { .rejectedUpgrade(httpStatus: httpStatus) }

    func authorizationRejection(receivedReady: Bool, retryAvailable: Bool) -> CallAuthorizationRejection? {
        CallAuthorizationRejection(httpStatus: httpStatus,
                                   closeCode: task.closeCode.rawValue, receivedReady: receivedReady,
                                   retryAvailable: retryAvailable)
    }

    func receive() async throws -> URLSessionWebSocketTask.Message { try await task.receive() }

    func send(_ message: CallClientMessage) {
        guard !writeFailed else { return }
        guard controls.count < 16 else { onLocalFailure(CallConnectionError.disconnected); return }
        do { controls.append(.string(try message.encodedText())) }
        catch { onLocalFailure(error); return }
        write()
    }

    func sendAudio(_ frame: Data) {
        guard !writeFailed else { return }
        microphone.append(frame)
        write()
    }

    func dropMicrophone() { microphone.removeAll() }

    func close() {
        writer?.cancel()
        controls.removeAll()
        dropMicrophone()
        task.cancel(with: .normalClosure, reason: nil)
    }

    private func write() {
        guard writer == nil else { return }
        writer = Task { [weak self] in
            guard let self else { return }
            defer { writer = nil }
            do {
                while !Task.isCancelled {
                    if !controls.isEmpty { try await task.send(controls.removeFirst()) }
                    else if let frame = microphone.popFirst() { try await task.send(.data(frame)) }
                    else { return }
                }
            } catch {
                guard !Task.isCancelled else { return }
                // The reader owns transport termination. A send can fail before it sees the peer's
                // close code; canceling the socket here would hide a 4401 from the reader.
                writeFailed = true
                controls.removeAll()
                dropMicrophone()
            }
        }
    }
}
