# iOS Microphone Priority and Native On-Device Dictation Fallback

Date: 2026-11-30. Branch: `feat/ios-mic-priority-native-dictation`. Path: architectural (new native iOS Capacitor plugin, device setting, and native transcription fallback).

## Purpose and Scope

1. **iOS microphone priority:** Give iOS users a device-local setting in **Settings -> Chats** (`iosMicrophonePriority`: `system` | `builtIn`, default `system`) so people wearing AirPods or other Bluetooth headsets can record dictation and voice messages from the iPhone/iPad built-in microphone while keeping Bluetooth headphones in high-quality A2DP audio mode instead of dropping into hands-free (HFP) mode.
2. **Native iOS 26 on-device dictation fallback:** When no MindRoom server dictation is configured for a room/account, enable dictation automatically on iOS 26+ using Apple's on-device `SpeechAnalyzer` / `SpeechTranscriber` APIs, reusing the existing `DictationCapsule`, `DictationSession`, Silero VAD + RMS fallback, crash-recovery journal, pause/resume, retry, and voice-message fallback UI.

Non-goals:
- No changes to desktop, web, or Android capture or transcription behavior.
- No word-by-word volatile caption UI (segment-boundary preview matches server dictation).
- No `SFSpeechRecognizer` authorization or `NSSpeechRecognitionUsageDescription` key (Apple's `SpeechAnalyzer` runs strictly on-device without speech-recognition authorization).
- No changes to LiveKit voice/video calls; native capture never touches `AVAudioSession` while idle or during a call.

## Key Decisions

### 1. Capture architecture: keep `system` on existing WebKit capture; use native `MindRoomAudio` for `builtIn`
- When `iosMicrophonePriority === 'system'` (default), iOS continues using the existing WebKit `getUserMedia` / `AudioWorklet` / `MediaRecorder` paths (zero regression risk for default users).
- When `iosMicrophonePriority === 'builtIn'` on iOS, both dictation and voice messages use the native `MindRoomAudio` Capacitor plugin (`AVAudioSession` + `AVAudioEngine`), because `WKWebView` runs audio capture in WebKit's GPU process and ignores host-app `AVAudioSession.setPreferredInput`.
- In `builtIn` mode, `AVAudioSession` configures:
  - Category `.playAndRecord`, mode `.default`, options `[.allowBluetoothA2DP]` (explicitly omitting `.allowBluetoothHFP`/`.allowBluetooth` so iOS never opens a Bluetooth HFP SCO link, and explicitly omitting `.defaultToSpeaker` so AirPods/headset output routing is not overridden).
  - `setPreferredInput(builtInMic)` where `builtInMic = session.availableInputs?.first(where: { $0.portType == .builtInMic })`. If `.builtInMic` is absent (for example in the Simulator), fall back cleanly without failing.
  - Activate on recording start; clear `preferredInput` (`nil`) and deactivate with `.notifyOthersOnDeactivation` on stop, pause, cancel, interruption, or WebView navigation/termination, only while `MindRoomAudio` owns the session.
- **Route changes and interruptions:**
  - On `AVAudioSession.interruptionNotification` (`.began`), `mediaServicesWereResetNotification`, or `.capacitorWebViewNavigationStarted` / `UIApplication.willTerminateNotification`: stop capture immediately, flush accepted audio, release the audio session, and emit `captureInterrupted` (dictation pauses) or `voiceInterrupted` (voice parks). Never auto-resume on `.ended`.
  - On `AVAudioSession.routeChangeNotification`: only re-assert `preferredInput = builtInMic` for external route changes (`.newDeviceAvailable`, `.oldDeviceUnavailable`, `.override`) when the active input port is no longer `.builtInMic`, preventing feedback loops on our own category/input selection.
  - On `AVAudioEngineConfigurationChangeNotification`: re-tap the new hardware input format (guarding `sampleRate > 0 && channelCount > 0`) or emit interrupted if restart fails.
  - Guard `AVAudioApplication.requestRecordPermission` behind `@available(iOS 17.0, *)` with `AVAudioSession.sharedInstance().requestRecordPermission` fallback for our `16.4` deployment target.

### 2. Native PCM capture (dictation) and fragmented-MP4 capture (voice messages)
- **Dictation capture (`startDictationCapture` / `stopDictationCapture` / `cancelDictationCapture`):**
  - Tap `AVAudioEngine.inputNode` at its hardware format, convert on a dedicated serial queue via `AVAudioConverter` to 16 kHz mono Int16 (`pcmFormatInt16`), accumulate exact 1,536-sample (96 ms) frames matching `DICTATION_FRAME_SAMPLES`, and emit `pcmFrame` events (`{ id, seq, pcm16, rms }`).
  - On `stopDictationCapture`, drain the converter, zero-pad any final partial frame once to 1,536 samples (matching `dictationCaptureWorklet.js`), release the audio session, and return `{ tailPcm16 }` in the resolved promise.
  - JS (`src/app/native/nativeAudio.ts` + `dictationAudioCapture.ts`) subscribes before `startDictationCapture`, ignores stale `id` events, buffers startup frames until callbacks attach, decodes Int16 -> `Float32Array(1536)`, and computes waveform levels via `analyserRmsToMatrixPoint(rms)`.
- **Voice message capture (`startVoiceRecording` / `pauseVoiceRecording` / `resumeVoiceRecording` / `stopVoiceRecording` / `cancelVoiceRecording`):**
  - Uses the same `AVAudioSession` + `AVAudioEngine` pipeline feeding `AVAssetWriter(contentType: .mpeg4Movie)` with `outputFileTypeProfile = .mpeg4AppleHLS`, `preferredOutputSegmentInterval = CMTime(seconds: 1, preferredTimescale: 1)`, `initialSegmentStartTime = .zero`, and an AAC `AVAssetWriterInput` (24 kHz mono, 32 kbps, `expectsMediaDataInRealTime = true`).
  - Presentation timestamps advance monotonically by written sample count, so Pause simply drops incoming tap buffers while holding the clock and Resume continues seamlessly.
  - `AVAssetWriterDelegate.assetWriter(_:didOutputSegmentData:segmentType:)` emits `voiceChunk` events (`{ id, data: base64 }`) for the `.initializationSegment` and each ~1 s `.separable` fMP4 segment. Concatenating these `audio/mp4` chunks in `captureJournal.ts` yields a valid playable `.m4a` file even after a hard WebView crash.
  - `NativeVoiceRecorder` in `src/app/native/nativeAudio.ts` adapts this to `voiceCaptureSession.ts`'s existing `VoiceRecorder` (`EventTarget` emitting `dataavailable` + `stop`, plus `level()` from the tap RMS).

### 3. Native iOS 26 on-device transcription (Design A: `DictationTranscriber`)
- Implement `NativeIOSDictationTranscriber` (`src/app/composer/dictation/nativeIOSDictationTranscriber.ts`) conforming to `DictationTranscriber` (`transcribe(wav, opts, signal)`).
- **Server-first precedence (`api.ts` + `useDictationServer.ts`):**
  - Track exact probe reason in `api.ts` `StatusCacheEntry`: `'enabled' | 'unconfigured' | 'forbidden' | 'transient'` (`readCachedDictationReason`).
    - `200 { enabled: true }` -> `'enabled'`
    - `200 { enabled: false }` or `404` -> `'unconfigured'`
    - `403` -> `'forbidden'`
    - `5xx` / network error -> `'transient'`
  - `useDictationServer` exposes `mode: 'server' | 'native-ios' | undefined`.
  - Server STT always wins when confirmed (`mode = 'server'`). Native iOS availability is never probed while a server probe is pending, when server is confirmed, when `reason === 'transient'` (even on first-ever probe), or when `reason === 'forbidden'`.
  - Only when `!roomServer.pending && !discoveryUnavailable && (sessions === undefined || reason === 'unconfigured')` does `useDictationServer` check `getNativeIOSSpeechAvailability()`; when `{ available: true }`, it returns `available: true, confirmed: true, mode: 'native-ios'`. Discovery is unavailable when the OpenID binding check fails and an otherwise eligible published server is the only route. Keep previously available dictation visible but disabled while discovery retries.
- **Provider isolation in recovery and lazy binding:**
  - Define `NATIVE_IOS_DICTATION_ORIGIN = 'native-ios://speech-analyzer'` and persist it in `originApiUrl`.
  - Because `resolveComputerApiUrl` only accepts `http:`/`https:`, older builds and server recovery paths never upload native-origin recordings to a MindRoom server.
  - `startLiveDictation.ts` recovers `originApiUrl === NATIVE_IOS_DICTATION_ORIGIN` exclusively with `createNativeIOSDictationTranscriber()` (only after checking read-only `getNativeIOSSpeechAvailability()`).
  - `useRoomInputDictation.tsx` lazy-binds `NATIVE_IOS_DICTATION_ORIGIN` exclusively when `mode === 'native-ios'`, and `http(s)` origins exclusively when `mode === 'server'`.
- **No redundant refinement for local STT:**
  - Add optional `readonly refine?: boolean` on `DictationTranscriber` (default `true`; `NativeIOSDictationTranscriber` sets `refine: false`).
  - When `activeClient?.refine === false`, `dictationSession.ts` creates singleton `fallback` groups so each segment is transcribed once on-device without merged-WAV re-analysis or server rate limits, while preserving stitching, counters, and 50 MiB WAV pruning.
- **Swift `MindRoomSpeechTranscriber.swift` (`#if canImport(Speech)`, `@available(iOS 26.0, *)`):**
  - Resolves best locale from `Locale.preferredLanguages` (+ `Locale.current`) against `SpeechTranscriber.supportedLocale(equivalentTo:)` (when `SpeechTranscriber.isAvailable`), falling back to `DictationTranscriber.supportedLocale(equivalentTo:)`. Never silently substitutes English.
  - `getSpeechAvailability()` checks `AssetInventory.status(forModules:)` with zero side effects (no prompt, no download): returns `available: true` for `.installed`, `.supported`, or `.downloading`, and `false` for `.unsupported` or missing locale.
  - `prepareSpeechTranscriber()` (fire-and-forget on dictation start in `native-ios` mode) and `transcribeAudio()` coalesce per-locale `AssetInventory.assetInstallationRequest` downloads; offline/failed installs reject with retryable `ASSET_DOWNLOAD_FAILED` so the user keeps their audio and can tap Retry or Attach as voice.
  - `transcribeAudio({ requestId, wavBase64, locale })` writes the WAV to a unique temp file (deleted in `defer`), runs `SpeechAnalyzer` (`modelRetention: .lingering`) over `AVAudioFile` consuming all final results until the result stream finishes, supports `cancelTranscription({ requestId })` wired to `AbortSignal`, and returns `{ text, seconds }`. Never turns analyzer/decode errors into empty text.
  - Never calls `SFSpeechRecognizer.requestAuthorization`.

### 4. Settings UX and i18n
- `src/app/preferences/iosMicrophonePriority.ts`: `IOS_MICROPHONE_PRIORITIES = ['system', 'builtIn'] as const`, `DEFAULT_IOS_MICROPHONE_PRIORITY = 'system'`, type guard + sanitizer.
- `src/app/preferences/settings.ts`: add `iosMicrophonePriority` to `Settings`, `DEFAULT_SETTINGS`, `sanitizeSettings` (device-local, excluded from `ROAMING_SETTINGS`).
- `src/app/preferences/settingsRegistry.ts`: add `iosMicrophonePriority` under `page: 'chats'`, `group: 'settings.general.editor.sectionTitle'`, `scope: 'device'`, `hidden: (context) => !context.nativeIOS`.
- `src/app/settings/pages/Chats.tsx`: render `IosMicrophonePriorityTile` (`SettingTile` + `ChoiceButton`) inside the Editor section when `isNativeIOS()` is true.
- Add 5 translation keys across all 17 locale files in `src/app/i18n/locales/additions/*.json`.

### 5. Layering, Architecture Invariants, and Testing
- `src/app/preferences/iosMicrophonePriority.ts` (L1), `src/app/native/nativeAudio.ts` (L2), `src/app/composer/dictation/nativeIOSDictationTranscriber.ts` (L8), `src/app/settings/pages/Chats.tsx` (L14). Zero reverse layer imports; `liveCapture.ts`, `LiveCaptureIndicator.tsx`, `captureJournal.ts`, and `voiceSendDraftController.ts` remain untouched. `ClientNonUIFeatures.tsx` hosts `NativeIOSCaptureCallFeature`, which imports only `liveCapture.ts`, `callStore.ts`, and `nativeAudio.ts` for capture and call coordination.
- Tests:
  - `src/app/native/nativeAudio.test.ts` (unit tests for PCM streaming, tail flush, fMP4 voice chunks, interruption/error mapping, speech availability & abort cancellation).
  - `src/app/native/nativeAudioIOSContract.test.ts` (contract tests pinning `AVAudioSession` flags, `@available(iOS 26.0, *)`, no `SFSpeechRecognizer.requestAuthorization`, WebView navigation cleanup, `App` target registration).
  - Unit tests in `useDictationServer.test.tsx`, `useRoomInputDictation.test.tsx`, `startLiveDictation.test.ts`, `dictationSession.test.ts`, `voiceCaptureSession.test.ts`, `settings.test.ts`, `settingsRegistry.test.ts`, plus `localeAdditions.test.ts`, `i18nResources.test.ts`, `captureOwnership.architecture.test.ts`, `layering.test.ts`.
  - Xcode iOS build on Mac (`xcodebuild` for `App` simulator & device SDK + `scripts/ios-routing-test-project.rb`) verifying Swift compilation under `IPHONEOS_DEPLOYMENT_TARGET = 16.4` and Xcode 26/27 SDKs.
  - Playwright screenshot verification of the new **Microphone priority** setting tile in Settings -> Chats with Capacitor iOS stubbed (and hidden on web).
