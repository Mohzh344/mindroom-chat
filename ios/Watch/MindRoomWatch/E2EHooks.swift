#if DEBUG
import AVFoundation
import Foundation
import MatrixRustSDK
import MindRoomWatchKit
import os

/// Launch-environment hooks for the simulator runs (scripts/watch/e2e.py); DEBUG builds only.
///
///   MINDROOM_WATCH_E2E_CREDENTIALS  the iPhone's credentials message, as JSON (MindRoomWatchApp)
///   MINDROOM_WATCH_E2E_ROOM         the room to make the default
///   MINDROOM_WATCH_E2E_SEND_TONE    seconds of a test tone to send as a voice message, once
///   MINDROOM_WATCH_E2E_SEND_TEXT    a text message to send, once (drives the stub model's hashtags)
///   MINDROOM_WATCH_E2E_OPEN         `newest`: open the newest thread once the list has it
///   MINDROOM_WATCH_E2E_APPROVE      `approve` or `deny`: answer the open thread's pending approval, once
///   MINDROOM_WATCH_E2E_ANSWER       `first`: answer the open thread's question with its first option, once
///   MINDROOM_WATCH_E2E_RESOLVE      `newest`: mark the newest thread done, once
///   MINDROOM_WATCH_E2E_LISTEN       `voice`: play each voice message someone else sent in the open thread, once
///   MINDROOM_WATCH_E2E_API_URL     a test call API origin (loopback allowed in Debug Simulator only)
///   MINDROOM_WATCH_E2E_OPEN_CALL   `preview`, `picker`, or the Matrix user ID of a callable agent
///   MINDROOM_WATCH_E2E_SECRETS      the account's secrets bundle as JSON, imported after a restored session
///   MINDROOM_WATCH_E2E_LOG_CRYPTO   `1`: log the device's verification, backup and recovery state every 5 s,
///                                   and the SDK's own crypto and backup tracing to stdout
///   --call-fixture home|picker|preview  launch argument for offline screenshots using synthetic data
enum E2EHooks {
    static let environment = ProcessInfo.processInfo.environment
    static var callServer: ResolvedCallServer? {
        #if targetEnvironment(simulator)
        environment["MINDROOM_WATCH_E2E_API_URL"].flatMap {
            CallServerResolver.normalizeOrigin($0, allowLoopback: true)
        }.map { ResolvedCallServer(origin: $0, requiresAudienceBinding: false) }
        #else
        nil
        #endif
    }
    static var openCall: String? { environment["MINDROOM_WATCH_E2E_OPEN_CALL"] }
    enum CallFixture: String { case home, picker, preview, notice }
    static let callFixture: CallFixture? = {
        let args = ProcessInfo.processInfo.arguments
        if let flag = args.firstIndex(of: "--call-fixture") {
            return args.dropFirst(flag + 1).first.flatMap(CallFixture.init(rawValue:)) ?? .home
        }
        return openCall == "preview" ? .preview : nil
    }()
    static var callAgent: String? { openCall.flatMap { $0.first == "@" ? $0 : nil } }
    private static var openedCall = false
    static func takeCallRequest() -> Bool {
        guard !openedCall, openCall == "picker" || callAgent != nil else { return false }
        openedCall = true
        return true
    }

    static var room: String? { environment["MINDROOM_WATCH_E2E_ROOM"] }
    static var openNewest: Bool { environment["MINDROOM_WATCH_E2E_OPEN"] == "newest" }
    /// Milliseconds since the epoch when the app started: the hooks act on what was sent after it.
    static let launchedAt = Int(Date().timeIntervalSince1970 * 1000) - 5_000
    static var resolveNewest: Bool { environment["MINDROOM_WATCH_E2E_RESOLVE"] == "newest" }
    static var scrollToRows: Bool { environment["MINDROOM_WATCH_E2E_SCROLL_ROWS"] == "1" }
    static var resolved = false
    private static var sent = false
    private static var acted: Set<String> = []
    private static var asked: String?
    private static var listened: Set<String> = []

