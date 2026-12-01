// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { ClientEvent, ConnectionError, Direction, MatrixEvent, SyncState } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import * as cacheDb from '../../event-store/cache/db';
import { saveRoomEventsToCache } from '../../event-store/cache/db';
import { markRoomTailDiscontinuity } from '../../event-store/cache/db/cacheStoreDiscontinuity';
import { MAX_STANDALONE_ROOTS } from '../../event-store/cache/db/cacheStoreStandaloneRoots';
import { updateRoomOfflineProgress } from '../../event-store/cache/db/cacheStoreMeta';
import {
  loadCachedThreadRootsForRoom,
  loadLatestCachedRoomEvents,
} from '../../event-store/cache/eventRepository';
import {
  getRoomStandaloneRoots,
  getRoomStandaloneRootsStatus,
  loadRoomStandaloneRoots,
} from '../../event-store/threads/roomStandaloneRoots';
import { useRoomStandaloneRoots } from './useRoomStandaloneRoots';
import {
  createOffline,
  deferred,
  messages,
  pendingMessages,
  roomId,
  sessionId,
  setup,
  startSyncEngine,
  text,
  waitFor,
} from './useRoomStandaloneRoots.test.shared';

it('resumes the committed offline cursor, uses a wire filter, and does not persist discovered pages', async () => {
  const { request, options, room } = setup();
  room.getLiveTimeline().setPaginationToken('live-edge', Direction.Backward);
  await saveRoomEventsToCache(sessionId, roomId, messages(200), 'edge');
  await updateRoomOfflineProgress(sessionId, roomId, { nextToken: 'edge' });
  request
    .mockResolvedValueOnce({ start: 'edge', end: 'more', chunk: messages(200, 200) })
    .mockResolvedValueOnce({ start: 'more', end: 'last', chunk: messages(200, 400) })
    .mockResolvedValueOnce({ start: 'last', chunk: messages(15, 600) });
  await loadRoomStandaloneRoots(options);
  expect(request.mock.calls.map(([, from]) => from)).toEqual(['edge', 'more', 'last']);
  expect(request.mock.calls[0]?.slice(2, 4)).toEqual([200, Direction.Backward]);
  expect(request.mock.calls[0]?.[4]?.getDefinition()).toEqual({
    room: { timeline: { types: ['m.room.message', 'm.room.encrypted'] } },
  });
  expect(getRoomStandaloneRoots(room)).toHaveLength(615);
  expect(await loadLatestCachedRoomEvents(sessionId, roomId, 1_000)).toMatchObject({
    beforeToken: 'edge',
  });
  expect((await loadLatestCachedRoomEvents(sessionId, roomId, 1_000)).events).toHaveLength(200);
  expect(await loadCachedThreadRootsForRoom(sessionId, roomId)).toEqual([]);
  expect(room.getLiveTimeline().getEvents()).toEqual([]);
});

it.each(['cache', 'network'])('finds all ordinary roots behind notices via %s', async (source) => {
  const { mx, room, options, request } = setup();
  const notice = { msgtype: 'm.notice', body: 'Sample status' };
  const notices = messages(600).map((event, index) =>
    index % 2 === 0
      ? { ...event, content: notice }
      : { ...event, type: 'm.room.encrypted', content: { ciphertext: 'sample' } }
  );
  // Encrypted notices push raw candidates over the first cache read, not the active root limit.
  const roots = messages(MAX_STANDALONE_ROOTS - 1, notices.length);
  const events = [...notices, ...roots];
  vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
    event['setClearData']({ clearEvent: { type: 'm.room.message', content: notice } });
  });
  if (source === 'cache') {
    await saveRoomEventsToCache(sessionId, roomId, events, null);
    await updateRoomOfflineProgress(sessionId, roomId, { exhausted: true });
  } else {
    room.getLiveTimeline().setPaginationToken('0', Direction.Backward);
    request.mockImplementation(async (_roomId, from, limit = 200) => {
      const offset = Number(from);
      const end = offset + limit;
      return {
        start: String(offset),
        ...(end < events.length ? { end: String(end) } : {}),
        chunk: events.slice(offset, end),
      };
    });
  }

  await loadRoomStandaloneRoots(options);
  expect(getRoomStandaloneRoots(room).map((event) => event.getId())).toEqual(
    roots.map((event) => event.event_id)
  );
  expect(getRoomStandaloneRootsStatus(room)).toBe('complete');
  if (source === 'cache') expect(request).not.toHaveBeenCalled();
});

