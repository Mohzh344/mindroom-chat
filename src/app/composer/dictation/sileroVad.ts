import { getSpeechModelDirectory } from '../../lib/speechModelAssets';
import type { VadScorer } from './dictationSegmenter';
import { loadSileroVadRuntime, type SileroVadSession } from './sileroVadRuntime';
import type { SileroVadCommand, SileroVadRequest, SileroVadResponse } from './sileroVadWorker';

export type SileroVadInstance = VadScorer & {
  reset: () => void;
  release: () => Promise<void>;
};

type VadResult = Extract<SileroVadResponse, { ok: true }>;
type WorkerClient = {
  ready: Promise<VadResult>;
  send: (command: SileroVadCommand) => Promise<VadResult>;
};

class WorkerStartupError extends Error {}

let sharedWorker: WorkerClient | undefined;

const getAbsoluteDirectory = (directory: string) => {
  try {
    return new URL(directory, globalThis.location?.href).href;
  } catch {
    return directory;
  }
};

const getWorker = (directory: string): WorkerClient | undefined => {
  if (sharedWorker || typeof Worker !== 'function') return sharedWorker;
  let worker: Worker;
  try {
    worker = new Worker(new URL('./sileroVadWorker.ts', import.meta.url), { type: 'module' });
  } catch {
    return undefined;
  }

  let failure: Error | undefined;
  let nextId = 0;
  const pending = new Map<
    number,
    { resolve: (result: VadResult) => void; reject: (e: Error) => void }
  >();
  const send = (command: SileroVadCommand) =>
    new Promise<VadResult>((resolve, reject) => {
      if (failure) {
        reject(failure);
        return;
      }
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      const request: SileroVadRequest = { id, ...command };
      try {
        // Structured clone, not transfer: the segmenter still needs frame.buffer for the WAV.
        worker.postMessage(request);
      } catch (error) {
        pending.delete(id);
        reject(error);
      }
    });
  const fail = (error: Error) => {
    if (failure) return;
    failure = error;
    if (sharedWorker?.send === send) sharedWorker = undefined;
    worker.terminate();
    pending.forEach(({ reject }) => reject(error));
    pending.clear();
  };

  let responded = false;
  worker.onmessage = ({ data }: MessageEvent<SileroVadResponse>) => {
    responded = true;
    const request = pending.get(data.id);
    if (!request) return;
    pending.delete(data.id);
    if (data.ok) request.resolve(data);
    else request.reject(new Error(data.error));
  };
  const failWorker = (message: string) =>
    fail(responded ? new Error(message) : new WorkerStartupError(message));
  worker.onerror = ({ message }) => failWorker(message || 'Silero VAD worker failed.');
  worker.onmessageerror = () => failWorker('Could not read a Silero VAD worker message.');

  const ready = send({ type: 'init', directory: getAbsoluteDirectory(directory) }).catch(
    (error: unknown) => {
      // ONNX may keep a failed initialization for the lifetime of the worker.
      fail(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  );
  sharedWorker = { ready, send };
  return sharedWorker;
};

const abortError = () => new DOMException('Aborted', 'AbortError');

const loadInstance = async (signal?: AbortSignal): Promise<SileroVadInstance> => {
  const directory = getSpeechModelDirectory();
  let worker = getWorker(directory);
  try {
    if (worker) await worker.ready;
  } catch (error) {
    if (!(error instanceof WorkerStartupError)) throw error;
    worker = undefined;
  }
  if (signal?.aborted) throw abortError();
  let session: SileroVadSession;
  if (worker) {
    const { send } = worker;
    const created = await send({ type: 'create' });
    if (created.type !== 'create') throw new Error('Missing Silero VAD session ID.');
    const { sessionId } = created;
    session = {
      score: async (frame) => {
        const result = await send({ type: 'score', sessionId, frame });
        if (result.type !== 'score') throw new Error('Missing Silero VAD score.');
        return result.prob;
      },
      reset: async () => {
        await send({ type: 'reset', sessionId });
      },
      release: async () => {
        await send({ type: 'release', sessionId });
      },
    };
  } else {
    const runtime = await loadSileroVadRuntime(directory);
    if (signal?.aborted) throw abortError();
    session = runtime.create();
  }
  let released = false;
  return {
    score: session.score,
    reset: () => {
      if (!released) void session.reset().catch(() => undefined);
    },
    release: async () => {
      if (released) return;
      released = true;
      await session.release();
    },
  };
};

/** Gets a fresh Silero hidden state pair, reusing the shared ONNX session. */
export const loadSileroVad = (signal?: AbortSignal): Promise<SileroVadInstance> => {
  if (signal?.aborted) return Promise.reject(abortError());
  const load = loadInstance(signal);
  if (!signal) return load;

  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError());
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    void load.then(
      (instance) => {
        signal.removeEventListener('abort', onAbort);
        // If create was already in flight at abort, dispose the hidden state on arrival.
        if (signal.aborted) void instance.release().catch(() => undefined);
        else resolve(instance);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
};
