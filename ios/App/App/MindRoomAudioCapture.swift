import AVFoundation
import UniformTypeIdentifiers

enum MindRoomCaptureError: Error { case noMicrophone, conversion, writer }

// Capture and session control run on the plugin's serial audio queue.
final class MindRoomAudioCapture {
    private static let frameSamples = 1_536
    private static let levelInterval: TimeInterval = 0.1
    let id = UUID().uuidString
    let engine = AVAudioEngine()
    let voice: VoiceWriter?
    var finishing = false
    var paused: Bool { converter == nil }
    private let queue: DispatchQueue
    private let emit: (String, [String: Any]) -> Void
    private let onTapFailure: () -> Void
    private var converter: AVAudioConverter?
    private var pcm = [Int16]()
    private var seq = 0
    private var lastLevelAt = -Double.infinity

    init(voice: VoiceWriter?, queue: DispatchQueue, emit: @escaping (String, [String: Any]) -> Void,
         onTapFailure: @escaping () -> Void) {
        self.voice = voice
        self.queue = queue
        self.emit = emit
        self.onTapFailure = onTapFailure
    }

    func startTap() throws {
        let input = engine.inputNode
        let format = input.inputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { throw MindRoomCaptureError.noMicrophone }
        let rate = voice == nil ? 16_000.0 : Double(VoiceWriter.rate)
        guard let target = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: rate, channels: 1, interleaved: true),
              let converter = AVAudioConverter(from: format, to: target) else { throw MindRoomCaptureError.conversion }
        self.converter = converter
        input.installTap(onBus: 0, bufferSize: 1_024, format: format) { [weak self] buffer, _ in
            // The input node may reuse its storage after the tap callback returns.
            guard buffer.frameLength > 0, let copy = Self.copyBuffer(buffer) else { return }
            self?.queue.async { [weak self] in
                guard let self, self.converter === converter else { return }
                do { try self.convert(with: converter, input: copy) }
                catch { self.onTapFailure() }
            }
        }
        try engine.start()
    }

    private static func copyBuffer(_ input: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        guard let copy = AVAudioPCMBuffer(pcmFormat: input.format, frameCapacity: input.frameLength) else { return nil }
        copy.frameLength = input.frameLength
        let source = UnsafeMutableAudioBufferListPointer(input.mutableAudioBufferList)
        let destination = UnsafeMutableAudioBufferListPointer(copy.mutableAudioBufferList)
        for (from, to) in zip(source, destination) {
            if let src = from.mData, let dst = to.mData { memcpy(dst, src, Int(to.mDataByteSize)) }
        }
        return copy
    }

    private func convert(with converter: AVAudioConverter, input: AVAudioPCMBuffer?) throws {
        let ratio = converter.outputFormat.sampleRate / converter.inputFormat.sampleRate
        let capacity = max(2_048, Int(ceil(Double(input?.frameLength ?? 0) * ratio)))
        guard let output = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: AVAudioFrameCount(capacity)) else {
            throw MindRoomCaptureError.conversion
        }
        var next = input
        while true {
            var error: NSError?
            output.frameLength = 0
            let status = converter.convert(to: output, error: &error) { _, status in
                if let buffer = next {
                    next = nil
                    status.pointee = .haveData
                    return buffer
                }
                status.pointee = input == nil ? .endOfStream : .noDataNow
                return nil
            }
            guard status != .error else { throw error ?? MindRoomCaptureError.conversion }
            let count = Int(output.frameLength)
            if count > 0, let channel = output.int16ChannelData?[0] {
                let samples = UnsafeBufferPointer(start: channel, count: count)
                if let voice {
                    try voice.append(output)
                    if input != nil { emitVoiceLevel(samples) }
                } else {
                    pcm.append(contentsOf: samples)
                    while pcm.count >= Self.frameSamples {
                        emitFrame(pcm.prefix(Self.frameSamples))
                        pcm.removeFirst(Self.frameSamples)
                    }
                }
            }
            if status != .haveData || count == 0 { break }
        }
    }

    private static func rms(_ samples: some Collection<Int16>) -> Double {
        let sum = samples.reduce(0.0) { total, sample in
            let normalized = Double(sample) / 32_768
            return total + normalized * normalized
        }
        return sqrt(sum / Double(samples.count))
    }

    private static func encode(_ samples: some Collection<Int16>) -> String {
        samples.withContiguousStorageIfAvailable { Data(buffer: $0).base64EncodedString() }
            ?? Array(samples).withUnsafeBufferPointer { Data(buffer: $0).base64EncodedString() }
    }

    private func emitFrame(_ samples: some Collection<Int16>) {
        emit("pcmFrame", [
            "id": id, "seq": seq, "pcm16": Self.encode(samples), "rms": Self.rms(samples)
        ])
        seq += 1
    }

    func removeTap(drain: Bool) throws {
        guard let converter else { return }
        self.converter = nil
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
        if drain { try convert(with: converter, input: nil) }
    }

    private func emitVoiceLevel(_ samples: some Collection<Int16>) {
        let now = ProcessInfo.processInfo.systemUptime
        guard now - lastLevelAt >= Self.levelInterval else { return }
        lastLevelAt = now
        emit("voiceLevel", ["id": id, "rms": Self.rms(samples)])
    }

    private func paddedTail() -> [Int16]? {
        guard !pcm.isEmpty else { return nil }
        return pcm + Array(repeating: 0, count: Self.frameSamples - pcm.count)
    }

    func encodedTail() -> String? { paddedTail().map { Self.encode($0) } }

    func emitTail() {
        if let tail = paddedTail() { emitFrame(tail) }
    }
}

