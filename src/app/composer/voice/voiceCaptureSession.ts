import {
  shouldUseNativeIOSMicrophone,
  startNativeIOSVoiceRecorder,
} from '../../native/nativeAudio';
import { isNativeApp } from '../../native/nativeSso';
import {
  createFallbackWaveform,
  normalizeMatrixWaveform,
  timeDomainDataToWaveformPoint,
  VOICE_WAVEFORM_SAMPLE_INTERVAL_MS,
} from '../../lib/audioWaveform';
import { pauseAllMediaElements } from '../../lib/dom';
import {
  DEFAULT_VOICE_RECORDER_MIME_TYPE,
  getAudioFileExtension,
  getSupportedRecorderMimeType,
} from './voiceRecorderMime';
import { getMicrophoneAccessErrorMessage } from './microphoneAccess';
import { publishVoiceCaptureState, releaseVoiceCaptureState } from './voiceCaptureDiagnostics';
import { recordDeepTraceEvent } from '../../diagnostics/deepTrace';

export const VOICE_RECORDER_AUDIO_BITS_PER_SECOND = 32_000;
// Journal audio as it is recorded, without waiting for the final stop event.
export const VOICE_RECORDER_TIMESLICE_MS = 1_000;
// WebKit can skip the stop event; finish with the delivered audio instead of waiting forever.
export const VOICE_RECORDER_STOP_TIMEOUT_MS = 5_000;
export const VOICE_RECORDER_AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  channelCount: 1,
  sampleRate: 24_000,
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
};

const now = (): number => Date.now();

const getAudioContextConstructor = (): typeof AudioContext | undefined => {
  if (typeof window === 'undefined') return undefined;

  return (
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  );
};

const getInsecureContextVoiceRecorderMessage = (): string =>
  'Voice recording requires HTTPS (or localhost). Open MindRoom over HTTPS.';

export const getVoiceRecorderErrorMessage = (err: unknown): string => {
  if (typeof window !== 'undefined' && !window.isSecureContext && !isNativeApp()) {
    return getInsecureContextVoiceRecorderMessage();
  }
  return getMicrophoneAccessErrorMessage(err);
};

export type VoiceCapturePhase = 'idle' | 'requesting' | 'recording' | 'paused' | 'processing';
export type CapturedVoiceRecording = {
  file: File;
  duration: number;
  waveform: number[] | undefined;
  /** Its disk copy in the journal, when it has one. */
  recordingId?: string;
};
export type VoiceCaptureResult =
  | { status: 'captured'; recording: CapturedVoiceRecording }
  | { status: 'failed' }
  | { status: 'ignored' };
export type VoiceCaptureSnapshot = {
  phase: VoiceCapturePhase;
  elapsedMs: number;
  waveform: number[];
  /** Grows by one with each waveform sample, also once `waveform` stops growing; only its changes matter. */
  sampleCount: number;
  canPause: boolean;
  errorMessage: string | undefined;
};
export type VoiceCaptureSession = {
  getSnapshot: () => VoiceCaptureSnapshot;
  subscribe: (listener: () => void) => () => void;
  start: () => Promise<boolean>;
  canStop: () => boolean;
  pause: () => boolean;
  resume: () => boolean;
  finish: () => Promise<VoiceCaptureResult>;
  /** Stops the recorder as when it stops on its own: the audio it has parks (`onPark`). */
  park: () => void;
  /**
   * Ends capture now: the microphone is released at once and the audio leaves memory. Its disk
   * copy stays, unlocked, for the account to recover on a later page load.
   */
  reset: () => void;
  /** `reset`, and the disk copy goes too: a confirmed Discard. Resolves once it is gone. */
  discard: () => Promise<void>;
};

type VoiceRecorder = Pick<MediaRecorder, 'state' | 'mimeType' | 'pause' | 'resume' | 'stop'> &
  Pick<EventTarget, 'addEventListener' | 'removeEventListener'> & { cancel?: () => void };

/** The recording's disk copy (`capture/captureJournal.ts`), which this tab holds the lock of. */
type CaptureJournal = {
  id: string;
  append: (seq: number, data: Blob, elapsedMs: number) => Promise<void>;
  remove: () => Promise<void>;
  release: () => void;
};