it('owns its filtered continuation across a cache gap, ignoring the offline cursor', async () => {
  const { room, options, request } = setup();
  const cached = text('$cached', 20);
  const live = text('$live', 100);
  await saveRoomEventsToCache(sessionId, roomId, [cached, live], 'edge');
  await updateRoomOfflineProgress(sessionId, roomId, { nextToken: 'offline-edge' });
  await markRoomTailDiscontinuity(sessionId, roomId, {
    markedAt: 80,
    overlapEventIds: ['$cached'],
  });
  room.getLiveTimeline().setPaginationToken('live-edge', Direction.Backward);
  request
    .mockResolvedValueOnce({ start: 'live-edge', end: 'gap', chunk: [live, text('$gap-new', 61)] })
    .mockResolvedValueOnce({ start: 'gap', end: 'overlap', chunk: [text('$gap-old', 50), cached] })
    .mockResolvedValueOnce({ start: 'overlap', chunk: [text('$old', 10)] });
  await loadRoomStandaloneRoots(options);
  expect(request.mock.calls.map(([, from]) => from)).toEqual(['live-edge', 'gap', 'overlap']);
  expect(getRoomStandaloneRoots(room).map((event) => event.getId())).toEqual([
    '$live',
    '$gap-new',
    '$gap-old',
    '$cached',
    '$old',
  ]);
});

it.each([
  ['remains', 1, 0],
  ['is exhausted', 0, 2],
] as const)(
  'stops at the active root cap across a cache gap when the cache cursor %s',
  async (_cursor, extraRoots, noticeCount) => {
    const { room, options, request } = setup();
    // A person's marked notice passes the raw filter but is not a conversation after mapping.
    const notices = messages(noticeCount).map((event) => ({
      ...event,
      content: { ...event.content, msgtype: 'm.notice', 'io.mindroom.conversation': true },
    }));
    const roots = messages(MAX_STANDALONE_ROOTS + extraRoots, notices.length);
    await saveRoomEventsToCache(sessionId, roomId, [...notices, ...roots], 'edge');
    await markRoomTailDiscontinuity(sessionId, roomId, {
      markedAt: 31_000,
      overlapEventIds: ['$question0'],
    });
    room.getLiveTimeline().setPaginationToken('live-edge', Direction.Backward);
    request.mockResolvedValue({ start: 'live-edge', chunk: [] });

    await loadRoomStandaloneRoots(options);
    expect(getRoomStandaloneRoots(room)).toHaveLength(MAX_STANDALONE_ROOTS);
    expect(getRoomStandaloneRootsStatus(room)).toBe('partial');
    expect(request).not.toHaveBeenCalled();

    await loadRoomStandaloneRoots(options, true);
    expect(getRoomStandaloneRootsStatus(room)).toBe('complete');
    expect(request.mock.calls.map(([, from]) => from)).toEqual(['live-edge']);
  }
);

it('scans from the live edge even when a disconnected cached page reached the room start', async () => {
  const { room, options, request } = setup();
  const old = text('$old', 10);
  await saveRoomEventsToCache(
    sessionId,
    roomId,
    [{ ...text('$create', 1), type: 'm.room.create', state_key: '' }, old],
    null
  );
  room.getLiveTimeline().setPaginationToken('live-edge', Direction.Backward);
  request.mockResolvedValueOnce({ start: 'live-edge', chunk: [text('$middle', 20), old] });
  await loadRoomStandaloneRoots(options);
  expect(request.mock.calls.map(([, from]) => from)).toEqual(['live-edge']);
  expect(getRoomStandaloneRoots(room).map((event) => event.getId())).toEqual(['$middle', '$old']);
  expect(getRoomStandaloneRootsStatus(room)).toBe('complete');
});

