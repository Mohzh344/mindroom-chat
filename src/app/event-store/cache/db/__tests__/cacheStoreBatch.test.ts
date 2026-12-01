import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildMetaKey,
  captureCacheStoreWriteLease,
  clearRoomCachedContent,
  deleteCacheStoreDb,
  deleteRoomEventsFromCache,
  deleteThreadEventFromCacheByEventId,
  deleteThreadEventsFromCache,
  loadCachedEventsAcrossRoomScopes,
  loadCachedThreadRootsByIds,
  loadCachedThreadRootsForRoom,
  loadLatestCachedRoomEvents,
  loadLatestCachedThreadEvents,
  loadLatestCachedThreadEventsBatch,
  openCacheStore,
  readLedgerSnapshot,
  revokeRoomCacheStoreWrites,
  saveRoomChunkToCacheCommitted,
  saveRoomEventsToCacheCommitted,
  saveThreadEventsToCache,
  saveThreadEventsToCacheCommitted,
  EVENTS_STORE,
  META_STORE,
  ROOM_LEDGER_STORE,
} from '../index';
import { PAGE_SIZE } from '../cacheStoreEvents';
import { OFFLINE_SCOPE, readRoomOfflineProgress } from '../cacheStoreMeta';
import { subscribeThreadCacheChanges } from '../../threadCacheChanges';

const SESSION_ID = 'cache-batch-session';
const ROOM_ID = '!room:example.org';

const rawEvent = (eventId: string, ts: number) => ({
  event_id: eventId,
  origin_server_ts: ts,
  sender: '@alice:example.org',
  type: 'm.room.message',
  content: { body: eventId },
});

describe('loadLatestCachedThreadEventsBatch', () => {
  afterEach(async () => {
    await deleteCacheStoreDb(SESSION_ID);
    vi.restoreAllMocks();
  });

  it('serializes tail chunks with root scans and lets a queued meta write through', async () => {
    const db = (await openCacheStore(SESSION_ID))!;
    const transaction = db.transaction.bind(db);
    const reads: string[] = [];
    const rootEvent = rawEvent('$c', 1);
    const spy = vi.spyOn(db, 'transaction').mockImplementation((stores, mode, options) => {
      const tx = transaction(stores, mode, options);
      if (
        mode !== 'readonly' ||
        typeof stores === 'string' ||
        !Array.from(stores).includes(META_STORE)
      )
        return tx;
      reads.push('open');
      tx.addEventListener('complete', () => reads.push('complete'));
      if (reads.length === 1) {
        const write = transaction(META_STORE, 'readwrite');
        write.objectStore(META_STORE).put({
          metaKey: buildMetaKey(ROOM_ID, '$c'),
          roomId: ROOM_ID,
          scope: '$c',
          rootEvent,
        });
      }
      return tx;
    });
    const [pages, roots, requested] = await Promise.all([
      loadLatestCachedThreadEventsBatch(SESSION_ID, ROOM_ID, ['$a', '$b', '$c', '$a'], 200),
      loadCachedThreadRootsForRoom(SESSION_ID, ROOM_ID),
      loadCachedThreadRootsByIds(SESSION_ID, ROOM_ID, ['$c']),
    ]);
    expect(spy).toHaveBeenCalledTimes(5); // Three tail chunks, one scan, one lookup.
    expect(reads).toEqual(Array.from({ length: 5 }, () => ['open', 'complete']).flat());
    expect([...pages.keys()]).toEqual(['$a', '$b', '$c']);
    expect(pages.get('$c')?.rootEvent).toEqual(rootEvent);
    expect(roots).toEqual([{ rootEvent }]);
    expect(requested).toEqual([{ rootEvent }]);
  });

  it.each([
    [32, [4, 1]],
    [40, [3, 2]],
  ])('bounds tail transactions at a limit of %i events per thread', async (limit, chunks) => {
    await saveThreadEventsToCache(
      SESSION_ID,
      ROOM_ID,
      '$thread-a',
      [rawEvent('$a1', 10), rawEvent('$a2', 20)],
      rawEvent('$thread-a', 1)
    );
    await saveThreadEventsToCache(
      SESSION_ID,
      ROOM_ID,
      '$thread-b',
      [rawEvent('$b1', 30)],
      rawEvent('$thread-b', 2)
    );
    const db = await openCacheStore(SESSION_ID);
    const transactionSpy = vi.spyOn(db!, 'transaction');
    const cursors = vi.spyOn(IDBIndex.prototype, 'openCursor');

    const pages = await loadLatestCachedThreadEventsBatch(
      SESSION_ID,
      ROOM_ID,
      ['$thread-a', '$thread-b', '$missing-1', '$missing-2', '$missing-3'],
      limit
    );

    expect(
      transactionSpy.mock.results.map(
        ({ value: tx }) =>
          cursors.mock.contexts.filter(
            (index) => (index as IDBIndex).objectStore.transaction === tx
          ).length
      )
    ).toEqual(chunks);
    expect(pages.get('$thread-a')?.events.map((event) => event.event_id)).toEqual(['$a1', '$a2']);
    expect(pages.get('$thread-b')?.events.map((event) => event.event_id)).toEqual(['$b1']);
  });
});

