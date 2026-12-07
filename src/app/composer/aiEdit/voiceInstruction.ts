import type { createStore } from 'jotai';
import { untilAborted } from '../../computer/clientSessions';
import { instructionMicAtom, liveCaptureAtom } from '../capture/liveCapture';
import {
  createDefaultDictationCaptureFactory,
  type DictationCaptureHandle,
} from '../dictation/dictationAudioCapture';
import { DICTATION_SAMPLE_RATE, encodePcm16Wav } from '../dictation/dictationSegmenter';
import type { DictationTranscriber } from '../dictation/dictationSession';
import { combineAbortSignals } from './combineAbortSignals';

// A single short clip fits within one dictation transcription request.
const MAX_SAMPLES = DICTATION_SAMPLE_RATE * 25;

export const voiceInstruction = (
  store: ReturnType<typeof createStore>,
  client: DictationTranscriber,
  roomId: string,
  cancelled: AbortSignal,
  onTranscribing: () => void
) => {
  if (cancelled.aborted || store.get(liveCaptureAtom) || store.get(instructionMicAtom))
    return undefined;
  const mic = new AbortController();
  const trackEnded = new Error('The microphone track ended.');
  const { signal, cleanup } = combineAbortSignals(cancelled, mic.signal);
  let apply = () => {};
  const applied = new Promise<void>((resolve) => {
    apply = resolve;
  });
  let capture: DictationCaptureHandle | undefined;
  const release = () => {
    if (store.get(instructionMicAtom) === mic) store.set(instructionMicAtom, undefined);
    const owned = capture;
    capture = undefined;
    owned?.dispose();
  };
  store.set(instructionMicAtom, mic);
  signal.addEventListener('abort', release, { once: true });
  const instruction = (async () => {
    const frames: Float32Array[] = [];
    let samples = 0;
    try {
      const opening = createDefaultDictationCaptureFactory({})({
        signal,
        onTrackEnded: () => mic.abort(trackEnded),
        onFrame: (frame) => {
          const count = Math.min(frame.length, MAX_SAMPLES - samples);
          if (signal.aborted || count === 0) return;
          frames.push(count === frame.length ? frame : frame.subarray(0, count));
          samples += count;
          if (samples === MAX_SAMPLES) apply();
        },
      }).then((handle) => {
        // The permission dialog itself may outlive the composer and cannot be aborted.
        if (signal.aborted) handle.dispose();
        else capture = handle;
      });
      await untilAborted(opening, signal);
      await untilAborted(applied, signal);
      signal.throwIfAborted();
      onTranscribing();
      await untilAborted(capture?.stopAndFlush() ?? Promise.resolve(), signal);
      signal.throwIfAborted();
    } catch (error) {
      // Parking or replacing a capture is not a disconnected microphone.
      if (signal.aborted && signal.reason !== trackEnded) return undefined;
      throw error;
    } finally {
      signal.removeEventListener('abort', release);
      cleanup();
      release();
    }
    if (!samples) return '';
    const result = await client.transcribe(encodePcm16Wav(frames), { roomId }, cancelled);
    return result.text.trim();
  })();
  return { apply, instruction };
};