    /// Whether to play this voice message now: once each.
    static func listen(_ eventId: String) -> Bool {
        environment["MINDROOM_WATCH_E2E_LISTEN"] == "voice" && listened.insert(eventId).inserted
    }

    /// Answers what the thread asks, through the same calls the buttons make.
    @MainActor
    static func act(on snapshot: ThreadSnapshot, model: ThreadModel) {
        if let decision = environment["MINDROOM_WATCH_E2E_APPROVE"], let card = snapshot.pendingApproval,
           acted.insert(card.eventId).inserted {
            Task { await model.approve(card, decision == "approve") }
        }
        if environment["MINDROOM_WATCH_E2E_ANSWER"] == "first", let question = snapshot.openQuestion,
           let option = question.options.first, acted.insert(question.eventId).inserted {
            asked = question.eventId
            Task { await model.answer(question, key: option.key) }
        }
        if let question = asked, snapshot.openQuestion?.eventId != question {
            asked = nil
            log("question \(question) answered")
        }
    }

    /// Turns the SDK's tracing on before the first client is built (MindRoomWatchApp.init).
    static func setUpTracing() {
        guard environment["MINDROOM_WATCH_E2E_LOG_CRYPTO"] == "1" else { return }
        try? initPlatform(config: TracingConfiguration(
            logLevel: .info, traceLogPacks: [], extraTargets: ["matrix_sdk::encryption", "matrix_sdk_crypto"],
            writeToStdoutOrSystem: true, writeToFiles: nil), useLightweightTokioRuntime: false)
    }

    @MainActor
    static func logCrypto(_ client: Client) {
        guard environment["MINDROOM_WATCH_E2E_LOG_CRYPTO"] == "1" else { return }
        Task {
            while true {
                let encryption = client.encryption()
                log("crypto verification=\(encryption.verificationState()) backup=\(encryption.backupState()) recovery=\(encryption.recoveryState())")
                try? await Task.sleep(nanoseconds: 5_000_000_000)
            }
        }
    }

    /// A line the e2e script reads from the simulator's log.
    static func log(_ line: String) {
        Logger(subsystem: "chat.mindroom.app.watchkitapp", category: "e2e").notice("\(line, privacy: .public)")
    }

    /// A line for the simulator run only (it names its room): what a thread says and each request's path do not
    /// reach the log of a Debug build on a person's watch.
    static func trace(_ line: @autoclosure () -> String) {
        if room != nil { log(line()) }
    }

    @MainActor
    static func send(on timeline: Timeline) async {
        guard !sent else { return }
        sent = true
        if let seconds = environment["MINDROOM_WATCH_E2E_SEND_TONE"].flatMap(Double.init) {
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("voice-message-e2e.m4a")
            do {
                try writeTone(to: url, seconds: seconds)
                try await sendVoiceMessage(Take(url: url, duration: seconds, waveform: (0..<48).map { Float($0 % 8) / 8 }), on: timeline)
            } catch {
                print("E2E send tone failed: \(error)")
            }
        }
        if let text = environment["MINDROOM_WATCH_E2E_SEND_TEXT"] {
            _ = try? await timeline.send(msg: messageEventContentFromMarkdown(md: text))
        }
    }

    private static func writeTone(to url: URL, seconds: Double) throws {
        let format = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1)!
        let file = try AVAudioFile(forWriting: url, settings: [
            AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 16_000, AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 32_000,
        ])
        let frames = AVAudioFrameCount(16_000 * seconds)
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames)!
        buffer.frameLength = frames
        for index in 0..<Int(frames) {
            buffer.floatChannelData![0][index] = Float(sin(2 * Double.pi * 440 * Double(index) / 16_000) * 0.3)
        }
        try file.write(from: buffer)
    }
}
#endif
