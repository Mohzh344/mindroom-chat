import AVFoundation
@preconcurrency import Capacitor
import UIKit

@objc(MindRoomAudioPlugin)
public final class MindRoomAudioPlugin: CAPPlugin, CAPBridgedPlugin, AVAssetWriterDelegate {
    public let identifier = "MindRoomAudioPlugin"
    public let jsName = "MindRoomAudio"
    public let pluginMethods: [CAPPluginMethod] = [
        "startDictationCapture", "stopDictationCapture", "cancelDictationCapture",
        "startVoiceRecording", "pauseVoiceRecording", "resumeVoiceRecording",
        "stopVoiceRecording", "cancelVoiceRecording", "getSpeechAvailability",
        "prepareSpeechTranscriber", "transcribeAudio", "cancelTranscription"
    ].map { CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise) }

    private let listenerLock = NSLock()
    let audioQueue = DispatchQueue(label: "chat.mindroom.audio")
    private let audioSession = MindRoomCaptureAudioSession()
    // All mutable capture and bridge state belongs to audioQueue.
    private var capture: MindRoomAudioCapture?
    private var voiceStopCall: CAPPluginCall?
    private var pendingStart: CAPPluginCall?
    private(set) var navigationEpoch = 0
    private var observers: [NSObjectProtocol] = []
    var transcriptions: [String: Task<Void, Never>] = [:]

    public override func load() {
        observe(AVAudioSession.interruptionNotification) { plugin, note in
            if note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue {
                plugin.interruptCapture()
            }
        }
        observe(AVAudioSession.mediaServicesWereResetNotification) { plugin, _ in plugin.interruptCapture() }
        observe(AVAudioSession.routeChangeNotification) { plugin, note in plugin.audioSession.updatePreferredInput(note) }
        observe(.AVAudioEngineConfigurationChange) { plugin, note in
            guard let capture = plugin.capture, !capture.finishing, !capture.paused,
                  note.object as? AVAudioEngine === capture.engine else { return }
            do {
                try capture.removeTap(drain: true)
                try capture.startTap()
            } catch { plugin.interruptCapture(drain: false) }
        }
        for name in [Notification.Name.capacitorWebViewNavigationStarted, .capacitorWebViewTerminated] {
            observe(name) { plugin, note in
                if note.object as AnyObject? === plugin.webView { plugin.navigationStarted() }
            }
        }
        observe(UIApplication.willTerminateNotification) { plugin, _ in plugin.navigationStarted() }
        observers.append(NotificationCenter.default.addObserver(
            forName: UIScene.didDisconnectNotification, object: nil, queue: .main
        ) { [weak self] note in
            MainActor.assumeIsolated {
                guard let self, let scene = note.object as? UIScene else { return }
                let owner = self.bridge?.viewController?.viewIfLoaded?.window?.windowScene
                guard owner == nil || owner === scene else { return }
                self.audioQueue.async { self.navigationStarted() }
            }
        })
    }

    deinit {
        observers.forEach(NotificationCenter.default.removeObserver)
        audioQueue.async { [capture, audioSession] in
            if let capture, !capture.finishing {
                try? capture.removeTap(drain: false)
                capture.voice?.writer.cancelWriting()
            }
            audioSession.releaseAudioSession()
        }
    }

    // Capacitor normally changes listeners on its bridge queue, but clears them on the main thread
    // when the WebView resets. Serialize both with notifications from the audio queue.
    public override func addListener(_ call: CAPPluginCall) {
        listenerLock.withLock { super.addListener(call) }
    }

    public override func removeListener(_ call: CAPPluginCall) {
        listenerLock.withLock { super.removeListener(call) }
    }

    public override func removeAllListeners(_ call: CAPPluginCall?) {
        listenerLock.withLock { eventListeners?.removeAllObjects() }
        call?.resolve()
    }

    private func emit(_ name: String, data: [String: Any]) {
        listenerLock.withLock { notifyListeners(name, data: data) }
    }

    private func observe(_ name: Notification.Name, _ handler: @escaping (MindRoomAudioPlugin, Notification) -> Void) {
        observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) { [weak self] note in
            self?.audioQueue.async { [weak self] in
                if let self { handler(self, note) }
            }
        })
    }

    @objc func startDictationCapture(_ call: CAPPluginCall) { start(call, voice: false) }
    @objc func startVoiceRecording(_ call: CAPPluginCall) { start(call, voice: true) }

    private func start(_ call: CAPPluginCall, voice: Bool) {
        audioQueue.async { [self] in
            guard call.getString("priority") == "builtIn" else {
                return call.reject("Unsupported microphone priority", "INVALID_PRIORITY")
            }
            guard capture == nil, pendingStart == nil else {
                return call.reject("Microphone is already in use", "MICROPHONE_BUSY")
            }
            pendingStart = call
            let epoch = navigationEpoch
            MindRoomCaptureAudioSession.requestMicrophonePermission { [weak self] granted in
                self?.audioQueue.async { [weak self] in
                    guard let self, self.navigationEpoch == epoch, self.pendingStart === call else { return }
                    self.pendingStart = nil
                    guard granted else { return call.reject("Microphone permission denied", "PERMISSION_DENIED") }
                    do {
                        try self.audioSession.acquireBuiltIn()
                        let capture = MindRoomAudioCapture(
                            voice: voice ? try VoiceWriter(delegate: self) : nil, queue: self.audioQueue,
                            emit: { [weak self] in self?.emit($0, data: $1) },
                            onTapFailure: { [weak self] in self?.interruptCapture(drain: false) }
                        )
                        self.capture = capture
                        try capture.startTap()
                        call.resolve(["id": capture.id])
                    } catch {
                        if let capture = self.capture { self.cancel(capture) }
                        else { self.audioSession.releaseAudioSession() }
                        Self.rejectCapture(call, error)
                    }
                }
            }
        }
    }

    private static func rejectCapture(_ call: CAPPluginCall, _ error: Error) {
        call.reject(error.localizedDescription, (error as? MindRoomCaptureError) == .noMicrophone
            ? "NO_MICROPHONE" : "AUDIO_CAPTURE_FAILED", error)
    }

    private func withCapture(_ call: CAPPluginCall, voice: Bool, cancelling: Bool = false,
                             _ action: @escaping (MindRoomAudioCapture) -> Void) {
        audioQueue.async {
            guard let capture = self.capture, call.getString("id") == capture.id,
                  (capture.voice != nil) == voice, cancelling || !capture.finishing else {
                if voice && !cancelling { call.reject("Voice recording is no longer active", "CANCELLED") }
                else { call.resolve() }
                return
            }
            action(capture)
        }
    }

    @objc func stopDictationCapture(_ call: CAPPluginCall) {
        withCapture(call, voice: false) { capture in
            try? capture.removeTap(drain: true)
            self.capture = nil
            self.audioSession.releaseAudioSession()
            if let tail = capture.encodedTail() { call.resolve(["tailPcm16": tail]) }
            else { call.resolve() }
        }
    }

    @objc func cancelDictationCapture(_ call: CAPPluginCall) { cancel(call, voice: false) }
    @objc func cancelVoiceRecording(_ call: CAPPluginCall) { cancel(call, voice: true) }

    private func cancel(_ call: CAPPluginCall, voice: Bool) {
        withCapture(call, voice: voice, cancelling: true) { capture in
            self.cancel(capture)
            call.resolve()
        }
    }

    private func cancel(_ capture: MindRoomAudioCapture) {
        try? capture.removeTap(drain: false)
        self.capture = nil
        audioSession.releaseAudioSession()
        capture.voice?.writer.cancelWriting()
        voiceStopCall?.reject("Voice recording cancelled", "CANCELLED")
        voiceStopCall = nil
    }

    @objc func pauseVoiceRecording(_ call: CAPPluginCall) {
        withCapture(call, voice: true) { capture in
            do {
                try capture.removeTap(drain: true)
                self.audioSession.releaseAudioSession()
            } catch {
                // Finalize accepted audio as an interruption, not a clean stop.
                self.interruptCapture(drain: false)
            }
            call.resolve()
        }
    }

    @objc func resumeVoiceRecording(_ call: CAPPluginCall) {
        withCapture(call, voice: true) { capture in
            do {
                if capture.paused {
                    try self.audioSession.acquireBuiltIn()
                    try capture.startTap()
                }
            } catch {
                // The paused writer can still hold audio that has not reached the bridge.
                self.interruptCapture(drain: false)
            }
            call.resolve()
        }
    }

    @objc func stopVoiceRecording(_ call: CAPPluginCall) {
        withCapture(call, voice: true) { capture in
            self.voiceStopCall = call
            self.finishVoice(capture, drain: true)
        }
    }

    private func finishVoice(_ capture: MindRoomAudioCapture, drain: Bool) {
        guard !capture.finishing, let voice = capture.voice else { return }
        capture.finishing = true
        let drainError: Error?
        do {
            try capture.removeTap(drain: drain)
            drainError = nil
        } catch { drainError = error }
        audioSession.releaseAudioSession()
        voice.finish { [weak self] writerError in
            self?.audioQueue.async { [weak self] in
                guard let self, self.capture === capture else { return }
                self.capture = nil
                if let call = self.voiceStopCall {
                    self.voiceStopCall = nil
                    if let error = drainError ?? writerError { Self.rejectCapture(call, error) }
                    else { call.resolve() }
                } else { self.emit("voiceInterrupted", data: ["id": capture.id]) }
            }
        }
    }

    public func assetWriter(_ writer: AVAssetWriter, didOutputSegmentData data: Data, segmentType: AVAssetSegmentType) {
        audioQueue.async {
            guard let capture = self.capture, let voice = capture.voice, voice.writer === writer,
                  let chunk = voice.acceptSegment(data, type: segmentType) else { return }
            self.emit("voiceChunk", data: ["id": capture.id, "data": chunk.base64EncodedString()])
        }
    }

    private func interruptCapture(drain: Bool = true) {
        pendingStart?.reject("Microphone request interrupted", "CANCELLED")
        pendingStart = nil
        guard let capture else { return }
        if capture.voice != nil { finishVoice(capture, drain: drain) }
        else {
            try? capture.removeTap(drain: drain)
            capture.emitTail()
            self.capture = nil
            audioSession.releaseAudioSession()
            emit("captureInterrupted", data: ["id": capture.id])
        }
    }

    private func navigationStarted() {
        navigationEpoch += 1
        interruptCapture()
        transcriptions.values.forEach { $0.cancel() }
        transcriptions.removeAll()
    }
}
