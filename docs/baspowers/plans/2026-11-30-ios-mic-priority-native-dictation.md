# iOS Microphone Priority and Native On-Device Dictation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: implement this plan task-by-task with the skill named in **Execution**. Steps use checkbox (`- [ ]`) syntax.

**Execution:** `baspowers:subagent-driven-development` with `sol@xhigh` (`minimal: true`) implementer subagents; `opus` and `astra@xhigh` full-diff review after implementation.

**Goal:** Add an iOS device-local microphone priority setting (preferring the built-in microphone over Bluetooth/AirPods while keeping A2DP stereo output for both dictation and voice messages) and automatic iOS 26 on-device `SpeechAnalyzer` dictation fallback when no MindRoom server STT is configured.

**Architecture:** One Swift Capacitor plugin (`MindRoomAudioPlugin` + `MindRoomSpeechTranscriber` actor) handles native `AVAudioSession`/`AVAudioEngine` capture (16 kHz Int16 PCM for dictation; 1 s fMP4 `audio/mp4` chunks via `AVAssetWriter` for crash-recoverable voice messages) and iOS 26 `SpeechAnalyzer` segment transcription. TypeScript adapts the plugin cleanly in `src/app/native/nativeAudio.ts` (L2), plugs into existing `DictationCaptureFactory`, `DictationTranscriber`, and `VoiceRecorder` seams (L8), and exposes the iOS-only setting in Settings -> Chats (L1/L14).

**Tech Stack:** TypeScript, React, Jotai, Vitest, ESLint (`LAYERS`), Capacitor 8, Swift (`AVFoundation`, `AVFAudio`, `UniformTypeIdentifiers`, `@available(iOS 26.0, *) Speech`).

**Spec:** `docs/baspowers/specs/2026-11-30-ios-mic-priority-native-dictation-design.md`

## Global Constraints

- `IPHONEOS_DEPLOYMENT_TARGET = 16.4`; gate `AVAudioApplication.requestRecordPermission` on `@available(iOS 17.0, *)` (fallback `AVAudioSession.requestRecordPermission`) and all `SpeechAnalyzer` / `SpeechTranscriber` / `DictationTranscriber` / `AssetInventory` code on `#if canImport(Speech)` + `@available(iOS 26.0, *)`.
- Never call `SFSpeechRecognizer.requestAuthorization` and do not add `NSSpeechRecognitionUsageDescription` to `Info.plist`.
- Respect `eslint.config.mjs` `LAYERS` and `captureOwnership.architecture.test.ts` (zero runtime imports added to `liveCapture.ts`, `LiveCaptureIndicator.tsx`, `captureJournal.ts`, `ClientNonUIFeatures.tsx`, `voiceSendDraftController.ts`; keep `dictationSession.ts` free of React/Jotai/Matrix/Slate).
- No em dashes in code comments, docs, or commit messages.
- Strict TypeScript (`just typecheck` + `just strict`), type-aware ESLint (`just lint`), all 17 locale overlays (`localeAdditions.test.ts`), and `xcodebuild` compilation on Mac (`basnijholt-macbook-pro-m5` / `m2`).
- Run heavy builds/tests/e2e remotely (`m5`, `m2`, `dev-lxc`), keeping `pc` under 50% CPU/RAM.

## Review Focus

1. **Origin isolation across crash recovery and detached failed sends:** a local recording (`originApiUrl = 'native-ios://speech-analyzer'`) must never bind or upload to a MindRoom server even after reload or server configuration; a server recording must never bind to native iOS.
2. **Transient server outage vs unconfigured server:** a first-ever 503/network failure or 403 must never trigger native iOS fallback; only settled missing server or permanent `unconfigured` (404 / `{ enabled: false }`) enables native fallback.
3. **AirPods A2DP preservation in `builtIn` mode:** `AVAudioSession` uses `.playAndRecord`, mode `.default`, options `[.allowBluetoothA2DP]` (omitting `.allowBluetoothHFP`/`.allowBluetooth` and `.defaultToSpeaker`), sets `preferredInput` to `.builtInMic` if available, and always resets `preferredInput = nil` + deactivates with `.notifyOthersOnDeactivation` on release.
4. **Voice message crash-recovery chunks:** native voice capture streams fragmented MP4 (`audio/mp4`) chunks every ~1 s via `AVAssetWriterDelegate` so `captureJournal.ts` chunk concatenation produces a valid playable recording after reload/crash.
5. **Lifecycle & cancellation:** WebView navigation/termination stops native capture and deactivates `AVAudioSession`; `AbortSignal` cancels in-flight native `SpeechAnalyzer` work; stale capture IDs are ignored after Pause/Resume.

---

### Task 1: Device-Local Setting, Settings Registry, Chats Page Tile, and 17-Locale i18n

**Files:**
- Create: `src/app/preferences/iosMicrophonePriority.ts`
- Modify: `src/app/preferences/settings.ts`
- Modify: `src/app/preferences/settingsRegistry.ts`
- Modify: `src/app/settings/pages/Chats.tsx`
- Modify: `src/app/i18n/locales/additions/*.json` (all 17 locales)
- Test: `src/app/preferences/settings.test.ts`, `src/app/preferences/settingsRegistry.test.ts`, `src/app/settings/pages/Chats.test.tsx`, `src/app/i18n/localeAdditions.test.ts`

