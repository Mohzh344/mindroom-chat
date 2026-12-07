import {
  MindroomServerError,
  untilAborted,
  type ClientSessions,
} from '../../computer/clientSessions';

const API = '/api/composer/v1';
export const STATUS_TTL = 5 * 60_000;
export const TRANSIENT_STATUS_TTL = 5_000;

export type ComposerAiStatus = {
  enabled: boolean;
  model: string | null;
  max_text_chars: number;
  max_instruction_chars: number;
};

export type Rewrite = {
  target_text: string;
  context_before?: string;
  context_after?: string;
  room_id?: string;
} & ({ mode: 'fix' } | { mode: 'prompt'; instruction: string });

export const rewrite = async (sessions: ClientSessions, request: Rewrite, signal: AbortSignal) => {
  signal.throwIfAborted();
  const response = await sessions.send(`${API}/rewrite`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    signal,
  });
  if (!response.ok) throw new MindroomServerError('AI edit request failed.', response.status);
  const result = (await response.json()) as { text: string; model: string };
  if (typeof result?.text !== 'string' || typeof result.model !== 'string') {
    throw new Error('Invalid AI edit response.');
  }
  return result;
};

// null means disabled/unsupported; undefined means retry while the room is still open.
type StatusProbe = ComposerAiStatus | null | undefined;
type Cached = { expires: number; value: StatusProbe };
type StatusCache = Map<string | undefined, Promise<StatusProbe> | Cached>;
const statuses = new WeakMap<ClientSessions, StatusCache>();

export const invalidateComposerAiStatus = (
  sessions: ClientSessions,
  roomId: string | undefined
) => {
  statuses.get(sessions)?.delete(roomId);
};

const statusUnavailable = (status: number) => status === 403 || status === 404;

const fetchStatus = async (
  sessions: ClientSessions,
  roomId: string | undefined
): Promise<StatusProbe> => {
  try {
    const response = await sessions.send(
      `${API}/status${roomId ? `?room_id=${encodeURIComponent(roomId)}` : ''}`,
      { method: 'GET' }
    );
    if (!response.ok) return statusUnavailable(response.status) ? null : undefined;
    const status = (await response.json()) as ComposerAiStatus;
    if (
      status?.enabled === true &&
      Number.isInteger(status.max_text_chars) &&
      status.max_text_chars > 0 &&
      Number.isInteger(status.max_instruction_chars) &&
      status.max_instruction_chars > 0
    )
      return status;
    return null;
  } catch (error) {
    return error instanceof MindroomServerError && statusUnavailable(error.status)
      ? null
      : undefined;
  }
};

export const probeComposerAiStatus = async (
  sessions: ClientSessions,
  roomId: string | undefined,
  signal: AbortSignal
): Promise<StatusProbe> => {
  signal.throwIfAborted();
  const cache: StatusCache = statuses.get(sessions) ?? new Map();
  statuses.set(sessions, cache);
  const entry = cache.get(roomId);
  if (entry instanceof Promise) return untilAborted(entry, signal);
  if (entry && entry.expires > Date.now()) return entry.value;

  // The probe is shared; cancellation only stops an individual caller from waiting.
  const pending = fetchStatus(sessions, roomId).then((value) => {
    if (cache.get(roomId) === pending) {
      cache.set(roomId, {
        value,
        expires: Date.now() + (value === undefined ? TRANSIENT_STATUS_TTL : STATUS_TTL),
      });
    }
    return value;
  });
  cache.set(roomId, pending);
  return untilAborted(pending, signal);
};