const save = (thread: string, event: string, ts: number, room = ROOM_ID) =>
  saveThreadEventsToCacheCommitted(SESSION_ID, room, thread, [rawEvent(event, ts)]);

const traceWrites = async () => {
  const db = (await openCacheStore(SESSION_ID))!;
  const original = db.transaction.bind(db);
  const order: string[] = [];
  let open = 0;
  let peak = 0;
  let opened!: () => void;
  const firstWrite = new Promise<void>((resolve) => {
    opened = resolve;
  });
  vi.spyOn(db, 'transaction').mockImplementation((stores, mode, options) => {
    const tx = original(stores, mode, options);
    const includesEvents =
      typeof stores === 'string' ? stores === EVENTS_STORE : [...stores].includes(EVENTS_STORE);
    if (!includesEvents) return tx;
    if (mode === 'readwrite') {
      order.push('write:open');
      peak = Math.max(peak, ++open);
      opened();
    } else order.push('read:open');
    tx.addEventListener('complete', () => {
      order.push(mode === 'readwrite' ? 'write:complete' : 'read:complete');
      if (mode === 'readwrite') open -= 1;
    });
    return tx;
  });
  return { firstWrite, order, peak: () => peak };
};

describe('saveThreadEventsToCacheCommitted', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await deleteCacheStoreDb(SESSION_ID);
  });

  it('coalesces a page into one transaction with one baseline and ordered duplicate-thread updates', async () => {
    const trace = await traceWrites();
    const gets = vi.spyOn(IDBObjectStore.prototype, 'get');
    const reply = rawEvent('$reply', 2);
    const root = rawEvent('$root', 0);
    const first = saveThreadEventsToCacheCommitted(
      SESSION_ID,
      ROOM_ID,
      '$root',
      [reply],
      root,
      'first-token',
      undefined,
      true,
      2
    );
    const second = save('$other-root', '$other-reply', 3);
    const third = saveThreadEventsToCacheCommitted(
      SESSION_ID,
      ROOM_ID,
      '$root',
      [reply, rawEvent('$earlier', 1)],
      undefined,
      'earlier-token',
      true
    );
    expect(await Promise.all([first, second, third])).toEqual([true, true, true]);
    expect(trace.order).toEqual(['write:open', 'write:complete']);
    expect(
      gets.mock.contexts.filter((store) => (store as IDBObjectStore).name === ROOM_LEDGER_STORE)
    ).toHaveLength(1);
    const page = await loadLatestCachedThreadEvents(SESSION_ID, ROOM_ID, '$root', 5);
    expect(page).toMatchObject({
      rootEvent: root,
      events: [rawEvent('$earlier', 1), reply],
      beforeToken: 'earlier-token',
      snapshotComplete: true,
      tailLoaded: true,
      expectedReplyCount: 2,
    });
    expect((await loadLatestCachedThreadEvents(SESSION_ID, ROOM_ID, '$root', 1)).beforeToken).toBe(
      'first-token'
    );
  });

  it('keeps waiting rooms out of IDB so an interactive read goes before them', async () => {
    const trace = await traceWrites();
    const initial = save('$root', '$reply', 1);
    await trace.firstWrite;
    const waiting = save('$root-b', '$r2', 2, '!second:example.org');
    const read = loadLatestCachedThreadEvents(SESSION_ID, ROOM_ID, '$root', 10);
    expect((await read).events.map(({ event_id }) => event_id)).toEqual(['$reply']);
    expect(await Promise.all([initial, waiting])).toEqual([true, true]);
    expect(trace.peak()).toBe(1);
    expect(trace.order).toEqual([
      'write:open',
      'read:open',
      'write:complete',
      'write:open',
      'read:complete',
      'write:complete',
    ]);
  });

  it('seals each page while busy instead of growing one long transaction', async () => {
    const trace = await traceWrites();
    const active = save('$initial', '$reply', 1);
    await trace.firstWrite;
    const pageOne = [save('$thread-a', '$a', 2), save('$thread-b', '$b', 3)];
    await Promise.resolve();
    const pageTwo = [save('$thread-c', '$c', 4), save('$thread-d', '$d', 5)];
    expect(await Promise.all([active, ...pageOne, ...pageTwo])).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(trace.order).toEqual([
      'write:open',
      'write:complete',
      'write:open',
      'write:complete',
      'write:open',
      'write:complete',
    ]);
  });

  it('settles revoked queued entries without dropping fresh entries for the same or another room', async () => {
    const trace = await traceWrites();
    const otherRoom = '!second:example.org';
    const initial = save('$active', '$initial', 1, otherRoom);
    await trace.firstWrite;
    const revoked = save('$root', '$revoked', 2);
    const clear = clearRoomCachedContent(SESSION_ID, ROOM_ID);
    const retained = save('$root', '$retained', 3);
    const unrelated = save('$other', '$unrelated', 4, otherRoom);
    expect(await Promise.all([initial, revoked, retained, unrelated])).toEqual([
      true,
      false,
      true,
      true,
    ]);
    await clear;
    expect(
      (await loadLatestCachedThreadEvents(SESSION_ID, ROOM_ID, '$root', 10)).events.map(
        ({ event_id }) => event_id
      )
    ).toEqual(['$retained']);
  });

  it('settles an active and a queued write across database deletion, then accepts a fresh one', async () => {
    const trace = await traceWrites();
    const active = save('$root', '$active', 1);
    await trace.firstWrite;
    const queued = save('$root', '$queued', 2);
    const deleted = deleteCacheStoreDb(SESSION_ID);
    expect(await Promise.all([active, queued])).toEqual([false, false]);
    await deleted;
    expect(await save('$root', '$fresh', 3)).toBe(true);
    const page = await loadLatestCachedThreadEvents(SESSION_ID, ROOM_ID, '$root', 5);
    expect(page.events.map(({ event_id }) => event_id)).toEqual(['$fresh']);
  });
});

