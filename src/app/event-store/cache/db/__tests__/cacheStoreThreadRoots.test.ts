import 'fake-indexeddb/auto';
import type { IEvent } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  loadCachedThreadEvent,
  loadCachedThreadRootsByIds,
  loadCachedThreadRootsForRoom,
  loadLatestCachedThreadEvents,
  loadLatestCachedThreadEventsBatch,
  loadLatestCachedRoomEvents,
  loadCachedRoomEvent,
  saveRoomEventsToCache,
  deleteCacheStoreDb,
  resetCacheStoreForTesting,
  saveThreadEventsToCache,
} from '..';
import { loadCachedEventAcrossRoomScopes, loadRoomOfflineEventBatch } from '../cacheStoreEvents';
import { openCacheStore } from '../cacheStoreDb';
import {
  EVENTS_BY_ROOM_EVENT_INDEX,
  EVENTS_BY_SCOPE_TS_INDEX,
  EVENTS_STORE,
  META_STORE,
  buildEventCacheKey,
  buildMetaKey,
  type CachedMetaRecord,
} from '../cacheStoreSchema';
import { putLegacyRows } from './legacyRows';

// A root's thread summary is the server's word at the moment the page read it. A thread list read
// while an agent streams keeps the reply's placeholder in it; the page then saves the reply's
// finishing edit and the thread's title notice with the thread's events, but nothing rewrites the
// saved root. A reload restored the old summary, so the card streamed again (and asked the server
// about it) although the page held the finished reply.

const SESSION_ID = 'thread-roots-session';
const ROOM_ID = '!load:example.org';
const ROOT_ID = '$root';
const REPLY_ID = '$reply';
const PERSON = '@person:example.org';
const AGENT = '@mindroom_planner:example.org';

const inThread = { 'm.relates_to': { rel_type: 'm.thread', event_id: ROOT_ID } };

const reply = (status: string, edit?: Partial<IEvent>): Partial<IEvent> => ({
  event_id: REPLY_ID,
  room_id: ROOM_ID,
  sender: AGENT,
  type: 'm.room.message',
  origin_server_ts: 2_000,
  content: {
    msgtype: 'm.text',
    body: 'Thinking...',
    'io.mindroom.stream_status': status,
    ...inThread,
  },
  unsigned: edit ? { 'm.relations': { 'm.replace': edit } } : {},
});

const edit = (eventId: string, status: string, ts: number): Partial<IEvent> => ({
  event_id: eventId,
  room_id: ROOM_ID,
  sender: AGENT,
  type: 'm.room.message',
  origin_server_ts: ts,
  content: {
    msgtype: 'm.text',
    body: `* ${status} text`,
    'io.mindroom.stream_status': status,
    'm.new_content': {
      msgtype: 'm.text',
      body: `${status} text`,
      'io.mindroom.stream_status': status,
    },
    'm.relates_to': { rel_type: 'm.replace', event_id: REPLY_ID },
  },
});

const notice = (eventId: string, ts: number): Partial<IEvent> => ({
  event_id: eventId,
  room_id: ROOM_ID,
  sender: AGENT,
  type: 'm.room.message',
  origin_server_ts: ts,
  content: { msgtype: 'm.notice', body: 'Release notes', ...inThread },
});

const root = (latest: Partial<IEvent>, count: number): Partial<IEvent> => ({
  event_id: ROOT_ID,
  room_id: ROOM_ID,
  sender: PERSON,
  type: 'm.room.message',
  origin_server_ts: 1_000,
  content: { msgtype: 'm.text', body: 'Which fixes go into the release notes?' },
  unsigned: {
    'm.relations': {
      'm.thread': { latest_event: latest, count, current_user_participated: true },
    },
  },
});

const summaryOf = async () => {
  const roots = await loadCachedThreadRootsForRoom(SESSION_ID, ROOM_ID);
  expect(roots).toHaveLength(1);
  return roots[0]?.rootEvent.unsigned?.['m.relations']?.['m.thread'] as
    | { latest_event: Partial<IEvent>; count: number; current_user_participated: boolean }
    | undefined;
};

