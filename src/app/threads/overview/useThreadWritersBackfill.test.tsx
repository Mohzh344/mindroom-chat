// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, renderHook } from '@testing-library/react';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { deleteCacheStoreDb } from '../../event-store/cache/db';
import { putLegacyRows } from '../../event-store/cache/db/__tests__/legacyRows';
import {
  loadLatestCachedThreadEventsBatch,
  saveThreadEventsToCache,
} from '../../event-store/cache/eventRepository';
import { getThreadWriters } from '../../event-store/threads/threadWriters';
import { afterNextPaint } from '../../lib/nextPaint';
import { INTERACTION_IDLE_POLL_MS } from '../../navigation/interactionIdle';
import { registerNavigationMotion } from '../../navigation/motionState';
import type { ThreadRecord } from '../../event-store/threads/types';
import {
  useThreadWritersBackfill,
  type UseThreadWritersBackfillOptions,
} from './useThreadWritersBackfill';

vi.mock('../../event-store/cache/eventRepository', async (original) => {
  const repository = await original<typeof import('../../event-store/cache/eventRepository')>();
  return {
    ...repository,
    loadLatestCachedThreadEventsBatch: vi.fn(repository.loadLatestCachedThreadEventsBatch),
  };
});
vi.mock('../../event-store/engine', async (original) => {
  const engine = await original<typeof import('../../event-store/engine')>();
  const scheduler = engine.createBackfillScheduler();
  return { ...engine, useSyncEngine: () => ({ scheduler }) };
});

const read = vi.mocked(loadLatestCachedThreadEventsBatch);
const sessionId = 'writers-session';
const roomId = '!room:example.org';
const rootId = '$thread';
const ownId = '@reader:example.org';
const middleId = '@middle:example.org';
const optionsFor = (ids: string[]): UseThreadWritersBackfillOptions => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: ownId });
  return {
    room: new Room(roomId, mx, ownId),
    mx,
    sessionId,
    records: new Map(ids.map((id) => [id, { status: { replyCount: 2 } } as ThreadRecord])),
    fetchMissing: false,
    onApplyThreadRelations: vi.fn(),
    onStoreThreadSummary: vi.fn<() => void>(),
    beginThreadCacheWrite: () => vi.fn(),
  };
};

const message = (event_id: string, sender: string, origin_server_ts: number) => ({
  room_id: roomId,
  type: 'm.room.message',
  event_id,
  sender,
  origin_server_ts,
  content: { msgtype: 'm.text', body: 'Hello' },
});
const replies = [message('$middle-reply', middleId, 2), message('$latest-reply', ownId, 3)].map(
  (event) => ({
    ...event,
    content: { ...event.content, 'm.relates_to': { rel_type: 'm.thread', event_id: rootId } },
  })
);

// Let both the scheduled start and any IndexedDB read it initiated complete.
const flushCacheRead = () =>
  act(async () => {
    await new Promise<void>((resolve) => {
      afterNextPaint(resolve);
    });
    await Promise.allSettled(
      read.mock.results.flatMap((result) => (result.type === 'return' ? [result.value] : []))
    );
  });

const expectWriters = async (room: Room) => {
  await vi.waitFor(() =>
    expect(getThreadWriters(room).get(rootId)).toEqual({
      senderIds: [ownId, middleId],
      complete: true,
    })
  );
  expect(room.getThread(rootId)).toBeNull();
};

afterEach(async () => {
  read.mockReset();
  vi.restoreAllMocks();
  vi.useRealTimers();
  await deleteCacheStoreDb(sessionId);
});

