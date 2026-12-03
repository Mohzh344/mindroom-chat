import type { MatrixClient } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { fetchRoomScheduleStatus, parseRoomScheduleStatusResponse } from './roomSchedulesApi';

const send = vi.hoisted(() => vi.fn());
vi.mock('../computer/clientSessions', () => ({ clientSessions: () => ({ send }) }));

const task = {
  run_count: 9,
  last_fired_at: 1775250000000,
  last_completed_at: 1775250004200,
  last_outcome: 'no_report',
  last_error: null,
  next_run_at: 1775251800000,
};

const mx = {} as MatrixClient;
const fetchStatus = (signal = new AbortController().signal) =>
  fetchRoomScheduleStatus(mx, 'https://mindroom.example.org', '!ops:example.org', signal);

afterEach(() => {
  send.mockReset();
  vi.useRealTimers();
});

it('fetches and parses the authenticated room status response', async () => {
  send.mockResolvedValueOnce(Response.json({ tasks: { morning: task } }));
  expect(await fetchStatus()).toEqual({
    morning: {
      runCount: 9,
      lastFiredAt: 1775250000000,
      lastCompletedAt: 1775250004200,
      lastOutcome: 'no_report',
      lastError: null,
      nextRunAt: 1775251800000,
    },
  });
  expect(send).toHaveBeenCalledWith('/api/rooms/!ops%3Aexample.org/schedules/status', {
    method: 'GET',
    redirect: 'error',
    signal: expect.any(AbortSignal),
  });
});

it.each([null, {}, { tasks: [] }, { tasks: null }])('rejects a malformed envelope: %j', (raw) => {
  expect(parseRoomScheduleStatusResponse(raw)).toBeNull();
});

it('drops invalid counts, ignores invalid optional fields, and preserves new outcomes', () => {
  expect(
    parseRoomScheduleStatusResponse({
      tasks: {
        noStatus: null,
        negative: { run_count: -1 },
        fractional: { run_count: 0.5 },
        string: { run_count: '9' },
        future: {
          run_count: 0,
          last_fired_at: Number.NaN,
          last_completed_at: 1e20,
          next_run_at: '1775251800000',
          last_outcome: 'new_outcome',
          last_error: [],
        },
      },
    })
  ).toEqual({
    future: {
      runCount: 0,
      lastFiredAt: null,
      lastCompletedAt: null,
      nextRunAt: null,
      lastOutcome: 'new_outcome',
      lastError: null,
    },
  });
});

it('distinguishes unsupported servers from empty status and transient failures', async () => {
  send.mockResolvedValueOnce(new Response(null, { status: 404 }));
  expect(await fetchStatus()).toBe('unsupported');
  send.mockResolvedValueOnce(Response.json({ tasks: {} }));
  expect(await fetchStatus()).toEqual({});
  send.mockResolvedValueOnce(new Response(null, { status: 503 }));
  expect(await fetchStatus()).toBeNull();
  send.mockResolvedValueOnce(new Response('not JSON'));
  expect(await fetchStatus()).toBeNull();
  send.mockRejectedValueOnce(new Error('offline'));
  expect(await fetchStatus()).toBeNull();
});

it('honors both caller cancellation and the request deadline', async () => {
  vi.useFakeTimers();
  send.mockImplementation(
    (_path: string, { signal }: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason))
      )
  );
  const controller = new AbortController();
  const cancelled = fetchStatus(controller.signal);
  controller.abort();
  expect(await cancelled).toBeNull();

  const timedOut = fetchStatus();
  await vi.advanceTimersByTimeAsync(8_000);
  expect(await timedOut).toBeNull();
});