const statusOf = (event: Partial<IEvent> | undefined) => {
  const replacement = event?.unsigned?.['m.relations']?.['m.replace'] as
    Partial<IEvent> | undefined;
  const newContent = replacement?.content?.['m.new_content'] as Record<string, unknown> | undefined;
  return newContent?.['io.mindroom.stream_status'] ?? event?.content?.['io.mindroom.stream_status'];
};

const save = (events: Partial<IEvent>[], rootEvent?: Partial<IEvent>) =>
  saveThreadEventsToCache(SESSION_ID, ROOM_ID, ROOT_ID, events, rootEvent);

describe('cached thread roots', () => {
  beforeEach(async () => {
    resetCacheStoreForTesting();
    await deleteCacheStoreDb(SESSION_ID);
  });
  afterEach(async () => {
    await deleteCacheStoreDb(SESSION_ID);
    resetCacheStoreForTesting();
  });

  it('pages only thread keys, shares an in-flight scan, and lets a write reach a later page', async () => {
    const ids = Array.from({ length: 17 }, (_, i) => `$thread-${String(i).padStart(2, '0')}`);
    const plainRoot = (event_id: string) => ({
      ...root(reply('pending'), 1),
      event_id,
      unsigned: {},
    });
    const newest = {
      ...notice('$new-reply', 5_000),
      content: { 'm.relates_to': { rel_type: 'm.thread', event_id: ids.at(-1) } },
    };
    await putLegacyRows(SESSION_ID, ROOM_ID, {
      roots: ['', ...ids, '%', '_legacy'].map((scope) => ({ scope, rootEvent: plainRoot(scope) })),
    });
    const getAll = IDBObjectStore.prototype.getAll;
    let pages = 0;
    let finishWrite!: () => void;
    let failWrite!: (error: unknown) => void;
    const written = new Promise<void>((resolve, reject) => {
      finishWrite = resolve;
      failWrite = reject;
    });
    const scan = vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementation(function (
      this: IDBObjectStore,
      range,
      count
    ) {
      if (this.name === META_STORE && ++pages === 1) {
        this.transaction.addEventListener('complete', () => {
          // Another task queues a write after this page but before the next one begins.
          setTimeout(() => {
            void putLegacyRows(SESSION_ID, ROOM_ID, {
              events: [{ scope: ids.at(-1)!, rawEvent: newest }],
            }).then(finishWrite, failWrite);
          }, 0);
        });
      }
      return getAll.call(this, range, count);
    });
    try {
      const first = loadCachedThreadRootsForRoom(SESSION_ID, ROOM_ID);
      expect(loadCachedThreadRootsForRoom(SESSION_ID, ROOM_ID)).toBe(first);
      const [roots] = await Promise.all([first, written]);
      expect(roots).toEqual(
        ids.map((id) => ({
          rootEvent: plainRoot(id),
          ...(id === ids.at(-1) ? { latestReply: newest } : {}),
        }))
      );
      expect(
        scan.mock.calls.map(([range, count]) => {
          const keyRange = range as IDBKeyRange;
          return [keyRange.lower, keyRange.lowerOpen, keyRange.upper, keyRange.upperOpen, count];
        })
      ).toEqual([
        [buildMetaKey(ROOM_ID, '$'), false, buildMetaKey(ROOM_ID, '%'), true, 8],
        [buildMetaKey(ROOM_ID, ids[7]!), true, buildMetaKey(ROOM_ID, '%'), true, 8],
        [buildMetaKey(ROOM_ID, ids[15]!), true, buildMetaKey(ROOM_ID, '%'), true, 8],
      ]);
      const fresh = loadCachedThreadRootsForRoom(SESSION_ID, ROOM_ID);
      expect(fresh).not.toBe(first);
      expect(await fresh).toEqual(roots);
    } finally {
      scan.mockRestore();
    }
  });

  it('opens at most eight requested-root cursors and yields to a meta write', async () => {
    const ids = Array.from({ length: 9 }, (_, i) => `$thread-${i}`);
    const roots = ids.map((scope) => ({
      scope,
      rootEvent: { ...root(reply('pending'), 1), event_id: scope },
    }));
    const last = roots[8]!;
    const updated = { ...last.rootEvent, content: { body: 'Updated root' } };
    await putLegacyRows(SESSION_ID, ROOM_ID, { roots });
    const db = (await openCacheStore(SESSION_ID))!;
    const transaction = db.transaction.bind(db);
    let written: Promise<void> | undefined;
    const reads: IDBTransaction[] = [];
    const cursors = vi.spyOn(IDBIndex.prototype, 'openCursor');
    const spy = vi.spyOn(db, 'transaction').mockImplementation((stores, mode, options) => {
      const tx = transaction(stores, mode, options);
      if (mode === 'readonly' && reads.push(tx) === 1) {
        tx.addEventListener('complete', () => {
          written = new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() =>
            putLegacyRows(SESSION_ID, ROOM_ID, {
              roots: [{ scope: last.scope, rootEvent: updated }],
            })
          );
        });
      }
      return tx;
    });
    try {
      const requested = await loadCachedThreadRootsByIds(SESSION_ID, ROOM_ID, ids);
      await written;
      expect(
        reads.map(
          (tx) =>
            cursors.mock.contexts.filter(
              (index) => (index as IDBIndex).objectStore.transaction === tx
            ).length
        )
      ).toEqual([8, 1]);
      expect(requested.at(-1)?.rootEvent).toEqual(updated);
    } finally {
      cursors.mockRestore();
      spy.mockRestore();
    }
  });

  it('take the thread’s newest cached event over an older summary', async () => {
    // The list was read while the reply was its placeholder; the reply then finished and the
    // thread got its title, both saved with the thread's events.
    await save([], root(reply('pending'), 1));
    await save([reply('pending', edit('$done', 'completed', 4_000)), notice('$title', 5_000)]);

    const summary = await summaryOf();
    expect(summary?.latest_event.event_id).toBe('$title');
    expect(summary?.count).toBe(2);
    expect(summary?.current_user_participated).toBe(true);
  });

  it('reconciles a requested root summary with a reply saved without the root', async () => {
    const first = reply('completed');
    const second = { ...first, event_id: '$reply2', origin_server_ts: 3_000 };
    await save([first], root(first, 1));
    await save([second]);

    const [cached] = await loadCachedThreadRootsByIds(SESSION_ID, ROOM_ID, [ROOT_ID]);
    expect(cached?.rootEvent.unsigned?.['m.relations']?.['m.thread']).toMatchObject({
      count: 2,
      latest_event: { event_id: '$reply2' },
    });
  });

  it('take the newest edit the cache holds for the summary’s own latest reply', async () => {
    await save([], root(reply('pending', edit('$step', 'streaming', 3_000)), 1));
    await save([reply('pending', edit('$done', 'completed', 4_000))]);

    const summary = await summaryOf();
    expect(summary?.latest_event.event_id).toBe(REPLY_ID);
    expect(statusOf(summary?.latest_event)).toBe('completed');
    expect(summary?.count).toBe(1);
  });

  it('keep a summary newer than anything the cache holds for the thread', async () => {
    await save([reply('pending', edit('$step', 'streaming', 3_000))]);
    await save([], root(notice('$title', 5_000), 2));

    const summary = await summaryOf();
    expect(summary?.latest_event.event_id).toBe('$title');
    expect(summary?.count).toBe(2);
  });
});

