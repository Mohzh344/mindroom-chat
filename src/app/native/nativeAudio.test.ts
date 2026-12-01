import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getNativeIOSSpeechAvailability,
  hasActiveNativeIOSCapture,
  isNativeIOSAudioAvailable,
  prepareNativeIOSSpeech,
  shouldUseNativeIOSMicrophone,
  startNativeIOSDictationCapture,
  startNativeIOSVoiceRecorder,
  transcribeNativeIOSAudio,
} from './nativeAudio';

const { native, listeners, pluginAvailable, nativeIOS, settings } = vi.hoisted(() => {
  type Listener = (payload: Record<string, unknown>) => void;
  const listeners = new Map<string, Set<Listener>>();
  const addListener = vi.fn(async (name: string, callback: Listener) => {
    const registered = listeners.get(name) ?? new Set<Listener>();
    listeners.set(name, registered);
    registered.add(callback);
    return {
      remove: async () => {
        registered.delete(callback);
      },
    };
  });
  return {
    listeners,
    pluginAvailable: vi.fn(() => true),
    nativeIOS: vi.fn(() => true),
    settings: vi.fn(() => ({ iosMicrophonePriority: 'builtIn' })),
    native: {
      addListener,
      startDictationCapture: vi.fn<() => Promise<{ id: string }>>(),
      stopDictationCapture: vi.fn().mockResolvedValue({}),
      cancelDictationCapture: vi.fn().mockResolvedValue(undefined),
      startVoiceRecording: vi.fn<() => Promise<{ id: string }>>(),
      stopVoiceRecording: vi.fn().mockResolvedValue(undefined),
      cancelVoiceRecording: vi.fn().mockResolvedValue(undefined),
      pauseVoiceRecording: vi.fn().mockResolvedValue(undefined),
      resumeVoiceRecording: vi.fn().mockResolvedValue(undefined),
      getSpeechAvailability: vi.fn(),
      prepareSpeechTranscriber: vi.fn().mockResolvedValue(undefined),
      transcribeAudio:
        vi.fn<(options: { requestId: string }) => Promise<{ text: string; seconds: number }>>(),
      cancelTranscription: vi.fn().mockResolvedValue(undefined),
    },
  };
});

vi.mock('@capacitor/core', () => ({
  Capacitor: { isPluginAvailable: pluginAvailable },
  registerPlugin: () => native,
}));
vi.mock('./nativeSso', () => ({ isNativeIOS: nativeIOS }));
vi.mock('../preferences/settings', () => ({ getSettings: settings }));

const emit = (name: string, id: string, data = {}) => {
  for (const listener of listeners.get(name) ?? []) listener({ id, ...data });
};
const pcm = (...samples: number[]) => {
  const bytes = Buffer.alloc(1_536 * 2);
  samples.forEach((sample, index) => bytes.writeInt16LE(sample, index * 2));
  return bytes.toString('base64');
};
const frame = (id: string, pcm16: string, seq = 0) =>
  emit('pcmFrame', id, { seq, pcm16, rms: 0.25 });
const callbacks = () => ({
  onFrame: vi.fn<(frame: Float32Array) => void>(),
  onInterrupted: vi.fn(),
});
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const listenerCount = () => [...listeners.values()].reduce((count, group) => count + group.size, 0);