it.each([
  ['before', 'absent'],
  ['after', 'rejected'],
] as const)(
  'uses filtered history when focused %s subscribing with IndexedDB %s',
  async (order, storage) => {
    const { mx, room, request, wrapWithOffline, commit } = setup();
    if (storage === 'absent') vi.stubGlobal('indexedDB', undefined);
    else
      vi.spyOn(indexedDB, 'open').mockImplementation(() => {
        throw new DOMException('Test storage denied', 'SecurityError');
      });
    const control = createOffline(mx, commit);
    const { controller: offline } = control;
    room.getLiveTimeline().setPaginationToken('live-edge', Direction.Backward);
    request.mockResolvedValue({ start: 'live-edge', chunk: [text('$older', 50)] });
    control.start();
    try {
      if (order === 'before') control.focus(roomId);
      const { result } = renderHook(() => useRoomStandaloneRoots(room, true), {
        wrapper: wrapWithOffline(offline),
      });
      if (order === 'after') act(() => control.focus(roomId));
      await waitFor(() => {
        expect(offline.getSnapshot(roomId)).toMatchObject({
          loaded: true,
          storageAvailable: false,
        });
        expect(result.current.settled).toBe(true);
        expect(result.current.standaloneRoots.map((event) => event.getId())).toEqual(['$older']);
      });
      expect(getRoomStandaloneRootsStatus(room)).toBe('complete');
      expect(request).toHaveBeenCalledOnce();
      expect(request.mock.lastCall?.[4]?.getDefinition()).toEqual({
        room: { timeline: { types: ['m.room.message', 'm.room.encrypted'] } },
      });
      await act(async () => {
        window.dispatchEvent(new Event('online'));
      });
      expect(request).toHaveBeenCalledOnce();
    } finally {
      control.stop();
    }
  }
);

it('keeps held roots and falls back to the live cursor after a cache read throws', async () => {
  const { room, options, request, commit } = setup();
  await saveRoomEventsToCache(sessionId, roomId, [text('$cached', 100)], null);
  await updateRoomOfflineProgress(sessionId, roomId, { exhausted: true });
  await loadRoomStandaloneRoots(options);
  expect(getRoomStandaloneRootsStatus(room)).toBe('complete');
  room.getLiveTimeline().setPaginationToken('live-edge', Direction.Backward);
  request.mockResolvedValueOnce({ start: 'live-edge', chunk: [text('$older', 50)] });
  vi.spyOn(IDBIndex.prototype, 'openCursor').mockImplementationOnce(() => {
    throw new Error('cache read failed');
  });
  commit([]);
  await loadRoomStandaloneRoots(options);
  expect(request.mock.calls.map(([, from]) => from)).toEqual(['live-edge']);
  expect(getRoomStandaloneRoots(room).map((event) => event.getId())).toEqual(['$cached', '$older']);
  expect(getRoomStandaloneRootsStatus(room)).toBe('complete');
});

it('does not request a null live cursor while waiting for sync or at the room start', async () => {
  const { room, options, request } = setup();
  await loadRoomStandaloneRoots(options);
  expect(getRoomStandaloneRootsStatus(room)).toBe('loading');
  await room.addLiveEvents([new MatrixEvent(text('$first', 10))], { addToState: false });
  expect(room.getLiveTimeline().getPaginationToken(Direction.Backward)).toBeNull();
  await loadRoomStandaloneRoots(options);
  expect(getRoomStandaloneRootsStatus(room)).toBe('complete');
  expect(request).not.toHaveBeenCalled();
});

it('reopens a settled reader on an unfiltered timeline reset without a recovery commit', async () => {
  const { mx, room, request, wrapper } = setup();
  const engine = startSyncEngine(mx, room);
  try {
    room.getLiveTimeline().setPaginationToken('old-live-edge', Direction.Backward);
    request.mockResolvedValueOnce({ start: 'old-live-edge', chunk: [text('$old', 20)] });
    const { result } = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
    await waitFor(() => expect(result.current.settled).toBe(true));
    const roots = result.current.standaloneRoots;
    const pending = pendingMessages();
    request.mockReturnValueOnce(pending.promise);
    act(() => room.resetLiveTimeline('new-live-edge', null));
    expect(result.current.loading).toBe(true);
    expect(result.current.standaloneRoots).toBe(roots);
    await waitFor(() => expect(request.mock.lastCall?.[1]).toBe('new-live-edge'));
    pending.resolve({ start: 'new-live-edge', chunk: [text('$between', 30)] });
    await waitFor(() => expect(result.current.settled).toBe(true));
    expect(result.current.standaloneRoots.map((event) => event.getId())).toEqual([
      '$between',
      '$old',
    ]);
    expect((await loadLatestCachedRoomEvents(sessionId, roomId, 10)).events).toEqual([]);
  } finally {
    engine.stop();
  }
});

