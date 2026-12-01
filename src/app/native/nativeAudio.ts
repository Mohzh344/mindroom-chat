import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { analyserRmsToMatrixPoint } from '../lib/audioWaveform';
import { getSettings } from '../preferences/settings';
import { isNativeIOS } from './nativeSso';

const NAME = 'MindRoomAudio';
const FRAME_SAMPLES = 1_536;
type CaptureId = { id: string };
type CaptureOptions = { priority: ReturnType<typeof getSettings>['iosMicrophonePriority'] };
type SpeechOptions = { locale?: string };
type Transcript = { text: string; seconds: number };

type AudioEvents = {
  pcmFrame: CaptureId & { seq: number; pcm16: string; rms: number };
  captureInterrupted: CaptureId;
  voiceChunk: CaptureId & { data: string };
  voiceLevel: CaptureId & { rms: number };
  voiceInterrupted: CaptureId;
};

export type NativeIOSSpeechAvailability = {
  available: boolean;
  locale?: string;
  assetStatus?: 'installed' | 'supported' | 'downloading' | 'unsupported';
};

type AudioPlugin = {
  addListener<K extends keyof AudioEvents>(
    name: K,
    listener: (event: AudioEvents[K]) => void
  ): Promise<PluginListenerHandle>;
  startDictationCapture(options: CaptureOptions): Promise<CaptureId>;
  stopDictationCapture(options: CaptureId): Promise<{ tailPcm16?: string } | undefined>;
  cancelDictationCapture(options: CaptureId): Promise<void>;
  startVoiceRecording(options: CaptureOptions): Promise<CaptureId>;
  pauseVoiceRecording(options: CaptureId): Promise<void>;
  resumeVoiceRecording(options: CaptureId): Promise<void>;
  stopVoiceRecording(options: CaptureId): Promise<void>;
  cancelVoiceRecording(options: CaptureId): Promise<void>;
  getSpeechAvailability(): Promise<NativeIOSSpeechAvailability>;
  prepareSpeechTranscriber(options: SpeechOptions): Promise<void>;
  transcribeAudio(
    options: SpeechOptions & { requestId: string; wavBase64: string }
  ): Promise<Transcript>;
  cancelTranscription(options: { requestId: string }): Promise<void>;
};

let audioPlugin: AudioPlugin | undefined;
const plugin = () => (audioPlugin ??= registerPlugin<AudioPlugin>(NAME));
const captureOptions = (): CaptureOptions => ({ priority: getSettings().iosMicrophonePriority });

// Include requests in flight so calls can also park a capture awaiting permission.
const nativeCaptures = new Set<CaptureEvents>();
export const hasActiveNativeIOSCapture = (): boolean => nativeCaptures.size > 0;

export const isNativeIOSAudioAvailable = (): boolean =>
  isNativeIOS() && Capacitor.isPluginAvailable(NAME);
export const shouldUseNativeIOSMicrophone = (priority?: CaptureOptions['priority']): boolean =>
  isNativeIOSAudioAvailable() && (priority ?? getSettings().iosMicrophonePriority) === 'builtIn';

export class NativeIOSAudioError extends Error {
  readonly retryable: boolean;

  constructor(
    message: string,
    readonly code: string
  ) {
    super(message);
    this.name = 'NativeIOSAudioError';
    this.retryable = code === 'ASSET_DOWNLOAD_FAILED' || code === 'TRANSCRIPTION_FAILED';
  }
}

const nativeError = (error: unknown): NativeIOSAudioError => {
  const details = typeof error === 'object' && error !== null ? error : {};
  const code = 'code' in details && typeof details.code === 'string' ? details.code : 'UNKNOWN';
  const message =
    'message' in details && typeof details.message === 'string'
      ? details.message
      : 'Native iOS audio failed';
  return new NativeIOSAudioError(message, code);
};

const abortError = () => new DOMException('Aborted', 'AbortError');
const microphoneError = (error: unknown) => {
  if (error instanceof DOMException) return error;
  const native = nativeError(error);
  switch (native.code) {
    case 'PERMISSION_DENIED':
      return new DOMException(native.message, 'NotAllowedError');
    case 'NO_MICROPHONE':
      return new DOMException(native.message, 'NotFoundError');
    case 'MICROPHONE_BUSY':
    case 'AUDIO_CAPTURE_FAILED':
      return new DOMException(native.message, 'NotReadableError');
    case 'CANCELLED':
      return abortError();
    default:
      return native;
  }
};