it.each(['empty', 'partial'] as const)(
  'rechecks an initially %s thread on remount, then skips it once its writers are complete',
  async (initial) => {
    const options = optionsFor([rootId]);
    if (initial === 'partial') {
      await saveThreadEventsToCache(sessionId, roomId, rootId, replies.slice(1));
    }
    const first = renderHook(() => useThreadWritersBackfill(options));
    await flushCacheRead();
    expect(read).toHaveBeenCalledExactlyOnceWith(sessionId, roomId, [rootId], 200);
    const cached = await read.mock.results[0]?.value;
    expect(cached?.get(rootId)?.events).toHaveLength(initial === 'partial' ? 1 : 0);
    first.unmount();

    // Another tab's database writes don't go through this tab's repository.
    await putLegacyRows(sessionId, roomId, {
      events: replies.map((rawEvent) => ({ scope: rootId, rawEvent })),
    });
    const reopened = renderHook(() => useThreadWritersBackfill(options));
    await flushCacheRead();
    expect(read).toHaveBeenCalledTimes(2);
    await expectWriters(options.room);
    reopened.unmount();

    renderHook(() => useThreadWritersBackfill(options));
    await flushCacheRead();
    expect(read).toHaveBeenCalledTimes(2);
  }
);

it('retries a rejected cache read on remount', async () => {
  await saveThreadEventsToCache(sessionId, roomId, rootId, replies);
  read.mockRejectedValueOnce(new Error('Transient IndexedDB failure'));
  const options = optionsFor([rootId]);
  const view = renderHook(() => useThreadWritersBackfill(options));
  await flushCacheRead();
  expect(read).toHaveBeenCalledOnce();
  expect(getThreadWriters(options.room).has(rootId)).toBe(false);
  view.unmount();

  renderHook(() => useThreadWritersBackfill(options));
  await flushCacheRead();
  expect(read).toHaveBeenCalledTimes(2);
  await expectWriters(options.room);
});

it('keeps workflow answer writers but excludes titles and redacted replies in the encrypted cache', async () => {
  const options = optionsFor([rootId]);
  const { mx, room } = options;
  vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
  const ada = '@ada:example.org';
  const relation = { 'm.relates_to': { rel_type: 'm.thread', event_id: rootId } };
  const encryptedReply = (id: string, sender: string, ts: number) => ({
    ...message(id, sender, ts),
    type: 'm.room.encrypted',
    content: { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: id, ...relation },
  });
  await saveThreadEventsToCache(sessionId, roomId, rootId, [
    encryptedReply('$answer', ada, 2),
    encryptedReply('$title', '@mindroom_router:example.org', 3),
    encryptedReply('$redacted', '@ben:example.org', 4),
  ]);
  vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
    if (!event.isEncrypted()) return;
    await Promise.resolve();
    if (event.getId() === '$answer') {
      event['setClearData']({
        clearEvent: { type: 'io.mindroom.workflow_answer', content: { option: 'Yes' } },
      });
      return;
    }
    const isTitle = event.getId() === '$title';
    event['setClearData']({
      clearEvent: {
        type: 'm.room.message',
        content: isTitle
          ? {
              msgtype: 'm.notice',
              body: 'A title',
              'io.mindroom.thread_summary': { version: 1, summary: 'A title' },
            }
          : { msgtype: 'm.text', body: 'Hello' },
      },
    });
    // Only the SDK event knows about the redaction, not the cached wire reply.
    if (event.getId() === '$redacted') vi.spyOn(event, 'isRedacted').mockReturnValue(true);
  });

  renderHook(() => useThreadWritersBackfill(options));
  await flushCacheRead();
  await vi.waitFor(() =>
    expect(getThreadWriters(room).get(rootId)).toEqual({ senderIds: [ada], complete: true })
  );
  expect(room.getThread(rootId)).toBeNull();
});

