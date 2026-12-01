import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadSpeechRuntime } from '../../lib/speechModelAssets';
import type { SileroVadRequest, SileroVadResponse } from './sileroVadWorker';

const ort = vi.hoisted(() => {
  class Tensor {
    dispose = vi.fn();

    constructor(
      _type: string,
      readonly data: Float32Array | BigInt64Array
    ) {}
  }
  const run = vi.fn<(inputs: Record<string, Tensor>) => Promise<Record<string, Tensor>>>();
  return {
    Tensor,
    InferenceSession: { create: vi.fn(async () => ({ run })) },
    env: { wasm: {} },
    run,
  };
});
vi.mock('onnxruntime-web/wasm', () => ort);
vi.mock('../../lib/speechModelAssets', async (original) => ({
  ...(await original<typeof import('../../lib/speechModelAssets')>()),
  loadSpeechRuntime: vi.fn(async () => ({ moduleUrl: '/runtime.js', wasm: new ArrayBuffer(0) })),
}));

class MockWorker {
  static instances: MockWorker[] = [];

  onmessage?: (event: MessageEvent<SileroVadResponse>) => void;
  onerror?: (event: Pick<ErrorEvent, 'message'>) => void;
  onmessageerror?: () => void;
  requests: SileroVadRequest[] = [];
  terminate = vi.fn();

  constructor() {
    MockWorker.instances.push(this);
  }

  postMessage(request: SileroVadRequest, transfer?: Transferable[]) {
    this.requests.push(structuredClone(request, { transfer }));
  }

  reply(data: SileroVadResponse) {
    this.onmessage?.(new MessageEvent('message', { data }));
  }

  async initAndWaitForCreate() {
    this.reply({ id: this.requests[0]!.id, ok: true, type: 'init' });
    await vi.waitFor(() => expect(this.requests[1]?.type).toBe('create'));
    return this.requests[1]!.id;
  }
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  MockWorker.instances.length = 0;
});
afterEach(() => vi.unstubAllGlobals());