type Generation = {
  journal?: CaptureJournal;
  /** Settles once the disk copy of a discarded recording is gone. */
  removed?: Promise<void>;
  acceptsEvents: boolean;
  recorder?: VoiceRecorder;
  stream?: MediaStream;
  audioContext?: AudioContext;
  source?: MediaStreamAudioSourceNode;
  /** The level now, as a Matrix waveform point. */
  readLevel?: () => number;
  timer?: ReturnType<typeof setInterval>;
  sampleTimer?: ReturnType<typeof setInterval>;
  stopTimer?: ReturnType<typeof setTimeout>;
  finishStop?: (failed?: boolean) => void;
  chunks: Blob[];
  samples: number[];
  elapsedMs: number;
  startedAt?: number;
  /** A Send asked for the audio: the recorder's stop is expected. */
  sending?: true;
  resolve?: (result: VoiceCaptureResult) => void;
  detach?: () => void;
};

const freezeSnapshot = (snapshot: VoiceCaptureSnapshot): VoiceCaptureSnapshot =>
  Object.freeze({ ...snapshot, waveform: Object.freeze([...snapshot.waveform]) as number[] });
const idleSnapshot = (): VoiceCaptureSnapshot =>
  freezeSnapshot({
    phase: 'idle',
    elapsedMs: 0,
    waveform: createFallbackWaveform(),
    sampleCount: 0,
    canPause: true,
    errorMessage: undefined,
  });

/**
 * `beginJournal` opens the disk copy each chunk is written to; `onPark` takes the audio of a
 * recorder that stopped on its own and says whether it kept it. Both are injected
 * (`startLiveVoiceRecording.ts`): capture knows no storage and no draft.
 */
