import type { Tensor } from 'onnxruntime-web/wasm';
import {
  SILERO_VAD_MODEL_FILE,
  configureSpeechOrt,
  loadSpeechRuntime,
} from '../../lib/speechModelAssets';
import { DICTATION_SAMPLE_RATE, type VadScorer } from './dictationSegmenter';

export type SileroVadSession = VadScorer & {
  reset: () => Promise<void>;
  release: () => Promise<void>;
};

const createRuntime = async (directory: string) => {
  const [ort, runtime, modelBytes] = await Promise.all([
    import('onnxruntime-web/wasm'),
    loadSpeechRuntime(directory),
    fetch(`${directory}${SILERO_VAD_MODEL_FILE}`).then((response) => {
      if (!response.ok) throw new Error(`The VAD model answered ${response.status}.`);
      return response.arrayBuffer();
    }),
  ]);
  configureSpeechOrt(ort, runtime);
  const session = await ort.InferenceSession.create(modelBytes, {
    executionProviders: ['wasm'],
  });
  const sr = new ort.Tensor('int64', BigInt64Array.from([BigInt(DICTATION_SAMPLE_RATE)]), [1]);
  const makeHidden = () => new ort.Tensor('float32', new Float32Array(128), [2, 1, 64]);

  // Serialize inference on the shared ONNX session, including changes to its callers' hidden state.
  let runQueue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(run: () => T | Promise<T>): Promise<T> => {
    const task = runQueue.then(run);
    runQueue = task.catch(() => undefined);
    return task;
  };

  return {
    create: (): SileroVadSession => {
      let h: Tensor = makeHidden();
      let c: Tensor = makeHidden();
      let released = false;
      const disposeHidden = () => {
        h.dispose();
        c.dispose();
      };
      return {
        score: (frame) =>
          enqueue(async () => {
            if (released) throw new Error('VAD session released.');
            const input = new ort.Tensor('float32', frame, [1, frame.length]);
            try {
              const { hn, cn, output } = await session.run({ input, h, c, sr });
              if (!hn || !cn || !output) {
                hn?.dispose();
                cn?.dispose();
                output?.dispose();
                throw new Error('Silero VAD returned incomplete outputs.');
              }
              disposeHidden();
              h = hn;
              c = cn;
              try {
                return Number(output.data[0] ?? 0);
              } finally {
                output.dispose();
              }
            } finally {
              input.dispose();
            }
          }),
        reset: () =>
          enqueue(() => {
            if (released) return;
            disposeHidden();
            h = makeHidden();
            c = makeHidden();
          }),
        release: () =>
          enqueue(() => {
            if (released) return;
            released = true;
            disposeHidden();
          }),
      };
    },
  };
};

// One runtime per worker (or on the page in browsers without Worker support).
let cachedRuntime: ReturnType<typeof createRuntime> | undefined;
export const loadSileroVadRuntime = (directory: string) =>
  (cachedRuntime ??= createRuntime(directory).catch((error: unknown) => {
    cachedRuntime = undefined;
    throw error;
  }));