describe('loadSileroVad', () => {
  it('shares one worker and init, clones frames, and posts score/reset/release in order', async () => {
    vi.stubGlobal('Worker', MockWorker);
    vi.stubGlobal('location', new URL('https://chat.example.org/chat/room/abc'));
    vi.stubGlobal('__APP_BASE_PATH__', '/chat');
    const { loadSileroVad } = await import('./sileroVad');
    const firstLoad = loadSileroVad();
    const secondLoad = loadSileroVad();
    expect(MockWorker.instances).toHaveLength(1);
    const worker = MockWorker.instances[0]!;
    expect(worker.requests).toEqual([
      { id: 1, type: 'init', directory: 'https://chat.example.org/chat/assets/speech-model/' },
    ]);
    await worker.initAndWaitForCreate();
    expect(worker.requests.map(({ type }) => type)).toEqual(['init', 'create', 'create']);
    worker.reply({ id: worker.requests[1]!.id, ok: true, type: 'create', sessionId: 10 });
    worker.reply({ id: worker.requests[2]!.id, ok: true, type: 'create', sessionId: 11 });
    const [first, second] = await Promise.all([firstLoad, secondLoad]);

    const frame = new Float32Array(1536).fill(0.5);
    const score = first.score(frame);
    first.reset();
    const released = first.release();
    const otherRelease = second.release();
    const [scoreReq, resetReq, releaseReq, otherReq] = worker.requests.slice(3);
    expect(scoreReq).toMatchObject({ type: 'score', sessionId: 10, frame });
    expect(frame.byteLength).toBe(6144);
    expect(frame[0]).toBe(0.5);
    expect(resetReq).toMatchObject({ type: 'reset', sessionId: 10 });
    expect(releaseReq).toMatchObject({ type: 'release', sessionId: 10 });
    expect(otherReq).toMatchObject({ type: 'release', sessionId: 11 });
    worker.reply({ id: scoreReq!.id, ok: true, type: 'score', prob: 0.75 });
    worker.reply({ id: resetReq!.id, ok: true, type: 'reset' });
    worker.reply({ id: releaseReq!.id, ok: true, type: 'release' });
    worker.reply({ id: otherReq!.id, ok: true, type: 'release' });
    await expect(score).resolves.toBe(0.75);
    await Promise.all([released, otherRelease]);
    expect(worker.terminate).not.toHaveBeenCalled();
  });

  it('aborts during init without creating a session, and releases a late create after abort', async () => {
    vi.stubGlobal('Worker', MockWorker);
    const { loadSileroVad } = await import('./sileroVad');
    const duringInit = new AbortController();
    const initLoad = loadSileroVad(duringInit.signal);
    duringInit.abort();
    await expect(initLoad).rejects.toMatchObject({ name: 'AbortError' });

    const duringCreate = new AbortController();
    const createLoad = loadSileroVad(duringCreate.signal);
    const worker = MockWorker.instances[0]!;
    const createId = await worker.initAndWaitForCreate();
    expect(worker.requests.map(({ type }) => type)).toEqual(['init', 'create']);
    duringCreate.abort();
    await expect(createLoad).rejects.toMatchObject({ name: 'AbortError' });

    worker.reply({ id: createId, ok: true, type: 'create', sessionId: 15 });
    await vi.waitFor(() =>
      expect(worker.requests[2]).toMatchObject({ type: 'release', sessionId: 15 })
    );
    worker.reply({ id: worker.requests[2]!.id, ok: true, type: 'release' });
  });

  it.each(['error', 'messageerror', 'init'] as const)(
    'rejects pending loads and replaces the worker after %s failure',
    async (failure) => {
      vi.stubGlobal('Worker', MockWorker);
      const { loadSileroVad } = await import('./sileroVad');
      const first = expect(loadSileroVad()).rejects.toThrow(/failed|Could not read/);
      const second = expect(loadSileroVad()).rejects.toThrow(/failed|Could not read/);
      const worker = MockWorker.instances[0]!;
      if (failure === 'init') {
        worker.reply({ id: worker.requests[0]!.id, ok: false, error: 'Init failed' });
      } else {
        await worker.initAndWaitForCreate();
        if (failure === 'error') worker.onerror?.({ message: 'Worker failed' });
        else worker.onmessageerror?.();
      }
      await Promise.all([first, second]);
      expect(worker.terminate).toHaveBeenCalledOnce();
      expect(loadSpeechRuntime).not.toHaveBeenCalled();

      const retried = loadSileroVad();
      expect(MockWorker.instances).toHaveLength(2);
      const fresh = MockWorker.instances[1]!;
      const createId = await fresh.initAndWaitForCreate();
      fresh.reply({ id: createId, ok: true, type: 'create', sessionId: 1 });
      await expect(retried).resolves.toHaveProperty('score');
    }
  );

  it.each(['error', 'messageerror'] as const)(
    'loads Silero on the page when the worker emits %s before answering init',
    async (event) => {
      vi.stubGlobal('Worker', MockWorker);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(new ArrayBuffer(0)))
      );
      const { loadSileroVad } = await import('./sileroVad');
      const loading = loadSileroVad();
      const worker = MockWorker.instances[0]!;
      if (event === 'error') worker.onerror?.({ message: 'Module worker blocked' });
      else worker.onmessageerror?.();

      const vad = await loading;
      expect(worker.terminate).toHaveBeenCalledOnce();
      expect(worker.requests.map(({ type }) => type)).toEqual(['init']);
      expect(loadSpeechRuntime).toHaveBeenCalledOnce();
      expect(ort.InferenceSession.create).toHaveBeenCalledOnce();
      await vad.release();
    }
  );

  it('does not start the on-page runtime after aborting during worker startup', async () => {
    vi.stubGlobal('Worker', MockWorker);
    const { loadSileroVad } = await import('./sileroVad');
    const abort = new AbortController();
    const loading = loadSileroVad(abort.signal);
    abort.abort();
    MockWorker.instances[0]!.onerror?.({ message: 'Module worker blocked' });
    await expect(loading).rejects.toMatchObject({ name: 'AbortError' });
    // Let the rejected worker readiness propagate separately from the abort rejection.
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(loadSpeechRuntime).not.toHaveBeenCalled();
  });

  it.each(['unavailable', 'blocked'] as const)(
    'falls back to the serialized ONNX runtime with Worker %s',
    async (mode) => {
      class BlockedWorker {
        constructor() {
          throw new DOMException('Workers disallowed', 'SecurityError');
        }
      }
      vi.stubGlobal('Worker', mode === 'blocked' ? BlockedWorker : undefined);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(new ArrayBuffer(0)))
      );
      const nextOutputs = () => ({
        hn: new ort.Tensor('float32', new Float32Array(128)),
        cn: new ort.Tensor('float32', new Float32Array(128)),
        output: new ort.Tensor('float32', new Float32Array([0.75])),
      });
      let completeFirst!: (outputs: ReturnType<typeof nextOutputs>) => void;
      ort.run
        .mockReturnValueOnce(
          new Promise((resolve) => {
            completeFirst = resolve;
          })
        )
        .mockImplementation(async () => nextOutputs());
      const { loadSileroVad } = await import('./sileroVad');
      const vad = await loadSileroVad();
      const other = await loadSileroVad();
      expect(ort.InferenceSession.create).toHaveBeenCalledOnce();

      const frame = new Float32Array(1536);
      const first = vad.score(frame);
      vad.reset();
      const second = vad.score(frame);
      const released = vad.release();
      await vi.waitFor(() => expect(ort.run).toHaveBeenCalledOnce());
      const firstInputs = ort.run.mock.calls[0]![0];
      expect(firstInputs.h?.dispose).not.toHaveBeenCalled();
      expect(firstInputs.c?.dispose).not.toHaveBeenCalled();

      const outputs = nextOutputs();
      completeFirst(outputs);
      await expect(first).resolves.toBe(0.75);
      await expect(second).resolves.toBe(0.75);
      await released;
      const secondInputs = ort.run.mock.calls[1]![0];
      expect(secondInputs.h).not.toBe(outputs.hn);
      expect(secondInputs.c).not.toBe(outputs.cn);
      for (const tensor of [
        firstInputs.h,
        firstInputs.c,
        firstInputs.input,
        ...Object.values(outputs),
      ]) {
        expect(tensor?.dispose).toHaveBeenCalledOnce();
      }
      await other.release();
    }
  );
});