export const createVoiceCaptureSession = (
  beginJournal?: (startedAt: number, mimeType: string) => CaptureJournal | undefined,
  onPark?: (recording: CapturedVoiceRecording) => boolean
): VoiceCaptureSession => {
  const source = Symbol('voice-recorder');
  const listeners = new Set<() => void>();
  let snapshot = idleSnapshot();
  let current: Generation | undefined;

  const owns = (generation: Generation) => current === generation && generation.acceptsEvents;
  // A subscriber can accept a stop without replacing the generation.
  const isRecording = (generation: Generation) =>
    owns(generation) && !generation.sending && generation.recorder?.state === 'recording';

  const publish = (changes: Partial<VoiceCaptureSnapshot>) => {
    snapshot = freezeSnapshot({ ...snapshot, ...changes });
    if (changes.phase)
      publishVoiceCaptureState(source, changes.phase === 'idle' ? 'inactive' : changes.phase);
    listeners.forEach((listener) => listener());
  };
  const elapsed = (generation: Generation) =>
    generation.elapsedMs +
    (generation.startedAt === undefined ? 0 : Math.max(0, now() - generation.startedAt));
  const clearTimers = (generation: Generation) => {
    if (generation.timer !== undefined) clearInterval(generation.timer);
    if (generation.sampleTimer !== undefined) clearInterval(generation.sampleTimer);
    generation.timer = undefined;
    generation.sampleTimer = undefined;
  };
  const closeAudio = (generation: Generation) => {
    try {
      generation.source?.disconnect();
    } catch {
      /* Already disconnected. */
    }
    generation.source = undefined;
    generation.readLevel = undefined;
    const context = generation.audioContext;
    generation.audioContext = undefined;
    if (context && context.state !== 'closed') {
      try {
        void context.close().catch(() => undefined);
      } catch {
        /* Best-effort native cleanup. */
      }
    }
  };
  const releaseResources = (generation: Generation) => {
    clearTimers(generation);
    closeAudio(generation);
    const stream = generation.stream;
    generation.stream = undefined;
    stream?.getTracks().forEach((track) => {
      try {
        track.stop();
      } catch {
        /* Release other tracks too. */
      }
    });
    generation.startedAt = undefined;
  };
  // An accepted stop keeps its deadline until the generation ends.
  const clearStopTimer = (generation: Generation) => {
    if (generation.stopTimer !== undefined) clearTimeout(generation.stopTimer);
    generation.stopTimer = undefined;
  };
  const retire = (generation: Generation, forget = false) => {
    generation.acceptsEvents = false;
    clearStopTimer(generation);
    generation.detach?.();
    generation.detach = undefined;
    const { recorder, journal } = generation;
    const flush = journal && recorder && !forget;
    if (flush) {
      // Only the old journal receives the tail. Reset cannot park it in the new account.
      let count = generation.chunks.length;
      const elapsedMs = elapsed(generation);
      const onData = (event: Event) => {
        const { data } = event as BlobEvent;
        if (data.size === 0) return;
        void journal.append(count, data, elapsedMs).catch(() => undefined);
        count += 1;
      };
      const keep = () => {
        clearTimeout(giveUp);
        recorder.removeEventListener('dataavailable', onData);
        recorder.removeEventListener('stop', keep);
        if (recorder.cancel) recorder.removeEventListener('error', keep);
        if (count) journal.release();
        else void journal.remove();
      };
      const giveUp = setTimeout(() => {
        keep();
        recorder.cancel?.();
      }, VOICE_RECORDER_STOP_TIMEOUT_MS);
      recorder.addEventListener('dataavailable', onData);
      recorder.addEventListener('stop', keep);
      if (recorder.cancel) recorder.addEventListener('error', keep);
    } else generation.removed = journal?.remove();
    if (recorder) {
      try {
        if (recorder.cancel && !flush) recorder.cancel();
        else if (recorder.state !== 'inactive') recorder.stop();
      } catch {
        /* Tracks still release below. */
      }
    }
    releaseResources(generation);
    generation.recorder = undefined;
    generation.journal = undefined;
    generation.chunks = [];
    generation.samples = [];
    generation.resolve?.({ status: 'ignored' });
    generation.resolve = undefined;
  };
  const end = (forget: boolean) => {
    const generation = current;
    current = undefined;
    if (generation) retire(generation, forget);
    publish(idleSnapshot());
    return generation?.removed;
  };
  const sample = (generation: Generation) => {
    if (current !== generation || !generation.acceptsEvents || !generation.readLevel) return;
    generation.samples.push(generation.readLevel());
    if (generation.samples.length > 1200)
      generation.samples.splice(0, generation.samples.length - 1200);
    publish({ waveform: generation.samples, sampleCount: snapshot.sampleCount + 1 });
  };
  const startTimers = (generation: Generation) => {
    clearTimers(generation);
    generation.timer = setInterval(() => {
      if (current === generation)
        publish({ elapsedMs: Math.max(0, Math.round(elapsed(generation))) });
    }, 200);
    if (generation.readLevel) {
      generation.sampleTimer = setInterval(
        () => sample(generation),
        VOICE_WAVEFORM_SAMPLE_INTERVAL_MS
      );
      sample(generation);
    }
  };
  const setupAnalyser = (generation: Generation, stream: MediaStream) => {
    const Constructor = getAudioContextConstructor();
    if (!Constructor) return;
    try {
      const context = new Constructor();
      generation.audioContext = context;
      generation.source = context.createMediaStreamSource(stream);
      const analyser = context.createAnalyser();
      analyser.fftSize = 2048;
      generation.source.connect(analyser);
      const buffer = new Uint8Array(analyser.fftSize);
      generation.readLevel = () => {
        analyser.getByteTimeDomainData(buffer);
        return timeDomainDataToWaveformPoint(buffer);
      };
      if (context.state === 'suspended') void context.resume().catch(() => undefined);
    } catch {
      closeAudio(generation);
    }
  };
  const finishStop = (
    generation: Generation,
    recorder: VoiceRecorder,
    mimeType: string | undefined,
    failed: boolean
  ) => {
    if (!generation.acceptsEvents) return;
    generation.acceptsEvents = false;
    clearStopTimer(generation);
    generation.detach?.();
    generation.detach = undefined;
    generation.elapsedMs = elapsed(generation);
    releaseResources(generation);
    generation.recorder = undefined;
    const journal = generation.journal;
    generation.journal = undefined;
    const resolve = generation.resolve;
    generation.resolve = undefined;
    const isCurrent = current === generation;
    const update = (changes: Partial<VoiceCaptureSnapshot>) => {
      if (isCurrent) publish(changes);
    };
    // Park unsolicited stops and failed native stops, even if a Send requested the stop.
    const unexpected = failed || !generation.sending;
    const park = unexpected && !!onPark;
    if (!generation.chunks.length || (unexpected && !park)) {
      if (failed && generation.chunks.length) journal?.release();
      else void journal?.remove();
      update(
        unexpected
          ? {
              ...idleSnapshot(),
              errorMessage: 'Voice recording stopped unexpectedly. Please record again.',
            }
          : { phase: 'idle', errorMessage: 'No audio data was captured.' }
      );
      generation.chunks = [];
      generation.samples = [];
      resolve?.({ status: generation.sending ? 'failed' : 'ignored' });
      return;
    }
    const chunkMimeType = generation.chunks.find((chunk) => chunk.type)?.type;
    const outputMimeType =
      recorder.mimeType || mimeType || chunkMimeType || DEFAULT_VOICE_RECORDER_MIME_TYPE;
    const blob = new Blob(generation.chunks, { type: outputMimeType });
    const duration = Math.max(1, Math.round(generation.elapsedMs));
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = new File(
      [blob],
      'voice-message-' + timestamp + '.' + getAudioFileExtension(outputMimeType),
      { type: outputMimeType }
    );
    const waveform =
      generation.samples.length > 0 ? normalizeMatrixWaveform(generation.samples) : undefined;
    generation.chunks = [];
    generation.samples = [];
    // The facade retains processing until delivery begins; capture diagnostics end here.
    if (isCurrent) releaseVoiceCaptureState(source);
    const recording = { file, duration, waveform, ...(journal && { recordingId: journal.id }) };
    if (!park) {
      resolve?.({ status: 'captured', recording });
      return;
    }
    // Not kept (the draft slot is taken): the disk copy waits, unlocked, for a later page load.
    if (!onPark?.(recording)) journal?.release();
    update(idleSnapshot());
    resolve?.({ status: generation.sending ? 'failed' : 'ignored' });
  };
  const start = async () => {
    if (snapshot.phase !== 'idle' || current?.acceptsEvents) return false;
    if (current) retire(current);
    const generation: Generation = { acceptsEvents: true, chunks: [], samples: [], elapsedMs: 0 };
    current = generation;
    publish({ errorMessage: undefined });
    if (!owns(generation)) return false;
    const useNativeIOS = shouldUseNativeIOSMicrophone();
    if (
      !useNativeIOS &&
      (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined')
    ) {
      current = undefined;
      retire(generation);
      publish({ errorMessage: 'Voice recording is not supported in this browser.' });
      return false;
    }
    if (
      !useNativeIOS &&
      typeof window !== 'undefined' &&
      !window.isSecureContext &&
      !isNativeApp()
    ) {
      current = undefined;
      retire(generation);
      publish({ errorMessage: getInsecureContextVoiceRecorderMessage() });
      return false;
    }
    pauseAllMediaElements();
    publish({ ...idleSnapshot(), phase: 'requesting' });
    if (!owns(generation)) return false;
    try {
      let recorder: VoiceRecorder;
      let browserRecorder: MediaRecorder | undefined;
      let mimeType: string | undefined;
      if (useNativeIOS) {
        const nativeRecorder = await startNativeIOSVoiceRecorder();
        if (!owns(generation)) {
          nativeRecorder.cancel();
          return false;
        }
        recorder = nativeRecorder;
        generation.readLevel = () => nativeRecorder.level();
      } else {
        let stream: MediaStream;
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: VOICE_RECORDER_AUDIO_CONSTRAINTS,
          });
        } catch (err) {
          if (err instanceof DOMException && err.name === 'OverconstrainedError') {
            if (!owns(generation)) return false;
            stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          } else throw err;
        }
        if (!owns(generation)) {
          stream.getTracks().forEach((track) => track.stop());
          return false;
        }
        generation.stream = stream;
        mimeType = getSupportedRecorderMimeType();
        const options: MediaRecorderOptions = {
          audioBitsPerSecond: VOICE_RECORDER_AUDIO_BITS_PER_SECOND,
        };
        if (mimeType) options.mimeType = mimeType;
        browserRecorder = new MediaRecorder(stream, options);
        recorder = browserRecorder;
      }
      generation.recorder = recorder;
      publish({
        canPause: typeof recorder.pause === 'function' && typeof recorder.resume === 'function',
      });
      if (!owns(generation)) return false;
      if (generation.stream) setupAnalyser(generation, generation.stream);
      const onData = (event: Event) => {
        const { data } = event as BlobEvent;
        if (!generation.acceptsEvents || data.size === 0) return;
        const seq = generation.chunks.length;
        generation.chunks.push(data);
        // A failed write never stops the recording.
        void generation.journal?.append(seq, data, elapsed(generation)).catch(() => undefined);
      };
      generation.finishStop = (failed = false) =>
        finishStop(generation, recorder, mimeType, failed);
      const onStop = () => generation.finishStop?.();
      const onError = () => generation.finishStop?.(true);
      recorder.addEventListener('dataavailable', onData);
      recorder.addEventListener('stop', onStop);
      if (recorder.cancel) recorder.addEventListener('error', onError);
      generation.detach = () => {
        recorder.removeEventListener?.('dataavailable', onData);
        recorder.removeEventListener?.('stop', onStop);
        if (recorder.cancel) recorder.removeEventListener?.('error', onError);
      };
      generation.startedAt = now();
      try {
        generation.journal = beginJournal?.(
          generation.startedAt,
          recorder.mimeType || mimeType || DEFAULT_VOICE_RECORDER_MIME_TYPE
        );
      } catch {
        // Storage is best effort; capture still works from memory.
      }
      browserRecorder?.start(VOICE_RECORDER_TIMESLICE_MS);
      startTimers(generation);
      if (!isRecording(generation)) return false;
      publish({ phase: 'recording' });
      return isRecording(generation);
    } catch (err) {
      if (current === generation) {
        current = undefined;
        retire(generation);
        publish({ phase: 'idle', elapsedMs: 0, errorMessage: getVoiceRecorderErrorMessage(err) });
      }
      return false;
    }
  };
  const canStop = () =>
    !!current &&
    !current.sending &&
    (current.recorder?.state === 'recording' || current.recorder?.state === 'paused');
  /** Stops the recorder for a Send, which gets the audio, or to park it. */
  const stop = (sending: boolean): Promise<VoiceCaptureResult> => {
    if (!canStop()) return Promise.resolve({ status: 'ignored' });
    const generation = current!;
    generation.elapsedMs = Math.max(0, Math.round(elapsed(generation)));
    generation.startedAt = undefined;
    if (sending) generation.sending = true;
    clearTimers(generation);
    return new Promise((resolve) => {
      // A processing subscriber can reset the session synchronously.
      generation.resolve = resolve;
      publish({ elapsedMs: generation.elapsedMs, phase: 'processing' });
      if (!generation.acceptsEvents) return;
      try {
        const recorder = generation.recorder!;
        recorder.stop();
        if (!generation.acceptsEvents) return;
        generation.stopTimer = setTimeout(() => {
          recordDeepTraceEvent('voice.capture.stop_timeout', {
            chunk_count: generation.chunks.length,
          });
          recorder.cancel?.();
          generation.finishStop?.(!!recorder.cancel);
        }, VOICE_RECORDER_STOP_TIMEOUT_MS);
      } catch (err) {
        generation.resolve = undefined;
        retire(generation);
        if (current === generation) {
          current = undefined;
          publish({ phase: 'idle', errorMessage: getVoiceRecorderErrorMessage(err) });
        }
        resolve({ status: 'failed' });
      }
    });
  };
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start,
    canStop,
    pause: () => {
      const generation = current;
      if (!generation?.recorder || snapshot.phase !== 'recording' || !snapshot.canPause)
        return false;
      try {
        generation.recorder.pause();
      } catch {
        publish({ canPause: false });
        return false;
      }
      generation.elapsedMs = elapsed(generation);
      generation.startedAt = undefined;
      clearTimers(generation);
      publish({ phase: 'paused', elapsedMs: Math.max(0, Math.round(generation.elapsedMs)) });
      return true;
    },
    resume: () => {
      const generation = current;
      if (!generation?.recorder || snapshot.phase !== 'paused' || !snapshot.canPause) return false;
      try {
        generation.recorder.resume();
      } catch {
        publish({ canPause: false });
        return false;
      }
      generation.startedAt = now();
      startTimers(generation);
      if (!isRecording(generation)) return false;
      publish({ phase: 'recording' });
      return isRecording(generation);
    },
    finish: () => stop(true),
    // A session with no recorder yet has no audio to park: it ends. One whose recorder is
    // already stopping is left to finish, or its audio would be lost.
    park: () => {
      if (canStop()) void stop(false);
      else if (!current?.recorder) void end(false);
    },
    reset: () => void end(false),
    discard: async () => end(true),
  };
};