describe('room delete batching', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await deleteCacheStoreDb(SESSION_ID);
  });

  it('shares a transaction and baseline for overlapping scoped and by-event deletes', async () => {
    const kept = rawEvent('$kept', 2);
    await saveRoomEventsToCacheCommitted(SESSION_ID, ROOM_ID, [rawEvent('$shared', 1), kept]);
    await save('$root', '$shared', 1);
    const db = (await openCacheStore(SESSION_ID))!;
    const transactions = vi.spyOn(db, 'transaction');
    const gets = vi.spyOn(IDBObjectStore.prototype, 'get');
    const [, , scopes, otherScopes] = await Promise.all([
      deleteRoomEventsFromCache(SESSION_ID, ROOM_ID, ['$shared']),
      deleteThreadEventsFromCache(SESSION_ID, ROOM_ID, '$root', ['$shared']),
      deleteThreadEventFromCacheByEventId(SESSION_ID, ROOM_ID, '$shared'),
      deleteThreadEventFromCacheByEventId(SESSION_ID, ROOM_ID, '$shared'),
    ]);
    expect(transactions.mock.calls).toEqual([[[EVENTS_STORE, ROOM_LEDGER_STORE], 'readwrite']]);
    expect(
      gets.mock.contexts.filter((store) => (store as IDBObjectStore).name === ROOM_LEDGER_STORE)
    ).toHaveLength(1);
    expect(scopes).toEqual(['$root']);
    expect(otherScopes).toEqual(scopes);
    expect(otherScopes).not.toBe(scopes);
    expect(await readLedgerSnapshot(db)).toMatchObject([{ eventCount: 1 }]);
    expect(await loadCachedEventsAcrossRoomScopes(SESSION_ID, ROOM_ID, ['$shared'])).toEqual(
      new Map()
    );
  });

  it('queues deletes ahead of a following room save', async () => {
    const event = rawEvent('$restored', 1);
    const trace = await traceWrites();
    const deleted = deleteRoomEventsFromCache(SESSION_ID, ROOM_ID, [event.event_id]);
    const saved = saveRoomEventsToCacheCommitted(SESSION_ID, ROOM_ID, [event]);
    expect(await Promise.all([deleted, saved])).toEqual([undefined, true]);
    expect(trace.order).toEqual(['write:open', 'write:complete', 'write:open', 'write:complete']);
    expect((await loadLatestCachedRoomEvents(SESSION_ID, ROOM_ID, 10)).events).toEqual([event]);
  });

  it('settles revoked and empty deletes without opening the database', async () => {
    const open = vi.spyOn(indexedDB, 'open');
    await deleteRoomEventsFromCache(SESSION_ID, ROOM_ID, []);
    const scoped = deleteRoomEventsFromCache(SESSION_ID, ROOM_ID, ['$old']);
    const byEventId = deleteThreadEventFromCacheByEventId(SESSION_ID, ROOM_ID, '$old');
    await deleteCacheStoreDb(SESSION_ID);
    expect(await Promise.all([scoped, byEventId])).toEqual([undefined, []]);
    expect(open).not.toHaveBeenCalled();
  });
});