**Interfaces:**
- Produces in `src/app/preferences/iosMicrophonePriority.ts`:
  - `IOS_MICROPHONE_PRIORITIES = ['system', 'builtIn'] as const`
  - `IosMicrophonePriority = (typeof IOS_MICROPHONE_PRIORITIES)[number]`
  - `DEFAULT_IOS_MICROPHONE_PRIORITY: IosMicrophonePriority = 'system'`
  - `isIosMicrophonePriority(value: unknown): value is IosMicrophonePriority`
  - `sanitizeIosMicrophonePriority(value: unknown): IosMicrophonePriority`
- Produces on `Settings`: `iosMicrophonePriority: IosMicrophonePriority` (device-only, excluded from `ROAMING_SETTINGS`).

- [ ] **Step 1:** Create `iosMicrophonePriority.ts` and wire `iosMicrophonePriority` into `settings.ts` (type, default, sanitizer), `settingsRegistry.ts` (`id: 'iosMicrophonePriority'`, `page: 'chats'`, `group: 'settings.general.editor.sectionTitle'`, `scope: 'device'`, `hidden: (context) => !context.nativeIOS`), and `Chats.tsx` (`IosMicrophonePriorityTile` gated by `isNativeIOS()`).
- [ ] **Step 2:** Add the 5 i18n keys (`featureUi.settings.iosMicrophonePriority.{title,description,system,builtIn}`, `featureUi.settings.keywords.iosMicrophonePriority`) to all 17 files in `src/app/i18n/locales/additions/*.json`.
- [ ] **Step 3:** Add unit tests covering setting default/sanitization, device-only scope, `nativeIOS` visibility in registry and `Chats.tsx`, and run `settings.test.ts`, `settingsRegistry.test.ts`, `settingsRegistry.pages.test.ts`, `Chats.test.tsx`, `localeAdditions.test.ts`.
- [ ] **Step 4:** Commit Task 1.

---

### Task 2: Native iOS Plugin (`MindRoomAudioPlugin.swift`, `MindRoomSpeechTranscriber.swift`), Registration, and TS Bridge (`nativeAudio.ts`)

**Files:**
- Create: `ios/App/App/MindRoomAudioPlugin.swift`
- Create: `ios/App/App/MindRoomSpeechTranscriber.swift`
- Modify: `ios/App/App/MindRoomBridgeViewController.swift`
- Modify: `ios/App/App.xcodeproj/project.pbxproj`
- Create: `src/app/native/nativeAudio.ts`
- Test: `src/app/native/nativeAudio.test.ts`, `src/app/native/nativeAudioIOSContract.test.ts`

**Interfaces:**
- Produces Swift plugin `MindRoomAudio` (`MindRoomAudioPlugin`) with methods:
  - `startDictationCapture({ priority }) -> { id }`
  - `stopDictationCapture({ id }) -> { tailPcm16?: string }`
  - `cancelDictationCapture({ id }) -> void`
  - `startVoiceRecording({ priority }) -> { id }`
  - `pauseVoiceRecording({ id }) -> void`
  - `resumeVoiceRecording({ id }) -> void`
  - `stopVoiceRecording({ id }) -> void`
  - `cancelVoiceRecording({ id }) -> void`
  - `getSpeechAvailability({}) -> { available: boolean, locale?: string, assetStatus?: 'installed' | 'supported' | 'downloading' | 'unsupported' }`
  - `prepareSpeechTranscriber({ locale? }) -> void`
  - `transcribeAudio({ requestId, wavBase64, locale? }) -> { text: string, seconds: number }`
  - `cancelTranscription({ requestId }) -> void`
- Produces Swift events: `pcmFrame`, `captureInterrupted`, `voiceChunk`, `voiceInterrupted`.
- Produces in `src/app/native/nativeAudio.ts`:
  - `isNativeIOSAudioAvailable(): boolean`
  - `shouldUseNativeIOSMicrophone(): boolean` (`isNativeIOSAudioAvailable() && getSettings().iosMicrophonePriority === 'builtIn'`)
  - `startNativeIOSDictationCapture(callbacks: { onFrame: (frame: Float32Array) => void; onInterrupted: () => void; signal?: AbortSignal }): Promise<{ readLevel: () => number; stopAndFlush: () => Promise<void>; dispose: () => void }>`
  - `startNativeIOSVoiceRecorder(): Promise<NativeIOSVoiceRecorder>` (`EventTarget` emitting `dataavailable` + `stop`, with `state`, `mimeType: 'audio/mp4'`, `pause()`, `resume()`, `stop()`, `level(): number`)
  - `getNativeIOSSpeechAvailability(): Promise<NativeIOSSpeechAvailability>`
  - `prepareNativeIOSSpeech(locale?: string): Promise<void>`
  - `transcribeNativeIOSAudio(wav: Blob, options?: { locale?: string; signal?: AbortSignal }): Promise<{ text: string; seconds: number }>`
  - `NativeIOSAudioError` (`code`, `retryable`)

