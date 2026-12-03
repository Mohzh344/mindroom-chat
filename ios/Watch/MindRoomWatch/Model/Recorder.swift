import AVFoundation
import Foundation
import MatrixRustSDK
import MindRoomWatchKit

/// A finished recording, ready to send.
struct Take {
    let url: URL
    let duration: TimeInterval
    let waveform: [Float]
}

/// Records a voice message as AAC in an .m4a, with meter levels for the waveform. At most 5 minutes.
@MainActor
final class Recorder: ObservableObject {
    static let maxDuration: TimeInterval = 300

    @Published private(set) var levels: [Float] = []
    @Published private(set) var elapsed: TimeInterval = 0
    @Published private(set) var isRecording = false
    /// The 5 minutes ran out and the recorder stopped by itself.
    @Published private(set) var reachedLimit = false
    private var recorder: AVAudioRecorder?
    private var timer: Timer?

    static func requestPermission() async -> Bool {
        await AVAudioApplication.requestRecordPermission()
    }

    func start() throws {
        guard !AgentCallController.shared.isInCall else { throw RecorderError.callInProgress }
        guard recorder == nil else { return }
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.record, mode: .default)
        try session.setActive(true)
        // If constructing or starting the recorder fails, release only the audio session we acquired.
        defer {
            if !isRecording { try? session.setActive(false, options: .notifyOthersOnDeactivation) }
        }
        let name = "voice-message-\(ISO8601DateFormatter().string(from: Date()).replacingOccurrences(of: ":", with: "-").replacingOccurrences(of: ".", with: "-")).m4a"
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(name)
        let recorder = try AVAudioRecorder(url: url, settings: [
            AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 16_000, AVNumberOfChannelsKey: 1,
            AVEncoderBitRateKey: 32_000,
        ])
        recorder.isMeteringEnabled = true
        guard recorder.record(forDuration: Self.maxDuration) else { throw RecorderError.couldNotStart }
        self.recorder = recorder
        levels = []
        elapsed = 0
        isRecording = true
        reachedLimit = false
        timer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.tick() }
        }
    }

    /// Stops and returns the take (also when the 5 minutes ran out).
    /// Returns the take once; later calls (and calls after cancel) return nil.
    func stop() -> Take? {
        guard let recorder else { return nil }
        self.recorder = nil
        let duration = recorder.isRecording ? recorder.currentTime : elapsed
        recorder.stop()
        finish()
        guard duration > 0.3 else { recorder.deleteRecording(); return nil }
        return Take(url: recorder.url, duration: duration, waveform: Waveform.bars(from: levels))
    }

    func cancel() {
        guard let recorder else { return }
        recorder.stop()
        recorder.deleteRecording()
        self.recorder = nil
        finish()
    }

    private func tick() {
        guard let recorder else { return }
        if recorder.isRecording {
            recorder.updateMeters()
            levels.append(recorder.averagePower(forChannel: 0))
            elapsed = recorder.currentTime
        } else {
            // Stopped by itself: the 5 minutes ran out (sent as is), or an interruption such as a call
            // (the take waits for Send or Discard).
            isRecording = false
            if elapsed >= Self.maxDuration - 1 { reachedLimit = true }
        }
    }

    private func finish() {
        timer?.invalidate()
        timer = nil
        isRecording = false
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}

enum RecorderError: Error {
    case couldNotStart, callInProgress
}

/// Sends a take as a voice message on the timeline: a new message in the room, or a reply in a thread.
func sendVoiceMessage(_ take: Take, on timeline: Timeline) async throws {
    // The send queue keeps its own copy once the message is queued.
    defer { try? FileManager.default.removeItem(at: take.url) }
    let size = (try? FileManager.default.attributesOfItem(atPath: take.url.path)[.size] as? NSNumber)?.uint64Value
    let handle = try timeline.sendVoiceMessage(
        params: UploadParameters(source: .file(filename: take.url.path), caption: nil, formattedCaption: nil,
                                 mentions: nil, inReplyTo: nil),
        audioInfo: AudioInfo(duration: take.duration, size: size, mimetype: "audio/mp4"),
        waveform: take.waveform)
    try await handle.join()
}