describe('room chunk batching', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await deleteCacheStoreDb(SESSION_ID);
  });

  it('deduplicates cross-scope lookups and merges revisions while hiding foreign roots', async () => {
    const open = vi.spyOn(indexedDB, 'open');
    expect(await loadCachedEventsAcrossRoomScopes(SESSION_ID, ROOM_ID, [])).toEqual(new Map());
    expect(open).not.toHaveBeenCalled();
    const root = rawEvent('$root', 1);
    const edit = {
      ...rawEvent('$edit', 2),
      content: { 'm.relates_to': { rel_type: 'm.replace', event_id: '$root' } },
    };
    const revised = { ...root, unsigned: { 'm.relations': { 'm.replace': edit } } };
    const hidden = rawEvent('$hidden', 3);
    const reply = rawEvent('$reply', 4);
    const metaOnly = rawEvent('$meta-only', 5);
    const roomEvents = Array.from({ length: PAGE_SIZE }, (_, i) => rawEvent(`$event-${i}`, i + 6));
    await saveRoomEventsToCacheCommitted(SESSION_ID, ROOM_ID, [revised, hidden, ...roomEvents]);
    await Promise.all([
      saveThreadEventsToCacheCommitted(SESSION_ID, ROOM_ID, '$root', [reply], root),
      saveThreadEventsToCacheCommitted(SESSION_ID, ROOM_ID, '$meta-only', [], metaOnly),
    ]);
    const db = (await openCacheStore(SESSION_ID))!;
    const seed = db.transaction(META_STORE, 'readwrite');
    seed.objectStore(META_STORE).put({
      metaKey: buildMetaKey(ROOM_ID, '$hidden'),
      rootEvent: { ...hidden, room_id: '!other:example.org' },
    });
    await new Promise<void>((resolve) => seed.addEventListener('complete', () => resolve()));
    const transactions = vi.spyOn(db, 'transaction');
    const gets = vi.spyOn(IDBIndex.prototype, 'getAll');
    const ids = ['$reply', '$root', '$meta-only', '$hidden', '$missing'];

    const loaded = await loadCachedEventsAcrossRoomScopes(SESSION_ID, ROOM_ID, [...ids, '$root']);

    expect(transactions.mock.calls).toEqual([[[EVENTS_STORE, META_STORE], 'readonly']]);
    expect(gets.mock.calls).toEqual(ids.map((id) => [[ROOM_ID, id]]));
    expect(loaded).toEqual(
      new Map([
        ['$reply', reply],
        ['$root', revised],
        ['$meta-only', metaOnly],
      ])
    );
    transactions.mockClear();
    const paged = await loadCachedEventsAcrossRoomScopes(SESSION_ID, ROOM_ID, [
      ...roomEvents.map(({ event_id }) => event_id),
      ...ids,
    ]);
    expect(transactions.mock.calls).toEqual(
      Array.from({ length: 2 }, () => [[EVENTS_STORE, META_STORE], 'readonly'])
    );
    expect(paged).toEqual(
      new Map([...roomEvents.map((event) => [event.event_id, event] as const), ...loaded])
    );
  });

  const saveChunk = () =>
    saveRoomChunkToCacheCommitted({
      sessionId: SESSION_ID,
      roomId: ROOM_ID,
      writeLease: captureCacheStoreWriteLease(SESSION_ID, ROOM_ID),
      roomSave: { rawEvents: [rawEvent('$room-event', 1)], beforeTokenForEarliest: 'room-token' },
      threadSaves: ['$a', '$b'].map((threadId) => ({
        threadId,
        rootEvent: rawEvent(threadId, 1),
        rawEvents: [rawEvent(`${threadId}-reply`, 2)],
        beforeTokenForEarliest: `${threadId}-token`,
        tailLoaded: true,
      })),
      offlineProgressPatch: { opened: true, nextToken: 'chunk-token', savedEvents: 3 },
    });

  it('commits room, thread and progress metadata with one write and one ledger baseline', async () => {
    const trace = await traceWrites();
    const gets = vi.spyOn(IDBObjectStore.prototype, 'get');
    const notified = vi.fn();
    const stop = subscribeThreadCacheChanges(SESSION_ID, ROOM_ID, notified);
    try {
      expect(await saveChunk()).toBe(true);
    } finally {
      stop();
    }
    expect(trace.order).toEqual(['write:open', 'write:complete']);
    expect(
      gets.mock.contexts.filter((store) => (store as IDBObjectStore).name === ROOM_LEDGER_STORE)
    ).toHaveLength(1);
    expect(notified.mock.calls.map(([threadId]) => threadId).sort()).toEqual(['$a', '$b']);
    expect(await loadLatestCachedRoomEvents(SESSION_ID, ROOM_ID, 10)).toMatchObject({
      events: [rawEvent('$room-event', 1)],
      beforeToken: 'room-token',
    });
    const pages = await loadLatestCachedThreadEventsBatch(SESSION_ID, ROOM_ID, ['$a', '$b'], 10);
    for (const threadId of ['$a', '$b']) {
      expect(pages.get(threadId)).toMatchObject({
        rootEvent: rawEvent(threadId, 1),
        events: [rawEvent(`${threadId}-reply`, 2)],
        beforeToken: `${threadId}-token`,
        tailLoaded: true,
      });
    }
    expect(await readRoomOfflineProgress(SESSION_ID, ROOM_ID)).toEqual({
      opened: true,
      nextToken: 'chunk-token',
      savedEvents: 3,
    });
  });

  it('lets a foreground read go between a room write and waiting chunk and thread writes', async () => {
    const trace = await traceWrites();
    const initial = saveRoomEventsToCacheCommitted(SESSION_ID, ROOM_ID, [rawEvent('$first', 0)]);
    await trace.firstWrite;
    const chunk = saveChunk();
    const thread = save('$last-thread', '$last-reply', 3);
    const read = await loadLatestCachedRoomEvents(SESSION_ID, ROOM_ID, 10);
    expect(read.events.map(({ event_id }) => event_id)).toEqual(['$first']);
    expect(await Promise.all([initial, chunk, thread])).toEqual([true, true, true]);
    expect(trace.peak()).toBe(1);
    expect(trace.order.filter((status) => status.endsWith(':complete'))).toEqual([
      'write:complete',
      'read:complete',
      'write:complete',
      'write:complete',
    ]);
  });

  it('rolls back every scope if the lease is revoked before writing the progress row', async () => {
    const get = IDBObjectStore.prototype.get;
    const spy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
      this: IDBObjectStore,
      key
    ) {
      const request = get.call(this, key);
      if (this.name === META_STORE && key === buildMetaKey(ROOM_ID, OFFLINE_SCOPE)) {
        request.addEventListener('success', () => revokeRoomCacheStoreWrites(SESSION_ID, ROOM_ID));
      }
      return request;
    });
    expect(await saveChunk()).toBe(false);
    spy.mockRestore();
    expect((await loadLatestCachedRoomEvents(SESSION_ID, ROOM_ID, 10)).events).toEqual([]);
    expect((await loadLatestCachedThreadEvents(SESSION_ID, ROOM_ID, '$a', 10)).events).toEqual([]);
    expect(await readRoomOfflineProgress(SESSION_ID, ROOM_ID)).toEqual({});
  });
});
