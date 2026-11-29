import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearRoomCachedContent,
  deleteCacheStoreDb,
  loadLatestCachedThreadEvents,
  loadLatestCachedThreadEventsBatch,
  openCacheStore,
  saveThreadEventsToCache,
  saveThreadEventsToCacheCommitted,
  EVENTS_STORE,
  ROOM_LEDGER_STORE,
} from '../index';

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

  it('loads several thread tails through one readonly transaction', async () => {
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

    const pages = await loadLatestCachedThreadEventsBatch(
      SESSION_ID,
      ROOM_ID,
      ['$thread-a', '$thread-b'],
      32
    );

    expect(transactionSpy).toHaveBeenCalledTimes(1);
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
