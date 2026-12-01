import { loadSileroVadRuntime, type SileroVadSession } from './sileroVadRuntime';

export type SileroVadCommand =
  | { type: 'init'; directory: string }
  | { type: 'create' }
  | { type: 'score'; sessionId: number; frame: Float32Array }
  | { type: 'reset' | 'release'; sessionId: number };

export type SileroVadRequest = { id: number } & SileroVadCommand;
export type SileroVadResponse = { id: number } & (
  | { ok: true; type: 'init' | 'reset' | 'release' }
  | { ok: true; type: 'create'; sessionId: number }
  | { ok: true; type: 'score'; prob: number }
  | { ok: false; error: string }
);

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<SileroVadRequest>) => void) | null;
  postMessage: (message: SileroVadResponse) => void;
};

let runtime: Awaited<ReturnType<typeof loadSileroVadRuntime>> | undefined;
let nextSessionId = 0;
const sessions = new Map<number, SileroVadSession>();

const dispatch = async (request: SileroVadRequest): Promise<SileroVadResponse> => {
  const { id, type } = request;
  if (type === 'init') {
    runtime = await loadSileroVadRuntime(request.directory);
  } else if (type === 'create') {
    if (!runtime) throw new Error('Silero VAD is not initialized.');
    const sessionId = ++nextSessionId;
    sessions.set(sessionId, runtime.create());
    return { id, ok: true, type, sessionId };
  } else {
    const { sessionId } = request;
    const session = sessions.get(sessionId);
    if (!session) throw new Error('VAD session released.');
    // These calls synchronously enqueue in the shared runtime, in message order.
    if (type === 'score') {
      const prob = await session.score(request.frame);
      return { id, ok: true, type, prob };
    }
    if (type === 'reset') await session.reset();
    else {
      await session.release();
      sessions.delete(sessionId);
    }
  }
  return { id, ok: true, type };
};

scope.onmessage = ({ data }) => {
  void dispatch(data).then(
    (response) => scope.postMessage(response),
    (error: unknown) =>
      scope.postMessage({
        id: data.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
  );
};
