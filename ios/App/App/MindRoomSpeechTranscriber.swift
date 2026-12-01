import Foundation
@preconcurrency import Capacitor

#if canImport(Speech)
import AVFoundation
import Speech

@available(iOS 26.0, *)
actor MindRoomSpeechTranscriber {
    static let shared = MindRoomSpeechTranscriber()

    enum Failure: String, LocalizedError {
        case unsupported = "SPEECH_UNAVAILABLE"
        case assetDownload = "ASSET_DOWNLOAD_FAILED"
        case invalidAudio = "INVALID_AUDIO"

        var errorDescription: String? {
            switch self {
            case .unsupported: "No on-device speech model supports this language"
            case .assetDownload: "The on-device speech model could not be installed"
            case .invalidAudio: "The speech input is not a readable WAV recording"
            }
        }
    }

    private struct Model: Sendable {
        let locale: Locale
        let modules: [any SpeechModule]
        let readFinalText: @Sendable () async throws -> String

        init<M: SpeechModule>(_ module: M, locale: Locale, text: @escaping @Sendable (M.Result) -> AttributedString) {
            self.locale = locale
            self.modules = [module]
            self.readFinalText = {
                var finalText = ""
                for try await result in module.results where result.isFinal {
                    finalText += String(text(result).characters)
                }
                return finalText.trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
    }

    struct Transcript {
        let text: String
        let seconds: Double
    }

    private var installations: [Locale: Task<Void, Error>] = [:]
    private var reservation: Task<AssetInstallationRequest?, Error>?

    private func model(for identifier: String?) async -> Model? {
        let languages = identifier.map { [$0] } ?? (Locale.preferredLanguages + [Locale.current.identifier])
        for language in languages {
            let candidate = Locale(identifier: language)
            if SpeechTranscriber.isAvailable, let locale = await SpeechTranscriber.supportedLocale(equivalentTo: candidate) {
                return Model(SpeechTranscriber(locale: locale, preset: .transcription), locale: locale, text: { $0.text })
            }
            if let locale = await DictationTranscriber.supportedLocale(equivalentTo: candidate) {
                return Model(DictationTranscriber(locale: locale, preset: .longDictation), locale: locale, text: { $0.text })
            }
        }
        return nil
    }

    func getAvailability() async -> [String: Any] {
        guard let model = await model(for: nil) else { return ["available": false] }
        let status = await AssetInventory.status(forModules: model.modules)
        let assetStatus: String
        switch status {
        case .installed: assetStatus = "installed"
        case .supported: assetStatus = "supported"
        case .downloading: assetStatus = "downloading"
        case .unsupported: assetStatus = "unsupported"
        @unknown default: assetStatus = "unsupported"
        }
        return ["available": assetStatus != "unsupported", "locale": model.locale.identifier, "assetStatus": assetStatus]
    }

    func prepare(locale: String?) async throws {
        guard let model = await model(for: locale) else { throw Failure.unsupported }
        try await ensureInstalled(model)
    }

    private func ensureInstalled(_ model: Model) async throws {
        if let existing = installations[model.locale] { return try await existing.value }
        // Serialize allocation of limited reservations, but let downloads run independently.
        let previous = reservation
        let request = Task {
            _ = await previous?.result
            let status = await AssetInventory.status(forModules: model.modules)
            if status == .installed { return nil as AssetInstallationRequest? }
            guard status != .unsupported else { throw Failure.unsupported }
            let reserved = await AssetInventory.reservedLocales
            if !reserved.contains(model.locale), reserved.count >= AssetInventory.maximumReservedLocales,
               let oldest = reserved.first {
                await AssetInventory.release(reservedLocale: oldest)
            }
            return try await AssetInventory.assetInstallationRequest(supporting: model.modules)
        }
        reservation = request
        let task = Task {
            do {
                if let install = try await request.value { try await install.downloadAndInstall() }
            } catch let error as Failure { throw error }
            catch { throw Failure.assetDownload }
        }
        installations[model.locale] = task
        defer { installations[model.locale] = nil }
        try await task.value
    }

    func transcribe(wavData: Data, locale: String?) async throws -> Transcript {
        try Task.checkCancellation()
        guard let model = await model(for: locale) else { throw Failure.unsupported }
        try Task.checkCancellation()
        try await ensureInstalled(model)
        try Task.checkCancellation()
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".wav")
        defer { try? FileManager.default.removeItem(at: url) }
        try wavData.write(to: url)
        guard let file = try? AVAudioFile(forReading: url), file.length > 0, file.fileFormat.sampleRate > 0 else {
            throw Failure.invalidAudio
        }
        let analyzer = SpeechAnalyzer(modules: model.modules, options: .init(priority: .userInitiated, modelRetention: .lingering))
        return try await withTaskCancellationHandler {
            async let finalText = model.readFinalText()
            do {
                try Task.checkCancellation()
                guard let lastSample = try await analyzer.analyzeSequence(from: file) else { throw Failure.invalidAudio }
                // The file sequence has ended. Finalize through the last sample, not a future input sequence.
                try await analyzer.finalizeAndFinish(through: lastSample)
                let text = try await finalText
                try Task.checkCancellation()
                return Transcript(text: text, seconds: Double(file.length) / file.fileFormat.sampleRate)
            } catch {
                await analyzer.cancelAndFinishNow()
                throw error
            }
        } onCancel: {
            Task { await analyzer.cancelAndFinishNow() }
        }
    }
}
#endif

// The Capacitor speech bridge uses the plugin queue and shares its navigation lifecycle.
extension MindRoomAudioPlugin {
    #if canImport(Speech)
    @available(iOS 26.0, *)
    private var speech: MindRoomSpeechTranscriber { .shared }
    #endif

    @objc func getSpeechAvailability(_ call: CAPPluginCall) {
        #if canImport(Speech)
        if #available(iOS 26.0, *) {
            Task { call.resolve(await speech.getAvailability()) }
            return
        }
        #endif
        call.resolve(["available": false])
    }

    @objc func prepareSpeechTranscriber(_ call: CAPPluginCall) {
        #if canImport(Speech)
        if #available(iOS 26.0, *) {
            Task {
                do {
                    try await speech.prepare(locale: call.getString("locale"))
                    call.resolve()
                } catch { Self.rejectSpeech(call, error) }
            }
            return
        }
        #endif
        call.reject("On-device speech is unavailable", "SPEECH_UNAVAILABLE")
    }

    @objc func transcribeAudio(_ call: CAPPluginCall) {
        #if canImport(Speech)
        if #available(iOS 26.0, *) {
            audioQueue.async {
                guard let id = call.getString("requestId"), !id.isEmpty, self.transcriptions[id] == nil,
                      let base64 = call.getString("wavBase64"), let data = Data(base64Encoded: base64), !data.isEmpty else {
                    return call.reject("Invalid transcription request", "INVALID_AUDIO")
                }
                let epoch = self.navigationEpoch
                self.transcriptions[id] = Task {
                    let result: Result<MindRoomSpeechTranscriber.Transcript, Error>
                    do {
                        result = .success(try await self.speech.transcribe(
                            wavData: data, locale: call.getString("locale")
                        ))
                    } catch { result = .failure(error) }
                    self.audioQueue.async {
                        guard self.navigationEpoch == epoch else { return call.reject("Transcription cancelled", "CANCELLED") }
                        self.transcriptions.removeValue(forKey: id)
                        switch result {
                        case .success(let value): call.resolve(["text": value.text, "seconds": value.seconds])
                        case .failure(let error): Self.rejectSpeech(call, error)
                        }
                    }
                }
            }
            return
        }
        #endif
        call.reject("On-device speech is unavailable", "SPEECH_UNAVAILABLE")
    }

    @objc func cancelTranscription(_ call: CAPPluginCall) {
        #if canImport(Speech)
        if #available(iOS 26.0, *) {
            audioQueue.async {
                if let id = call.getString("requestId") { self.transcriptions[id]?.cancel() }
                call.resolve()
            }
            return
        }
        #endif
        call.reject("On-device speech is unavailable", "SPEECH_UNAVAILABLE")
    }

    #if canImport(Speech)
    @available(iOS 26.0, *)
    private static func rejectSpeech(_ call: CAPPluginCall, _ error: Error) {
        let code = (error as? MindRoomSpeechTranscriber.Failure)?.rawValue
            ?? (error is CancellationError ? "CANCELLED" : "TRANSCRIPTION_FAILED")
        call.reject(error.localizedDescription, code, error)
    }
    #endif
}
