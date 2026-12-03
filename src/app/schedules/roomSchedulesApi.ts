import type { MatrixClient } from 'matrix-js-sdk';
import { clientSessions } from '../computer/clientSessions';
import { isRecord } from '../lib/isRecord';

const GET_TIMEOUT_MS = 8_000;
const MAX_TIMESTAMP_MS = 8.64e15;

export type RoomScheduleStatus = {
  runCount: number;
  lastFiredAt: number | null;
  lastCompletedAt: number | null;
  lastOutcome: string | null;
  lastError: string | null;
  nextRunAt: number | null;
};

type StatusByTaskId = Readonly<Record<string, RoomScheduleStatus>>;

export const EMPTY_STATUS: StatusByTaskId = {};

const asTimestamp = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= MAX_TIMESTAMP_MS
    ? value
    : null;
const asString = (value: unknown): string | null => (typeof value === 'string' ? value : null);

const parseStatus = (raw: unknown): RoomScheduleStatus | null => {
  if (
    !isRecord(raw) ||
    typeof raw.run_count !== 'number' ||
    !Number.isSafeInteger(raw.run_count) ||
    raw.run_count < 0
  ) {
    return null;
  }
  return {
    runCount: raw.run_count,
    lastFiredAt: asTimestamp(raw.last_fired_at),
    lastCompletedAt: asTimestamp(raw.last_completed_at),
    lastOutcome: asString(raw.last_outcome),
    lastError: asString(raw.last_error),
    nextRunAt: asTimestamp(raw.next_run_at),
  };
};

/** A malformed envelope returns null. A malformed row does not hide the other tasks' status. */
export const parseRoomScheduleStatusResponse = (raw: unknown): StatusByTaskId | null => {
  if (!isRecord(raw) || !isRecord(raw.tasks)) return null;
  return Object.fromEntries(
    Object.entries(raw.tasks).flatMap(([taskId, row]) => {
      const status = parseStatus(row);
      return status ? [[taskId, status]] : [];
    })
  );
};

/** Telemetry is optional: older servers return no status, and other failures stay silent. */
export async function fetchRoomScheduleStatus(
  mx: MatrixClient,
  apiUrl: string,
  roomId: string,
  signal: AbortSignal
): Promise<StatusByTaskId | null> {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal.aborted) return null;
  signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(onAbort, GET_TIMEOUT_MS);
  try {
    const res = await clientSessions(mx, apiUrl).send(
      `/api/rooms/${encodeURIComponent(roomId)}/schedules/status`,
      { method: 'GET', redirect: 'error', signal: controller.signal }
    );
    if (res.status === 404) return EMPTY_STATUS;
    return res.ok ? parseRoomScheduleStatusResponse(await res.json()) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}