it.each([
  { people: 'already open', active: true },
  { people: 'opened later', active: false },
])('falls back to /relations on cache rejection with People $people', async ({ active }) => {
  read.mockRejectedValueOnce(new Error('Transient IndexedDB failure'));
  const options = { ...optionsFor([rootId]), fetchMissing: active };
  vi.spyOn(options.room, 'findEventById').mockReturnValue(
    new MatrixEvent(message(rootId, ownId, 1))
  );
  const relations = vi.spyOn(options.mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
  const view = renderHook(useThreadWritersBackfill, { initialProps: options });
  await flushCacheRead();
  if (!active) {
    expect(relations).not.toHaveBeenCalled();
    view.rerender({ ...options, fetchMissing: true });
  }
  await vi.waitFor(() =>
    expect(relations).toHaveBeenCalledExactlyOnceWith(
      roomId,
      rootId,
      null,
      null,
      expect.any(Object)
    )
  );
  expect(read).toHaveBeenCalledOnce();
});

it.each(['resume', 'abort'])('yields during writer extraction before %s', async (action) => {
  vi.useFakeTimers();
  const unprocessed = '$later';
  const options = optionsFor([rootId, unprocessed]);
  const processed = new Set<string>();
  vi.spyOn(performance, 'now').mockImplementation(() => processed.size * 13);
  const page = (id: string) => ({
    get events() {
      processed.add(id);
      return [
        {
          ...message(`${id}-reply`, middleId, 2),
          content: { 'm.relates_to': { rel_type: 'm.thread', event_id: id } },
        },
      ];
    },
    hasMoreBefore: false,
    relationSnapshotComplete: true,
  });
  read.mockImplementation(async (_session, _room, ids) => new Map(ids.map((id) => [id, page(id)])));
  const view = renderHook(() => useThreadWritersBackfill(options));
  await act(async () => {
    vi.advanceTimersToNextFrame();
    await vi.advanceTimersByTimeAsync(1);
  });
  expect([...processed]).toEqual([rootId]);
  if (action === 'abort') view.unmount();
  await act(async () => vi.runAllTimersAsync());
  if (action === 'abort') {
    expect([...getThreadWriters(options.room).keys()]).toEqual([rootId]);
    expect([...processed]).toEqual([rootId]);

    renderHook(() => useThreadWritersBackfill(options));
    await act(async () => vi.runAllTimersAsync());
  }
  expect(read.mock.calls.map(([, , ids]) => ids)).toEqual(
    action === 'abort' ? [[rootId, unprocessed], [unprocessed]] : [[rootId, unprocessed]]
  );
  expect([...getThreadWriters(options.room).keys()]).toEqual([rootId, unprocessed]);
});

it('waits for navigation on room open and between 16-thread batches in StrictMode', async () => {
  vi.useFakeTimers();
  let moving = true;
  const unregister = registerNavigationMotion(() => moving);
  try {
    const ids = Array.from({ length: 17 }, (_, i) => `$thread-${i}`);
    const options = optionsFor(ids);
    const { room } = options;
    read.mockResolvedValue(new Map<string, never>());
    let finishRead!: (pages: Map<string, never>) => void;
    read.mockReturnValueOnce(
      new Promise((resolve) => {
        finishRead = resolve;
      })
    );
    const first = renderHook<void, UseThreadWritersBackfillOptions>(useThreadWritersBackfill, {
      initialProps: { ...options, records: new Map<string, ThreadRecord>() },
      reactStrictMode: true,
    });
    act(() => {
      vi.advanceTimersToNextFrame();
    });
    expect(read).not.toHaveBeenCalled();
    // The first records arrive after the frame. Use the queued task rather than wait another frame.
    first.rerender(options);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(read).not.toHaveBeenCalled();
    moving = false;
    await act(async () => vi.advanceTimersByTimeAsync(INTERACTION_IDLE_POLL_MS));
    expect(read.mock.calls).toEqual([[options.sessionId, room.roomId, ids.slice(0, 16), 200]]);
    moving = true;
    await act(async () => {
      finishRead(new Map<string, never>());
    });
    expect(read).toHaveBeenCalledOnce();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(read).toHaveBeenCalledOnce();
    moving = false;
    await act(async () => vi.advanceTimersByTimeAsync(INTERACTION_IDLE_POLL_MS));
    expect(read.mock.calls).toEqual([
      [sessionId, room.roomId, ids.slice(0, 16), 200],
      [sessionId, room.roomId, ids.slice(16), 200],
    ]);

    first.rerender({ ...options, records: new Map(options.records) });
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    unregister();
    vi.useRealTimers();
  }
});