// A thread is its root's room's. An earlier version could save another room's thread under a room
// (a render that paired a room with the timeline of the room shown before it): that room listed
// the thread again after every reload, and opened it with the root and none of its replies.
describe('a cached thread whose root is another room’s', () => {
  const OTHER_ROOM_ID = '!other:example.org';
  const otherRoot = (): Partial<IEvent> => ({
    ...root(reply('completed'), 1),
    room_id: OTHER_ROOM_ID,
  });

  beforeEach(async () => {
    resetCacheStoreForTesting();
    await deleteCacheStoreDb(SESSION_ID);
  });
  afterEach(async () => {
    await deleteCacheStoreDb(SESSION_ID);
    resetCacheStoreForTesting();
  });

  it('point-reads just the requested roots and skips reply lookups for plain roots', async () => {
    const { room_id: _roomId, unsigned: _summary, ...withoutRoom } = root(reply('pending'), 1);
    const roomCopy = root(notice('$latest', 5_000), 2);
    await save([], withoutRoom);
    await saveRoomEventsToCache(SESSION_ID, ROOM_ID, [roomCopy]);
    await putLegacyRows(SESSION_ID, ROOM_ID, {
      roots: [
        { scope: '$foreign', rootEvent: { ...otherRoot(), event_id: '$foreign' } },
        { scope: '$unrelated', rootEvent: { ...withoutRoom, event_id: '$unrelated' } },
      ],
      events: [
        { scope: '', rawEvent: { ...withoutRoom, event_id: '$foreign' } },
        { scope: '', rawEvent: { ...withoutRoom, event_id: '$room-only' } },
      ],
    });
    const point = vi.spyOn(IDBObjectStore.prototype, 'get');
    const index = vi.spyOn(IDBObjectStore.prototype, 'index');
    const copies = vi.spyOn(IDBIndex.prototype, 'getAll');
    try {
      const roots = await loadCachedThreadRootsByIds(SESSION_ID, ROOM_ID, [
        ROOT_ID,
        '$foreign',
        '',
        ROOT_ID,
        '$room-only',
      ]);
      expect(roots).toEqual([
        { rootEvent: roomCopy },
        {
          rootEvent: { ...withoutRoom, event_id: '$room-only' },
        },
      ]);
      expect(point.mock.calls).toEqual(
        [ROOT_ID, '$foreign', '$room-only'].map((id) => [buildMetaKey(ROOM_ID, id)])
      );
      expect(index.mock.calls.map(([name]) => name).sort()).toEqual([
        EVENTS_BY_ROOM_EVENT_INDEX,
        EVENTS_BY_ROOM_EVENT_INDEX,
        EVENTS_BY_SCOPE_TS_INDEX,
      ]);
      expect(copies.mock.calls).toEqual([[[ROOM_ID, ROOT_ID]], [[ROOM_ID, '$room-only']]]);
    } finally {
      point.mockRestore();
      index.mockRestore();
      copies.mockRestore();
    }
  });

  it('is not a thread of the room it was saved under', async () => {
    await putLegacyRows(SESSION_ID, ROOM_ID, {
      roots: [{ scope: ROOT_ID, rootEvent: otherRoot() }],
    });

    expect(await loadCachedThreadRootsForRoom(SESSION_ID, ROOM_ID)).toEqual([]);
    expect(await loadCachedThreadEvent(SESSION_ID, ROOM_ID, ROOT_ID, ROOT_ID)).toBeUndefined();
    expect((await loadLatestCachedThreadEvents(SESSION_ID, ROOM_ID, ROOT_ID, 10)).rootEvent).toBe(
      undefined
    );
    const batch = await loadLatestCachedThreadEventsBatch(SESSION_ID, ROOM_ID, [ROOT_ID], 10);
    expect(batch.get(ROOT_ID)?.rootEvent).toBeUndefined();
  });

  it('leaves out events saved under a room they do not name', async () => {
    await saveRoomEventsToCache(SESSION_ID, ROOM_ID, [root(reply('completed'), 1)]);
    await putLegacyRows(SESSION_ID, ROOM_ID, {
      events: [
        { scope: '', rawEvent: { ...otherRoot(), event_id: '$other-root' } },
        { scope: ROOT_ID, rawEvent: { ...reply('completed'), room_id: OTHER_ROOM_ID } },
      ],
    });

    const roomPage = await loadLatestCachedRoomEvents(SESSION_ID, ROOM_ID, 10);
    expect(roomPage.events.map((event) => event.room_id)).toEqual([ROOM_ID]);
    expect(await loadCachedRoomEvent(SESSION_ID, ROOM_ID, '$other-root')).toBeUndefined();
    expect(
      await loadCachedEventAcrossRoomScopes(SESSION_ID, ROOM_ID, '$other-root')
    ).toBeUndefined();
    const offline = await loadRoomOfflineEventBatch(SESSION_ID, ROOM_ID);
    expect(offline.events.map((event) => event.room_id)).not.toContain(OTHER_ROOM_ID);
    expect(offline.events.length).toBeGreaterThan(0);
    expect((await loadLatestCachedThreadEvents(SESSION_ID, ROOM_ID, ROOT_ID, 10)).events).toEqual(
      []
    );
    const batch = await loadLatestCachedThreadEventsBatch(SESSION_ID, ROOM_ID, [ROOT_ID], 10);
    expect(batch.get(ROOT_ID)?.events).toEqual([]);
  });

  it('keeps another room’s reply out of a thread’s latest reply and summary', async () => {
    const own = notice('$own', 3_000);
    const foreign = { ...notice('$foreign', 4_000), room_id: OTHER_ROOM_ID };
    // A plain root takes the newest reply it holds; a summarized one, the newer replies.
    await save([own], { ...root(reply('pending'), 1), unsigned: {} });
    await putLegacyRows(SESSION_ID, ROOM_ID, { events: [{ scope: ROOT_ID, rawEvent: foreign }] });
    const [plain] = await loadCachedThreadRootsForRoom(SESSION_ID, ROOM_ID);
    expect(plain?.latestReply?.event_id).toBe('$own');

    await save([], root(reply('pending'), 1));
    const summary = await summaryOf();
    expect(summary?.latest_event.event_id).toBe('$own');
    expect(summary?.count).toBe(2);
  });

  it('keeps the events of a thread whose root names another room out, also those without a room', async () => {
    const { room_id: _roomId, ...replyWithoutRoom } = reply('completed');
    const { room_id: _rootRoomId, ...rootWithoutRoom } = root(reply('completed'), 1);
    // The root's own copy and a reply were saved without a room; the thread's root names another.
    await saveRoomEventsToCache(SESSION_ID, ROOM_ID, [rootWithoutRoom]);
    await save([replyWithoutRoom]);
    await putLegacyRows(SESSION_ID, ROOM_ID, {
      roots: [{ scope: ROOT_ID, rootEvent: otherRoot() }],
    });

    expect(await loadCachedThreadRootsForRoom(SESSION_ID, ROOM_ID)).toEqual([]);
    expect(await loadCachedThreadEvent(SESSION_ID, ROOM_ID, ROOT_ID, REPLY_ID)).toBeUndefined();
    expect(await loadCachedEventAcrossRoomScopes(SESSION_ID, ROOM_ID, ROOT_ID)).toBeUndefined();
  });

  it('lets no copy that names another room lend its edit to one without a room', async () => {
    const { room_id: _roomId, ...rootWithoutRoom } = root(reply('completed'), 1);
    const rootEdit = {
      ...edit('$root-edit', 'completed', 4_000),
      sender: PERSON,
      content: { body: '* other', 'm.relates_to': { rel_type: 'm.replace', event_id: ROOT_ID } },
    };
    await putLegacyRows(SESSION_ID, ROOM_ID, {
      events: [
        {
          scope: '',
          rawEvent: { ...otherRoot(), unsigned: { 'm.relations': { 'm.replace': rootEdit } } },
        },
      ],
    });
    await save([], rootWithoutRoom);
    const replacementOf = (event: Partial<IEvent> | undefined) =>
      event?.unsigned?.['m.relations']?.['m.replace'];

    const [cached] = await loadCachedThreadRootsForRoom(SESSION_ID, ROOM_ID);
    expect(cached?.rootEvent.event_id).toBe(ROOT_ID);
    expect(replacementOf(cached?.rootEvent)).toBeUndefined();
    const found = await loadCachedEventAcrossRoomScopes(SESSION_ID, ROOM_ID, ROOT_ID);
    expect(found?.event_id).toBe(ROOT_ID);
    expect(replacementOf(found)).toBeUndefined();
  });

  it('finds this room’s root over a copy that names another room, and skips such a reply', async () => {
    await save([], root(reply('completed'), 1));
    // An earlier version could save the root under its own thread's scope, as another room's.
    await putLegacyRows(SESSION_ID, ROOM_ID, {
      events: [
        { scope: ROOT_ID, rawEvent: otherRoot() },
        { scope: ROOT_ID, rawEvent: { ...reply('completed'), room_id: OTHER_ROOM_ID } },
      ],
    });

    const found = await loadCachedThreadEvent(SESSION_ID, ROOM_ID, ROOT_ID, ROOT_ID);
    expect(found?.event_id).toBe(ROOT_ID);
    expect(found?.room_id).toBe(ROOM_ID);
    expect(await loadCachedThreadEvent(SESSION_ID, ROOM_ID, ROOT_ID, REPLY_ID)).toBeUndefined();
  });

  it('is saved by neither save, while this room’s rows and rows without a room are', async () => {
    const { room_id: _roomId, ...replyWithoutRoom } = notice('$no-room', 3_500);
    const foreignReply = { ...notice('$foreign', 4_000), room_id: OTHER_ROOM_ID };
    const { room_id: _rootRoomId, ...roomEventWithoutRoom } = notice('$room-no-room', 1_500);
    // The token belongs before the earliest event this room keeps.
    await saveRoomEventsToCache(
      SESSION_ID,
      ROOM_ID,
      [
        { ...otherRoot(), event_id: '$other-root' },
        root(reply('completed'), 1),
        roomEventWithoutRoom,
      ],
      'token-before'
    );
    await save([notice('$own', 3_000), foreignReply, replyWithoutRoom], otherRoot());

    const db = await openCacheStore(SESSION_ID);
    const read = (store: string, key: string) =>
      new Promise<unknown>((resolve, reject) => {
        const request = db!.transaction(store, 'readonly').objectStore(store).get(key);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    expect(await read(EVENTS_STORE, buildEventCacheKey(ROOM_ID, '', '$other-root'))).toBe(
      undefined
    );
    expect(await read(EVENTS_STORE, buildEventCacheKey(ROOM_ID, '', ROOT_ID))).toBeDefined();
    expect(
      await read(EVENTS_STORE, buildEventCacheKey(ROOM_ID, '', '$room-no-room'))
    ).toBeDefined();
    const roomMeta = (await read(META_STORE, buildMetaKey(ROOM_ID, ''))) as
      CachedMetaRecord | undefined;
    expect(Object.keys(roomMeta?.beforeTokens ?? {})).toEqual([ROOT_ID]);
    expect(await read(EVENTS_STORE, buildEventCacheKey(ROOM_ID, ROOT_ID, '$foreign'))).toBe(
      undefined
    );
    expect(await read(EVENTS_STORE, buildEventCacheKey(ROOM_ID, ROOT_ID, '$own'))).toBeDefined();
    expect(
      await read(EVENTS_STORE, buildEventCacheKey(ROOM_ID, ROOT_ID, '$no-room'))
    ).toBeDefined();
    const meta = (await read(META_STORE, buildMetaKey(ROOM_ID, ROOT_ID))) as
      CachedMetaRecord | undefined;
    expect(meta?.rootEvent).toBeUndefined();
  });

  it('keeps a root saved without its room, as older rows were', async () => {
    const { room_id: _roomId, ...withoutRoom } = root(reply('completed'), 1);
    await save([], withoutRoom);

    expect(await loadCachedThreadRootsForRoom(SESSION_ID, ROOM_ID)).toHaveLength(1);
    expect((await loadCachedThreadEvent(SESSION_ID, ROOM_ID, ROOT_ID, ROOT_ID))?.event_id).toBe(
      ROOT_ID
    );
  });
});