it.each(['error', 'space'] as const)(
  'resumes filtered discovery from committed offline history after %s',
  async (status) => {
    const { mx, room, request, wrapWithOffline, commit } = setup();
    const control = createOffline(mx, commit);
    const offline = control.controller;
    const wrapper = wrapWithOffline(offline);
    const { promise: held, resolve: release } = deferred<void>();
    const evict = cacheDb.runCacheEvictionIfOverBudget;
    // Hold the next admission until Compact has read the committed page and deferred.
    vi.spyOn(cacheDb, 'runCacheEvictionIfOverBudget')
      .mockImplementationOnce(evict)
      .mockImplementationOnce(async (id) => {
        await held;
        return evict(id);
      });
    request.mockResolvedValueOnce({
      start: 'live-edge',
      end: 'recovered-edge',
      chunk: [text('$recovered', 100)],
    });
    if (status === 'error') request.mockRejectedValueOnce(new Error('history request failed'));
    request.mockResolvedValueOnce({ start: 'recovered-edge', chunk: [text('$older', 90)] });
    control.start();
    try {
      offline.download(roomId);
      const { result } = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
      await waitFor(() => expect(result.current.standaloneRoots).toHaveLength(1));
      expect(result.current.loading).toBe(true);
      expect(request).toHaveBeenCalledOnce();
      if (status === 'space') {
        await evict(sessionId);
        cacheDb.__setCacheStoreByteBudgetForTests(1);
      }
      release();
      await waitFor(() => expect(result.current.settled).toBe(true));
      expect(getRoomStandaloneRootsStatus(room)).toBe('complete');
      expect(offline.getSnapshot(roomId)).toMatchObject({ status, downloading: true });
      expect(result.current.standaloneRoots.map((event) => event.getId())).toEqual([
        '$recovered',
        '$older',
      ]);
      expect(request.mock.lastCall?.[1]).toBe('recovered-edge');
      expect(request.mock.lastCall?.[4]?.getDefinition()).toEqual({
        room: { timeline: { types: ['m.room.message', 'm.room.encrypted'] } },
      });
    } finally {
      control.stop();
      release();
      cacheDb.__setCacheStoreByteBudgetForTests(undefined);
    }
  }
);

it('retries an aborted cache read under the new mount', async () => {
  const { room, wrapper, request } = setup();
  await saveRoomEventsToCache(sessionId, roomId, [text('$cached', 100)], null);
  const original = IDBIndex.prototype.openCursor;
  const opened = new Promise<void>((resolve) => {
    vi.spyOn(IDBIndex.prototype, 'openCursor').mockImplementationOnce(function (
      this: IDBIndex,
      ...args
    ) {
      const request = original.apply(this, args);
      resolve();
      return request;
    });
  });
  const first = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  await opened;
  first.unmount();
  const second = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  await waitFor(() =>
    expect(second.result.current.standaloneRoots.map((event) => event.getId())).toEqual(['$cached'])
  );
  expect(request).not.toHaveBeenCalled();
});

it('automatically retries a transient history failure at the same cursor while mounted', async () => {
  const { room, wrapper, request } = setup();
  room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
  request
    .mockResolvedValueOnce({ start: 'edge', end: 'resume', chunk: [text('$first', 100)] })
    .mockRejectedValueOnce(Object.assign(new Error('503'), { httpStatus: 503 }))
    .mockResolvedValueOnce({ start: 'resume', chunk: [text('$last', 90)] });
  const { result } = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  await waitFor(() =>
    expect(result.current.standaloneRoots.map((event) => event.getId())).toEqual([
      '$first',
      '$last',
    ])
  );
  expect(request.mock.calls.map(([, from]) => from)).toEqual(['edge', 'resume', 'resume']);
  expect(getRoomStandaloneRootsStatus(room)).toBe('complete');
});

it('shows cached roots during an offline retry and completes on reconnect', async () => {
  const { mx, room, wrapper, request } = setup();
  const syncState = vi.spyOn(mx, 'getSyncState').mockReturnValue(SyncState.Error);
  room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
  await saveRoomEventsToCache(sessionId, roomId, [text('$cached', 100)], 'edge');
  request.mockRejectedValue(new ConnectionError('offline'));

  const { result } = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  await waitFor(() => expect(result.current.settled).toBe(true));
  expect(getRoomStandaloneRootsStatus(room)).toBe('error');
  expect(result.current.standaloneRoots.map((event) => event.getId())).toEqual(['$cached']);
  act(() => {
    window.dispatchEvent(new Event('online'));
  });
  expect(request).toHaveBeenCalledTimes(1);

  request.mockResolvedValue({ start: 'edge', chunk: [text('$discovered', 90)] });
  syncState.mockReturnValue(SyncState.Syncing);
  act(() => {
    mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Error);
  });
  await waitFor(() => expect(getRoomStandaloneRootsStatus(room)).toBe('complete'));
  expect(result.current.standaloneRoots.map((event) => event.getId())).toEqual([
    '$cached',
    '$discovered',
  ]);
  expect(request.mock.calls.map(([, from]) => from)).toEqual(['edge', 'edge']);
});