beforeEach(() => {
  listeners.clear();
  vi.clearAllMocks();
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

it('uses native capture only for iOS with the plugin and the built-in priority selected', () => {
  expect(shouldUseNativeIOSMicrophone()).toBe(true);
  settings.mockReturnValueOnce({ iosMicrophonePriority: 'system' });
  expect(shouldUseNativeIOSMicrophone()).toBe(false);
  nativeIOS.mockReturnValueOnce(false);
  expect(isNativeIOSAudioAvailable()).toBe(false);
  pluginAvailable.mockReturnValueOnce(false);
  expect(isNativeIOSAudioAvailable()).toBe(false);
});

describe('dictation capture', () => {
  it('defers startup frames, decodes s16le and flushes the padded tail exactly once', async () => {
    const handlers = callbacks();
    native.startDictationCapture.mockImplementationOnce(async () => {
      frame('old', pcm(200));
      frame('current', pcm(-32_768, 16_384, 32_767));
      return { id: 'current' };
    });
    native.stopDictationCapture.mockResolvedValueOnce({ tailPcm16: pcm(-16_384) });
    const capture = await startNativeIOSDictationCapture(handlers);
    expect(hasActiveNativeIOSCapture()).toBe(true);
    expect(native.startDictationCapture).toHaveBeenCalledWith({ priority: 'builtIn' });
    expect(handlers.onFrame).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    const first = handlers.onFrame.mock.calls[0]![0];
    expect(first).toHaveLength(1_536);
    expect([...first.slice(0, 4)]).toEqual([-1, 0.5, 32_767 / 32_768, 0]);
    expect(capture.readLevel()).toBe(512);
    frame('old', pcm(200));
    await Promise.all([capture.stopAndFlush(), capture.stopAndFlush()]);
    expect(handlers.onFrame).toHaveBeenCalledTimes(2);
    expect(handlers.onFrame.mock.calls[1]![0]).toEqual(
      Float32Array.from({ length: 1_536 }, (_, i) => (i === 0 ? -0.5 : 0))
    );
    expect(native.stopDictationCapture).toHaveBeenCalledExactlyOnceWith({ id: 'current' });
    expect(hasActiveNativeIOSCapture()).toBe(false);
    expect(listenerCount()).toBe(0);
  });

  it('finishes cleanly when the native stop returns no tail payload', async () => {
    native.startDictationCapture.mockResolvedValueOnce({ id: 'd' });
    native.stopDictationCapture.mockResolvedValueOnce(undefined);
    const handlers = callbacks();
    const capture = await startNativeIOSDictationCapture(handlers);
    await expect(capture.stopAndFlush()).resolves.toBeUndefined();
    expect(handlers.onFrame).not.toHaveBeenCalled();
    expect(listenerCount()).toBe(0);
  });

  it('ignores stale interruptions and delivers accepted audio before the active interruption', async () => {
    const handlers = callbacks();
    native.startDictationCapture.mockResolvedValueOnce({ id: 'd' });
    const handle = await startNativeIOSDictationCapture(handlers);
    await vi.runAllTimersAsync();
    emit('captureInterrupted', 'old');
    expect(handlers.onInterrupted).not.toHaveBeenCalled();
    expect(hasActiveNativeIOSCapture()).toBe(true);
    frame('d', pcm(5));
    emit('captureInterrupted', 'd');
    expect(hasActiveNativeIOSCapture()).toBe(false);
    expect(handlers.onFrame).toHaveBeenCalledBefore(handlers.onInterrupted);
    await handle.stopAndFlush();
    expect(native.stopDictationCapture).not.toHaveBeenCalled();
    expect(listenerCount()).toBe(0);
  });

  it.each([
    ['PERMISSION_DENIED', 'NotAllowedError'],
    ['NO_MICROPHONE', 'NotFoundError'],
    ['MICROPHONE_BUSY', 'NotReadableError'],
  ])('maps %s and detaches listeners', async (code, name) => {
    native.startDictationCapture.mockRejectedValueOnce({ code, message: 'Microphone unavailable' });
    await expect(startNativeIOSDictationCapture(callbacks())).rejects.toMatchObject({
      name,
      message: 'Microphone unavailable',
    });
    expect(listenerCount()).toBe(0);
  });

  it('rejects on abort during native startup and cancels a capture that resolves afterward', async () => {
    const controller = new AbortController();
    const started = deferred<void>();
    const result = deferred<{ id: string }>();
    native.startDictationCapture.mockImplementationOnce(() => {
      started.resolve();
      return result.promise;
    });
    const capture = startNativeIOSDictationCapture({ ...callbacks(), signal: controller.signal });
    await started.promise;
    controller.abort();
    await expect(capture).rejects.toMatchObject({ name: 'AbortError' });
    expect(hasActiveNativeIOSCapture()).toBe(false);
    expect(listenerCount()).toBe(0);
    result.resolve({ id: 'late' });
    await result.promise;
    expect(native.cancelDictationCapture).toHaveBeenCalledExactlyOnceWith({ id: 'late' });
  });
});

describe('voice recorder', () => {
  it('streams the header with the first media chunk, then later chunks in order and keeps a synchronous level', async () => {
    native.startVoiceRecording.mockImplementationOnce(async () => {
      emit('voiceChunk', 'voice', { data: btoa('init+first') });
      return { id: 'voice' };
    });
    const recorder = await startNativeIOSVoiceRecorder();
    const chunks: Blob[] = [];
    const onStop = vi.fn();
    recorder.addEventListener('dataavailable', (event) => {
      chunks.push((event as BlobEvent).data);
    });
    recorder.addEventListener('stop', onStop);
    await vi.runAllTimersAsync();
    emit('voiceChunk', 'old', { data: btoa('stale') });
    emit('voiceChunk', 'voice', { data: btoa('media') });
    emit('voiceLevel', 'voice', { rms: 0.25 });
    emit('voiceLevel', 'old', { rms: 1 });
    expect(recorder.level()).toBe(512);
    recorder.pause();
    expect(recorder.state).toBe('paused');
    settings.mockReturnValueOnce({ iosMicrophonePriority: 'system' });
    expect(shouldUseNativeIOSMicrophone()).toBe(false);
    expect(hasActiveNativeIOSCapture()).toBe(true);
    expect(recorder.level()).toBe(0);
    emit('voiceLevel', 'voice', { rms: 1 });
    recorder.resume();
    expect(recorder.state).toBe('recording');
    expect(recorder.level()).toBe(0);
    emit('voiceLevel', 'voice', { rms: 0.0625 });
    expect(recorder.level()).toBe(256);
    expect(native.pauseVoiceRecording).toHaveBeenCalledExactlyOnceWith({ id: 'voice' });
    expect(native.resumeVoiceRecording).toHaveBeenCalledExactlyOnceWith({ id: 'voice' });
    const stopping = deferred<void>();
    native.stopVoiceRecording.mockReturnValueOnce(stopping.promise);
    recorder.stop();
    expect(hasActiveNativeIOSCapture()).toBe(false);
    expect(recorder.state).toBe('inactive');
    expect(onStop).not.toHaveBeenCalled();
    emit('voiceChunk', 'voice', { data: btoa('final') });
    stopping.resolve();
    await vi.runAllTimersAsync();
    expect(onStop).toHaveBeenCalledOnce();
    expect(chunks.map((chunk) => chunk.type)).toEqual(Array<string>(3).fill('audio/mp4'));
    expect(await new Blob(chunks).text()).toBe('init+firstmediafinal');
    expect(listenerCount()).toBe(0);
  });

  it('reports a matching interruption even during startup and never calls native stop again', async () => {
    native.startVoiceRecording.mockImplementationOnce(async () => {
      emit('voiceInterrupted', 'old');
      emit('voiceInterrupted', 'voice');
      return { id: 'voice' };
    });
    const recorder = await startNativeIOSVoiceRecorder();
    const stopped = vi.fn();
    const failed = vi.fn();
    recorder.addEventListener('stop', stopped);
    recorder.addEventListener('error', failed);
    await vi.runAllTimersAsync();
    expect(stopped).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledOnce();
    expect(recorder.state).toBe('inactive');
    recorder.stop();
    expect(native.stopVoiceRecording).not.toHaveBeenCalled();
    expect(listenerCount()).toBe(0);
  });
  it('receives buffered pre-pause audio when resume starts a native interruption', async () => {
    native.startVoiceRecording.mockResolvedValueOnce({ id: 'voice' });
    const recorder = await startNativeIOSVoiceRecorder();
    const onData = vi.fn<(event: Event) => void>();
    const onError = vi.fn();
    recorder.addEventListener('dataavailable', onData);
    recorder.addEventListener('error', onError);
    await vi.runAllTimersAsync();
    recorder.pause();
    recorder.resume();
    await vi.runAllTimersAsync();
    // A stop during finalization can reject before the interruption reaches JavaScript.
    native.stopVoiceRecording.mockRejectedValueOnce({ code: 'CANCELLED' });
    recorder.stop();
    await vi.runAllTimersAsync();
    expect(onError).not.toHaveBeenCalled();
    emit('voiceChunk', 'voice', { data: btoa('init+buffered') });
    emit('voiceInterrupted', 'voice');
    expect(onData).toHaveBeenCalledBefore(onError);
    expect(onError).toHaveBeenCalledOnce();
    expect(await (onData.mock.calls[0]![0] as BlobEvent).data.text()).toBe('init+buffered');
    expect(native.cancelVoiceRecording).not.toHaveBeenCalled();
    expect(hasActiveNativeIOSCapture()).toBe(false);
    expect(listenerCount()).toBe(0);
  });

  it.each(['stop', 'resume'] as const)(
    'reports a rejected %s as an error without cancelling on resume',
    async (action) => {
      native.startVoiceRecording.mockResolvedValueOnce({ id: 'voice' });
      const recorder = await startNativeIOSVoiceRecorder();
      const stopped = vi.fn();
      const failed = vi.fn();
      recorder.addEventListener('stop', stopped);
      recorder.addEventListener('error', failed);
      if (action === 'resume') {
        recorder.pause();
        native.resumeVoiceRecording.mockRejectedValueOnce(new Error('resume failed'));
      } else native.stopVoiceRecording.mockRejectedValueOnce(new Error('writer failed'));
      recorder[action]();
      await vi.runAllTimersAsync();
      expect(native.cancelVoiceRecording).toHaveBeenCalledTimes(action === 'stop' ? 1 : 0);
      expect(stopped).not.toHaveBeenCalled();
      expect(failed).toHaveBeenCalledOnce();
      expect(recorder.state).toBe('inactive');
      expect(listenerCount()).toBe(0);
    }
  );

  it.each([false, true])(
    'cancels without delivering late chunks or events (already stopping: %s)',
    async (stopping) => {
      native.startVoiceRecording.mockResolvedValueOnce({ id: 'voice' });
      const recorder = await startNativeIOSVoiceRecorder();
      const event = vi.fn();
      for (const name of ['stop', 'error', 'dataavailable']) recorder.addEventListener(name, event);
      const done = deferred<void>();
      if (stopping) {
        native.stopVoiceRecording.mockReturnValueOnce(done.promise);
        recorder.stop();
      }
      recorder.cancel();
      recorder.cancel();
      expect(hasActiveNativeIOSCapture()).toBe(false);
      done.resolve();
      emit('voiceChunk', 'voice', { data: btoa('late') });
      await vi.runAllTimersAsync();
      expect(native.cancelVoiceRecording).toHaveBeenCalledExactlyOnceWith({ id: 'voice' });
      expect(native.stopVoiceRecording).toHaveBeenCalledTimes(stopping ? 1 : 0);
      expect(event).not.toHaveBeenCalled();
      expect(recorder.state).toBe('inactive');
      expect(listenerCount()).toBe(0);
    }
  );
});

describe('on-device speech', () => {
  it('probes without preparing assets and returns unavailable on unsupported shells', async () => {
    const availability = { available: true, locale: 'nl-NL', assetStatus: 'supported' };
    native.getSpeechAvailability.mockResolvedValueOnce(availability);
    await expect(getNativeIOSSpeechAvailability()).resolves.toEqual(availability);
    expect(native.prepareSpeechTranscriber).not.toHaveBeenCalled();
    nativeIOS.mockReturnValueOnce(false);
    await expect(getNativeIOSSpeechAvailability()).resolves.toEqual({ available: false });
    expect(native.getSpeechAvailability).toHaveBeenCalledOnce();
  });

  it('passes the WAV, locale and unique ID to native and cancels precisely that request', async () => {
    const controller = new AbortController();
    const started = deferred<string>();
    const pending = deferred<{ text: string; seconds: number }>();
    native.transcribeAudio.mockImplementationOnce(({ requestId }) => {
      started.resolve(requestId);
      return pending.promise;
    });
    const wav = new Blob([Uint8Array.of(82, 0, 255)]);
    const transcript = transcribeNativeIOSAudio(wav, {
      locale: 'nl-NL',
      signal: controller.signal,
    });
    const requestId = await started.promise;
    expect(native.transcribeAudio).toHaveBeenCalledWith({
      requestId,
      locale: 'nl-NL',
      wavBase64: 'UgD/',
    });
    controller.abort();
    await expect(transcript).rejects.toMatchObject({ name: 'AbortError' });
    expect(native.cancelTranscription).toHaveBeenCalledExactlyOnceWith({ requestId });
    pending.resolve({ text: 'late', seconds: 1 });
    native.transcribeAudio.mockResolvedValueOnce({ text: 'Hallo', seconds: 1 });
    await expect(transcribeNativeIOSAudio(wav)).resolves.toEqual({ text: 'Hallo', seconds: 1 });
    expect(native.transcribeAudio.mock.lastCall?.[0].requestId).not.toBe(requestId);
  });

  it('preserves asset download retryability without disguising errors as empty text', async () => {
    native.prepareSpeechTranscriber.mockRejectedValueOnce({
      code: 'ASSET_DOWNLOAD_FAILED',
      message: 'Offline',
    });
    await expect(prepareNativeIOSSpeech('nl-NL')).rejects.toMatchObject({
      code: 'ASSET_DOWNLOAD_FAILED',
      message: 'Offline',
      retryable: true,
    });
    expect(native.prepareSpeechTranscriber).toHaveBeenCalledWith({ locale: 'nl-NL' });
    native.transcribeAudio.mockRejectedValueOnce({ code: 'INVALID_AUDIO' });
    await expect(transcribeNativeIOSAudio(new Blob())).rejects.toMatchObject({
      code: 'INVALID_AUDIO',
      retryable: false,
    });
  });
});