- [ ] **Step 1:** Implement `MindRoomAudioPlugin.swift` and `MindRoomSpeechTranscriber.swift`, register in `MindRoomBridgeViewController.swift`, and add both files to the `App` target in `project.pbxproj`.
- [ ] **Step 2:** Implement `src/app/native/nativeAudio.ts` (L2, importing only `@capacitor/core`, L1 `preferences`, L2 `nativeSso`, L0 `lib/audioWaveform`).
- [ ] **Step 3:** Add `nativeAudio.test.ts` and `nativeAudioIOSContract.test.ts` verifying PCM decoding/tail flush/stale-ID isolation, fMP4 voice recorder events/pause/resume/interruption, speech availability/abort cancellation/error mapping, and Swift contract assertions (`AVAudioSession` flags, `@available(iOS 26.0, *)`, no `SFSpeechRecognizer.requestAuthorization`, navigation cleanup, `project.pbxproj` membership).
- [ ] **Step 4:** Run unit tests and compile the iOS `App` target on Mac (`xcodebuild`).
- [ ] **Step 5:** Commit Task 2.

---

### Task 3: Composer Integration (Dictation Capture, Voice Capture, Native iOS 26 Fallback & Recovery)

**Files:**
- Create: `src/app/composer/dictation/nativeIOSDictationTranscriber.ts`
- Modify: `src/app/composer/dictation/api.ts`
- Modify: `src/app/composer/dictation/useDictationServer.ts`
- Modify: `src/app/composer/dictation/dictationAudioCapture.ts`
- Modify: `src/app/composer/dictation/dictationSession.ts`
- Modify: `src/app/composer/dictation/startLiveDictation.ts`
- Modify: `src/app/composer/dictation/useRoomInputDictation.tsx`
- Modify: `src/app/composer/voice/voiceCaptureSession.ts`
- Test: `src/app/composer/dictation/{api,useDictationServer,useRoomInputDictation,startLiveDictation,dictationSession}.test.ts(x)`, `src/app/composer/voice/voiceCaptureSession.test.ts`, `src/app/composer/capture/__tests__/captureOwnership.architecture.test.ts`

**Interfaces:**
- Consumes `src/app/native/nativeAudio.ts` from Task 2.
- Produces in `src/app/composer/dictation/nativeIOSDictationTranscriber.ts`:
  - `NATIVE_IOS_DICTATION_ORIGIN = 'native-ios://speech-analyzer'`
  - `DictationTranscriberError` (`retryable: boolean`)
  - `createNativeIOSDictationTranscriber(locale?: string): DictationTranscriber` (`refine: false`)
- Produces in `src/app/composer/dictation/api.ts`:
  - `DictationAvailabilityReason = 'enabled' | 'unconfigured' | 'forbidden' | 'transient'`
  - `readCachedDictationReason(sessions, roomId, now?): DictationAvailabilityReason | undefined`
- Produces in `src/app/composer/dictation/useDictationServer.ts`:
  - `DictationServerInfo.mode: 'server' | 'native-ios' | undefined`
  - `DictationServerInfo.nativeLocale?: string`

- [ ] **Step 1:** Update `api.ts` and `useDictationServer.ts` for exact probe reasons (`enabled`/`unconfigured`/`forbidden`/`transient`) and server-first -> native-iOS-26 fallback.
- [ ] **Step 2:** Create `nativeIOSDictationTranscriber.ts`; update `dictationAudioCapture.ts` (`createDefaultDictationCaptureFactory`), `dictationSession.ts` (`refine?: false` singleton `fallback` groups + `DictationTranscriberError.retryable`), `startLiveDictation.ts` (provider-isolated recovery for `NATIVE_IOS_DICTATION_ORIGIN`), `useRoomInputDictation.tsx` (mode-aware start, warmup `prepareNativeIOSSpeech`, and origin-isolated lazy binding), and `voiceCaptureSession.ts` (native iOS `VoiceRecorder` branch when `shouldUseNativeIOSMicrophone()` is true).
- [ ] **Step 3:** Add comprehensive tests for all 5 Review Focus items and run the affected Vitest suites + architecture & layering tests.
- [ ] **Step 4:** Commit Task 3.

---

### Task 4: Full Verification, Mac Xcode Build, Playwright Screenshot, Code Review, Cleanup & PR

- [ ] **Step 1:** Run full check suite remotely (`just typecheck`, `just strict`, `just lint`, `just test`, `just script-tests`, `just license-check`, `npx vite build`) + Mac `xcodebuild` for `App` target and `scripts/ios-routing-test-project.rb`.
- [ ] **Step 2:** Capture Playwright before/after screenshots of Settings -> Chats showing the new **Microphone priority** tile (with Capacitor iOS stubbed) and verify it is hidden on web.
- [ ] **Step 3:** Run full-diff code review with `opus` and `astra@xhigh` in parallel, triage & fix blocking issues, run fresh blind re-check + simplification pass (`scanning-for-simplifications`), score PR (`scoring-pull-requests`), push, and open PR with `--attach` screenshots.