it('settles a non-transient history failure and resumes the cursor on reopen', async () => {
  const { room, wrapper, request } = setup();
  room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
  request
    .mockResolvedValueOnce({ start: 'edge', end: 'resume', chunk: [text('$first', 100)] })
    .mockRejectedValueOnce(new Error('history request failed'));
  const first = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  await waitFor(() => expect(first.result.current.settled).toBe(true));
  expect(getRoomStandaloneRootsStatus(room)).toBe('error');
  expect(first.result.current.hasMore).toBe(true);
  expect(request.mock.calls.map(([, from]) => from)).toEqual(['edge', 'resume']);
  first.unmount();
  request.mockResolvedValueOnce({ start: 'resume', chunk: [text('$last', 90)] });
  const second = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  await waitFor(() =>
    expect(second.result.current.standaloneRoots.map((event) => event.getId())).toEqual([
      '$first',
      '$last',
    ])
  );
  expect(request.mock.calls.map(([, from]) => from)).toEqual(['edge', 'resume', 'resume']);
  expect(getRoomStandaloneRootsStatus(room)).toBe('complete');
});

it('retries load more after a failure and completes when the current token repeats', async () => {
  const { room, wrapper, request } = setup();
  room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
  request
    .mockResolvedValueOnce({ start: 'edge', end: 'resume', chunk: [text('$first', 100)] })
    .mockRejectedValueOnce(new Error('history request failed'))
    .mockResolvedValueOnce({ start: 'resume', end: 'resume', chunk: [text('$last', 90)] });
  const { result } = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  await waitFor(() => expect(result.current.hasMore).toBe(true));
  expect(getRoomStandaloneRootsStatus(room)).toBe('error');
  await act(async () => {
    await result.current.loadMore();
  });
  expect(result.current.standaloneRoots.map((event) => event.getId())).toEqual(['$first', '$last']);
  expect(request.mock.calls.map(([, from]) => from)).toEqual(['edge', 'resume', 'resume']);
  expect(result.current.hasMore).toBe(false);
  expect(getRoomStandaloneRootsStatus(room)).toBe('complete');
});

it('shares the first scan and queues more without stealing it from another consumer', async () => {
  const { room, options, request } = setup();
  const initial = pendingMessages();
  const first = new AbortController();
  room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
  await saveRoomEventsToCache(sessionId, roomId, messages(MAX_STANDALONE_ROOTS - 1), 'edge');
  request.mockReturnValueOnce(initial.promise).mockResolvedValueOnce({
    start: 'older',
    chunk: [text('$older', 50)],
  });
  const scan = loadRoomStandaloneRoots({ ...options, signal: first.signal });
  await waitFor(() => expect(request).toHaveBeenCalledOnce());
  const more = loadRoomStandaloneRoots(options, true);
  first.abort();
  initial.resolve({ start: 'edge', end: 'older', chunk: [text('$middle', 100)] });
  await Promise.all([scan, more]);
  expect(request.mock.calls.map(([, from]) => from)).toEqual(['edge', 'older']);
  expect(getRoomStandaloneRootsStatus(room)).toBe('complete');
  expect(getRoomStandaloneRoots(room).at(-1)?.getId()).toBe('$older');
});

it('does not let a reader error interrupt an offline recovery commit or other readers', async () => {
  const { mx, room, request } = setup();
  const engine = startSyncEngine(mx, room);
  const healthyReader = vi.fn<Parameters<typeof engine.subscribeRoomRecovery>[1]>();
  try {
    engine.subscribeRoomRecovery(roomId, () => {
      throw new Error('Broken reader');
    });
    engine.subscribeRoomRecovery(roomId, healthyReader);
    request.mockResolvedValue({ start: '', chunk: [text('$recovered', 100)] });
    engine.offline.download(roomId);
    await waitFor(() => expect(engine.offline.getSnapshot(roomId).historyExhausted).toBe(true));
    expect(healthyReader.mock.calls.some(([events]) => events?.[0]?.getId() === '$recovered')).toBe(
      true
    );
    expect(await cacheDb.loadCachedRoomEvent(engine.sessionId, roomId, '$recovered')).toBeDefined();
  } finally {
    engine.stop();
    await cacheDb.deleteCacheStoreDb(engine.sessionId);
  }
});