const discard = (work: Promise<unknown>) => void work.catch(() => undefined);
const decode = (base64: string) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));

const decodeFrame = (base64: string): Float32Array | undefined => {
  const bytes = decode(base64);
  if (bytes.byteLength !== FRAME_SAMPLES * 2) return undefined;
  const pcm = new DataView(bytes.buffer);
  return Float32Array.from(
    { length: FRAME_SAMPLES },
    (_, index) => pcm.getInt16(index * 2, true) / 32_768
  );
};

const abortable = async <T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
  cancel: () => void
): Promise<T> => {
  if (!signal) return work;
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      cancel();
      reject(abortError());
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
};

class CaptureEvents {
  private handles: PluginListenerHandle[] = [];
  private buffered: ((id: string) => void)[] | undefined = [];
  private id: string | undefined;
  private isClosed = false;

  constructor() {
    nativeCaptures.add(this);
  }

  get closed() {
    return this.isClosed;
  }

  releaseCapture() {
    nativeCaptures.delete(this);
  }

  async listen<K extends keyof AudioEvents>(name: K, callback: (event: AudioEvents[K]) => void) {
    const handle = await plugin().addListener(name, (event) => {
      if (this.closed) return;
      const deliver = (id: string) => {
        if (!this.closed && event.id === id) callback(event);
      };
      if (this.buffered) this.buffered.push(deliver);
      else if (this.id) deliver(this.id);
    });
    if (this.closed) discard(handle.remove());
    else this.handles.push(handle);
  }

  openAfterStart(id: string) {
    // The consumer attaches its recorder listeners or changes its phase after await.
    setTimeout(() => this.open(id), 0);
  }

  open(id: string) {
    if (this.closed) return;
    this.id = id;
    const pending = this.buffered;
    this.buffered = undefined;
    pending?.forEach((deliver) => deliver(id));
  }

  close() {
    this.releaseCapture();
    this.isClosed = true;
    this.buffered = undefined;
    for (const handle of this.handles.splice(0)) discard(handle.remove());
  }
}

export const startNativeIOSDictationCapture = async ({
  onFrame,
  onInterrupted,
  signal,
}: {
  onFrame: (frame: Float32Array) => void;
  onInterrupted: () => void;
  signal?: AbortSignal;
}) => {
  const events = new CaptureEvents();
  let capture: CaptureId | undefined;
  let level = 0;
  const close = () => {
    events.close();
    signal?.removeEventListener('abort', dispose);
  };
  const dispose = () => {
    close();
    if (capture) discard(plugin().cancelDictationCapture(capture));
    capture = undefined;
  };
  const deliver = (data: string) => {
    const frame = decodeFrame(data);
    if (frame) onFrame(frame);
  };
  const start = async () => {
    if (signal?.aborted) throw abortError();
    await Promise.all([
      events.listen('pcmFrame', ({ pcm16, rms }) => {
        level = analyserRmsToMatrixPoint(rms);
        deliver(pcm16);
      }),
      events.listen('captureInterrupted', () => {
        capture = undefined;
        close();
        onInterrupted();
      }),
    ]);
    if (signal?.aborted) throw abortError();
    const handle = await plugin().startDictationCapture(captureOptions());
    capture = handle;
    if (signal?.aborted || events.closed) {
      dispose();
      throw abortError();
    }
    return handle.id;
  };
  try {
    const id = await abortable(start(), signal, dispose);
    if (signal?.aborted) throw abortError();
    signal?.addEventListener('abort', dispose, { once: true });
    events.openAfterStart(id);
  } catch (error) {
    dispose();
    throw microphoneError(error);
  }
  let stopping: Promise<void> | undefined;
  const stop = async () => {
    if (!capture) return;
    const active = capture;
    events.releaseCapture();
    try {
      const result = await plugin().stopDictationCapture(active);
      events.open(active.id);
      if (!events.closed && result?.tailPcm16) deliver(result.tailPcm16);
    } catch (error) {
      dispose();
      throw microphoneError(error);
    } finally {
      capture = undefined;
      close();
    }
  };
  return { readLevel: () => level, stopAndFlush: () => (stopping ??= stop()), dispose };
};

