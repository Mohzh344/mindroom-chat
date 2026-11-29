import type { MatrixClient } from 'matrix-js-sdk';
import { clientSessions } from '../computer/clientSessions';
import { isRecord } from '../lib/isRecord';

const GET_TIMEOUT_MS = 8_000;
const MUTATION_TIMEOUT_MS = 30_000;
const MAX_TIMESTAMP_MS = 8.64e15;

const asStr = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const asTimestamp = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= MAX_TIMESTAMP_MS ? v : null;
const triggersPath = (roomId: string, triggerId?: string): string =>
  `/api/rooms/${encodeURIComponent(roomId)}/triggers${
    triggerId ? `/${encodeURIComponent(triggerId)}` : ''
  }`;

/** Parses one backend TriggerRow; unknown fields and unknown kind/thread_mode are kept safely. */
const parseTriggerRow = (raw: unknown) => {
  if (
    !isRecord(raw) ||
    typeof raw.trigger_id !== 'string' ||
    !raw.trigger_id.trim() ||
    typeof raw.kind !== 'string' ||
    !raw.kind.trim() ||
    typeof raw.relation !== 'string' ||
    typeof raw.description !== 'string' ||
    typeof raw.owner_user_id !== 'string' ||
    typeof raw.enabled !== 'boolean' ||
    typeof raw.can_manage !== 'boolean'
  ) {
    return null;
  }
  return {
    triggerId: raw.trigger_id,
    kind: raw.kind,
    relation: raw.relation,
    description: raw.description,
    prompt: asStr(raw.prompt),
    targetRoomId: asStr(raw.target_room_id),
    targetThreadId: asStr(raw.target_thread_id),
    threadMode: asStr(raw.thread_mode),
    enabled: raw.enabled,
    disabledReason: asStr(raw.disabled_reason)?.trim() || null,
    pausedReason: asStr(raw.paused_reason)?.trim() || null,
    expiresAt: asTimestamp(raw.expires_at),
    lastFiredAt: asTimestamp(raw.last_fired_at),
    ownerUserId: raw.owner_user_id,
    canManage: raw.can_manage,
  };
};

export type RoomTrigger = NonNullable<ReturnType<typeof parseTriggerRow>>;

const parseTriggerRows = (rows: unknown[]): RoomTrigger[] =>
  rows.map(parseTriggerRow).filter((row): row is RoomTrigger => row !== null);

/** Parses `{ triggers: [...] }`; returns `null` if the envelope is malformed. */
export const parseRoomTriggersResponse = (raw: unknown): RoomTrigger[] | null =>
  isRecord(raw) && Array.isArray(raw.triggers) ? parseTriggerRows(raw.triggers) : null;

const send = async <T>(
  mx: MatrixClient,
  apiUrl: string,
  path: string,
  timeoutMs: number,
  init: RequestInit,
  onResponse: (res: Response) => Promise<T> | T
): Promise<T> => {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (init.signal?.aborted) controller.abort();
  else init.signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await clientSessions(mx, apiUrl).send(path, {
      ...init,
      redirect: 'error',
      signal: controller.signal,
    });
    return await onResponse(res);
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener('abort', onAbort);
  }
};

/** Returns `null` on non-OK HTTP or malformed envelope; throws on network/timeout/abort. */
export const fetchRoomTriggers = (
  mx: MatrixClient,
  apiUrl: string,
  roomId: string,
  signal?: AbortSignal
): Promise<RoomTrigger[] | null> =>
  send(mx, apiUrl, triggersPath(roomId), GET_TIMEOUT_MS, { signal }, async (res) =>
    res.ok ? parseRoomTriggersResponse(await res.json()) : null
  );

export type ClientTriggerRooms = Readonly<Record<string, readonly RoomTrigger[] | undefined>>;

/** Older servers reply with 404; other HTTP/envelope failures are not evidence of missing support. */
export const fetchClientTriggers = (
  mx: MatrixClient,
  apiUrl: string,
  signal: AbortSignal
): Promise<ClientTriggerRooms | 'unsupported' | null> =>
  send(mx, apiUrl, '/api/client/triggers', GET_TIMEOUT_MS, { signal }, async (res) => {
    if (res.status === 404) return 'unsupported';
    if (!res.ok) return null;
    const raw: unknown = await res.json();
    if (!isRecord(raw) || !isRecord(raw.rooms)) return null;
    return Object.fromEntries(
      Object.entries(raw.rooms).flatMap(([roomId, rows]) =>
        Array.isArray(rows) ? [[roomId, parseTriggerRows(rows)]] : []
      )
    );
  });

const mutateTrigger = (
  mx: MatrixClient,
  apiUrl: string,
  roomId: string,
  triggerId: string,
  init: RequestInit
): Promise<void> =>
  send(mx, apiUrl, triggersPath(roomId, triggerId), MUTATION_TIMEOUT_MS, init, (res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status}).`);
  });

export const setRoomTriggerEnabled = (
  mx: MatrixClient,
  apiUrl: string,
  roomId: string,
  triggerId: string,
  enabled: boolean
): Promise<void> =>
  mutateTrigger(mx, apiUrl, roomId, triggerId, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  });

export const deleteRoomTrigger = (
  mx: MatrixClient,
  apiUrl: string,
  roomId: string,
  triggerId: string
): Promise<void> => mutateTrigger(mx, apiUrl, roomId, triggerId, { method: 'DELETE' });