final class VoiceWriter {
    static let rate: Int32 = 24_000
    let writer: AVAssetWriter
    let input: AVAssetWriterInput
    private var samplesWritten: Int64 = 0
    private var initializationSegment: Data?

    init(delegate: AVAssetWriterDelegate) throws {
        writer = AVAssetWriter(contentType: .mpeg4Movie)
        writer.outputFileTypeProfile = .mpeg4AppleHLS
        writer.preferredOutputSegmentInterval = CMTime(seconds: 1, preferredTimescale: 1)
        writer.initialSegmentStartTime = .zero
        writer.delegate = delegate
        input = AVAssetWriterInput(mediaType: .audio, outputSettings: [
            AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: Self.rate,
            AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 32_000
        ])
        input.expectsMediaDataInRealTime = true
        guard writer.canAdd(input) else { throw MindRoomCaptureError.writer }
        writer.add(input)
        guard writer.startWriting() else { throw writer.error ?? MindRoomCaptureError.writer }
        writer.startSession(atSourceTime: .zero)
    }

    func append(_ buffer: AVAudioPCMBuffer) throws {
        guard writer.status == .writing else { throw writer.error ?? MindRoomCaptureError.writer }
        guard input.isReadyForMoreMediaData else { throw MindRoomCaptureError.writer }
        let pts = CMTime(value: samplesWritten, timescale: Self.rate)
        var sample: CMSampleBuffer?
        guard CMAudioSampleBufferCreateWithPacketDescriptions(
            allocator: kCFAllocatorDefault, dataBuffer: nil, dataReady: false,
            makeDataReadyCallback: nil, refcon: nil, formatDescription: buffer.format.formatDescription,
            sampleCount: Int(buffer.frameLength), presentationTimeStamp: pts,
            packetDescriptions: nil, sampleBufferOut: &sample
        ) == noErr, let sample,
        CMSampleBufferSetDataBufferFromAudioBufferList(
            sample, blockBufferAllocator: kCFAllocatorDefault, blockBufferMemoryAllocator: kCFAllocatorDefault,
            flags: kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment, bufferList: buffer.audioBufferList
        ) == noErr, CMSampleBufferSetDataReady(sample) == noErr,
        input.append(sample) else { throw writer.error ?? MindRoomCaptureError.writer }
        samplesWritten += Int64(buffer.frameLength)
    }

    func acceptSegment(_ data: Data, type: AVAssetSegmentType) -> Data? {
        switch type {
        case .initialization:
            // A header without media is not playable and must never reach the journal.
            initializationSegment = data
            return nil
        case .separable:
            guard !data.isEmpty else { return nil }
            guard let header = initializationSegment else { return data }
            initializationSegment = nil
            return header + data
        @unknown default:
            return nil
        }
    }

    func finish(_ complete: @escaping (Error?) -> Void) {
        guard writer.status == .writing else {
            return complete(writer.error ?? MindRoomCaptureError.writer)
        }
        guard samplesWritten > 0 else {
            writer.cancelWriting()
            return complete(nil)
        }
        input.markAsFinished()
        writer.finishWriting { [writer] in
            complete(writer.status == .completed ? nil : (writer.error ?? MindRoomCaptureError.writer))
        }
    }
}

final class MindRoomCaptureAudioSession {
    private var previous: (AVAudioSession.Category, AVAudioSession.Mode, AVAudioSession.CategoryOptions)?

    func acquireBuiltIn() throws {
        let session = AVAudioSession.sharedInstance()
        let settings = (session.category, session.mode, session.categoryOptions)
        try session.setCategory(.playAndRecord, mode: .default, options: [.allowBluetoothA2DP])
        previous = settings
        // Some routes expose the port before activation but only accept it afterward.
        try? session.setPreferredInput(builtInInput(session))
        try session.setActive(true)
        let builtIn = builtInInput(session)
        if session.preferredInput?.uid != builtIn?.uid { try session.setPreferredInput(builtIn) }
    }

    func releaseAudioSession() {
        guard let (category, mode, options) = previous else { return }
        previous = nil
        let session = AVAudioSession.sharedInstance()
        try? session.setPreferredInput(nil)
        try? session.setCategory(category, mode: mode, options: options)
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
    }

    func updatePreferredInput(_ note: Notification) {
        guard previous != nil,
              let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
              let reason = AVAudioSession.RouteChangeReason(rawValue: raw),
              [.newDeviceAvailable, .oldDeviceUnavailable, .override].contains(reason) else { return }
        let session = AVAudioSession.sharedInstance()
        if !session.currentRoute.inputs.contains(where: { $0.portType == .builtInMic }),
           let builtIn = builtInInput(session) {
            try? session.setPreferredInput(builtIn)
        }
    }

    private func builtInInput(_ session: AVAudioSession) -> AVAudioSessionPortDescription? {
        session.availableInputs?.first(where: { $0.portType == .builtInMic })
    }

    static func requestMicrophonePermission(_ reply: @escaping (Bool) -> Void) {
        if #available(iOS 17.0, *) {
            AVAudioApplication.requestRecordPermission(completionHandler: reply)
        } else {
            AVAudioSession.sharedInstance().requestRecordPermission(reply)
        }
    }
}