export class NativeIOSVoiceRecorder extends EventTarget {
  readonly mimeType = 'audio/mp4';
  private status: RecordingState = 'recording';
  private currentLevel = 0;
  private finished = false;

  private constructor(
    private readonly capture: CaptureId,
    private readonly events: CaptureEvents
  ) {
    super();
  }

  static async start(): Promise<NativeIOSVoiceRecorder> {
    const events = new CaptureEvents();
    let recorder: NativeIOSVoiceRecorder;
    try {
      await Promise.all([
        events.listen('voiceChunk', ({ data }) =>
          recorder.dispatchEvent(
            Object.assign(new Event('dataavailable'), {
              data: new Blob([decode(data)], { type: recorder.mimeType }),
            })
          )
        ),
        events.listen('voiceLevel', ({ rms }) => {
          if (recorder.state === 'recording') recorder.currentLevel = analyserRmsToMatrixPoint(rms);
        }),
        events.listen('voiceInterrupted', () => recorder.finish('error')),
      ]);
      const capture = await plugin().startVoiceRecording(captureOptions());
      recorder = new NativeIOSVoiceRecorder(capture, events);
      events.openAfterStart(capture.id);
      return recorder;
    } catch (error) {
      events.close();
      throw microphoneError(error);
    }
  }

  get state(): RecordingState {
    return this.status;
  }
  level(): number {
    return this.status === 'recording' ? this.currentLevel : 0;
  }

  pause() {
    if (this.status !== 'recording') return;
    this.status = 'paused';
    this.currentLevel = 0;
    this.control(plugin().pauseVoiceRecording(this.capture));
  }

  resume() {
    if (this.status !== 'paused') return;
    this.status = 'recording';
    this.control(plugin().resumeVoiceRecording(this.capture), false);
  }

  stop() {
    if (this.status === 'inactive') return;
    this.status = 'inactive';
    this.events.releaseCapture();
    this.control(
      plugin()
        .stopVoiceRecording(this.capture)
        .then(() => this.finish('stop'))
    );
  }

  cancel() {
    if (this.finished) return;
    discard(plugin().cancelVoiceRecording(this.capture));
    this.finish();
  }

  private control(request: Promise<void>, cancelOnError = true) {
    void request.catch((error: unknown) => {
      // A control racing native finalization can reject before its final chunk and interruption.
      if (this.finished || nativeError(error).code === 'CANCELLED') return;
      if (cancelOnError) discard(plugin().cancelVoiceRecording(this.capture));
      this.finish('error');
    });
  }

  private finish(event?: 'stop' | 'error') {
    if (this.finished) return;
    this.finished = true;
    this.status = 'inactive';
    if (event) this.events.open(this.capture.id);
    this.events.close();
    if (event) this.dispatchEvent(new Event(event));
  }
}

export const startNativeIOSVoiceRecorder = (): Promise<NativeIOSVoiceRecorder> =>
  NativeIOSVoiceRecorder.start();

export const getNativeIOSSpeechAvailability = async (): Promise<NativeIOSSpeechAvailability> =>
  isNativeIOSAudioAvailable() ? plugin().getSpeechAvailability() : { available: false };

const speechOptions = (locale?: string): SpeechOptions => (locale ? { locale } : {});

export const prepareNativeIOSSpeech = async (locale?: string): Promise<void> => {
  try {
    await plugin().prepareSpeechTranscriber(speechOptions(locale));
  } catch (error) {
    throw nativeError(error);
  }
};

const wavToBase64 = async (wav: Blob): Promise<string> => {
  const bytes = new Uint8Array(await wav.arrayBuffer());
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 16_384) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 16_384));
  }
  return btoa(binary);
};

export const transcribeNativeIOSAudio = async (
  wav: Blob,
  { locale, signal }: SpeechOptions & { signal?: AbortSignal } = {}
): Promise<Transcript> => {
  if (signal?.aborted) throw abortError();
  const wavBase64 = await abortable(wavToBase64(wav), signal, () => undefined);
  if (signal?.aborted) throw abortError();
  const requestId = crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join('-');
  try {
    return await abortable(
      plugin().transcribeAudio({ ...speechOptions(locale), requestId, wavBase64 }),
      signal,
      () => discard(plugin().cancelTranscription({ requestId }))
    );
  } catch (error) {
    if (signal?.aborted) throw abortError();
    throw nativeError(error);
  }
};
