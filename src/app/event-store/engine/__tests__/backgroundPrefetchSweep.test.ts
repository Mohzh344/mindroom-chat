import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { encryptAttachment } from 'browser-encrypt-attachment';
import { ClientEvent, JoinRule, MatrixEvent, Room, RoomEvent, SyncState } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  resetUserScrollOrTouchForTest,
  USER_SCROLL_COOLDOWN_MS,
} from '../../../navigation/interactionIdle';
import { registerNavigationMotion } from '../../../navigation/motionState';
import { INLINE_MEDIA_CONTENT_KEY } from '../../../matrix/protocol/inlineMedia';
import { BACKGROUND_IMAGE_MAX_BYTES } from '../../../matrix/protocol/eventAttachments';
import { createLegacyMediaClient } from '../../cache/__tests__/attachmentFixtures';
import * as cacheDb from '../../cache/db';
import { reportCacheWriteError, resetCacheHealthForTesting } from '../../cache/cacheHealth';
import {
  ATTACHMENT_REFERENCES_STORE,
  __resetEvictionForTests,
  __setCacheStoreByteBudgetForTests,
  loadCachedAttachment,
  loadCachedRoomEvent,
  loadRoomTailDiscontinuity,
  markRoomTailDiscontinuity,
  openCacheStore,
  resetCacheStoreForTesting,
  ROOM_LEDGER_STORE,
  readRoomTextBytes,
  type CachedAttachmentReferenceRecord,
} from '../../cache/db';
import * as attachmentStore from '../../cache/db/cacheStoreAttachments';
import { readRoomOfflineProgress, updateRoomOfflineProgress } from '../../cache/db/cacheStoreMeta';
import { persistRoomChunkWithPreferLive } from '../../cache/eventRepository';
import { ROOM_AUTO_PREFETCH_MAX_TEXT_BYTES } from '../backgroundPrefetchPolicy';
import { type PrefetchScope } from '../prefetchPolicy';
import { createSyncEngine } from '../syncEngine';

const cleanup: (() => void)[] = [];
beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  resetCacheStoreForTesting();
  resetCacheHealthForTesting();
  __resetEvictionForTests();
});
afterEach(() => {
  cleanup
    .splice(0)
    .reverse()
    .forEach((fn) => fn());
  resetUserScrollOrTouchForTest();
  __setCacheStoreByteBudgetForTests(undefined);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const text = (roomId: string, suffix: string, content: Record<string, unknown> = {}) => ({
  event_id: `$${suffix}${roomId}`,
  room_id: roomId,
  sender: '@alice:test',
  type: 'm.room.message',
  origin_server_ts: 1,
  content: { msgtype: 'm.text', body: suffix, ...content },
});
const newBody = (id: string) => ({
  url: `mxc://test/body-${id}`,
  'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
});
const idleTurn = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 30);
  });

const fixture = (initialScope: PrefetchScope = 'private-and-agent-rooms') => {
  const mx = createLegacyMediaClient({ baseUrl: 'https://test', userId: '@alice:test' });
  const rooms = new Map<string, Room>();
  const add = (id: string, joinRule = JoinRule.Invite, count = 2, timestamp = 0) => {
    const room = new Room('!' + id, mx, mx.getSafeUserId());
    vi.spyOn(room, 'isSpaceRoom').mockReturnValue(false);
    vi.spyOn(room, 'getMyMembership').mockReturnValue('join');
    vi.spyOn(room, 'getJoinRule').mockReturnValue(joinRule);
    vi.spyOn(room, 'getJoinedMemberCount').mockReturnValue(count);
    vi.spyOn(room, 'getLastActiveTimestamp').mockReturnValue(timestamp);
    rooms.set(room.roomId, room);
    return room;
  };
  vi.spyOn(mx, 'getRoom').mockImplementation((id) => (id ? (rooms.get(id) ?? null) : null));
  vi.spyOn(mx, 'getRooms').mockImplementation(() => [...rooms.values()]);
  const sync = vi.spyOn(mx, 'getSyncState').mockReturnValue(SyncState.Syncing);
  const request = vi
    .spyOn(mx, 'createMessagesRequest')
    .mockImplementation(async () => ({ chunk: [], start: '' }));
  let scope = initialScope;
  let configChanged: () => void = () => undefined;
  let reportNetwork: () => void = () => undefined;
  let network = { connected: true, unmetered: true };
  const engine = createSyncEngine({
    mx,
    getPrefetchConfig: () => ({ scope }),
    subscribePrefetchConfig: (listener) => {
      configChanged = listener;
      return () => undefined;
    },
    connection: {
      getSnapshot: () => network,
      subscribe: (listener) => {
        reportNetwork = listener;
        return () => undefined;
      },
    },
  });
  cleanup.push(engine.stop);
  return {
    add,
    mx,
    sync,
    request,
    engine,
    setScope: (next: PrefetchScope) => {
      scope = next;
      configChanged();
    },
    setNetwork: (connected: boolean, unmetered: boolean) => {
      network = { connected, unmetered };
      reportNetwork();
    },
  };
};

const seedLedger = async (sessionId: string, roomId: string, approxBytes: number) => {
  const db = (await openCacheStore(sessionId))!;
  await new Promise<void>((resolve, reject) => {
    const txn = db.transaction(ROOM_LEDGER_STORE, 'readwrite');
    txn
      .objectStore(ROOM_LEDGER_STORE)
      .put({ roomId, approxBytes, eventCount: 1, lastActivityTs: 1 });
    txn.oncomplete = () => resolve();
    txn.onerror = () => reject(txn.error);
  });
};

it('warms live timelines and essential bodies breadth-first, with active Space > unread > activity', async () => {
  const f = fixture();
  const space = f.add('space');
  vi.mocked(space.isSpaceRoom).mockReturnValue(true);
  const child = f.add('child');
  space.currentState.setStateEvents([
    new MatrixEvent({
      type: 'm.space.child',
      room_id: space.roomId,
      state_key: child.roomId,
      content: { via: ['test'] },
    }),
  ]);
  const unread = f.add('unread');
  unread.serverUnreadNotifications = { notification_count: 5 };
  const recent = f.add('recent', JoinRule.Invite, 2, 10);
  vi.spyOn(child.getLiveTimeline(), 'getEvents').mockReturnValue([
    new MatrixEvent(text(child.roomId, 'live')),
  ]);
  const order: string[] = [];
  const fetch = vi.fn(async (url: string) => {
    expect((await f.engine.offline.readStorageStatus()).phase).toBe('attachments');
    order.push(url.split('/').at(-1)!);
    return new Response(JSON.stringify({ msgtype: 'm.text', body: 'Full' }));
  });
  vi.stubGlobal('fetch', fetch);
  f.request.mockImplementation(async (id, cursor, limit) => {
    expect(limit).toBe(200);
    expect((await f.engine.offline.readStorageStatus()).phase).toBe(
      cursor == null ? 'recent' : 'history'
    );
    order.push(`${id}:${cursor ?? 'new'}`);
    return {
      start: '',
      chunk: [text(id, cursor ?? 'new', cursor == null ? newBody(id.slice(1)) : {})],
      end: cursor == null ? 'older' : cursor === 'older' ? 'oldest' : undefined,
    };
  });
  f.engine.start();
  f.engine.setActiveSpace(space.roomId);
  await vi.waitFor(async () =>
    expect((await readRoomOfflineProgress(f.engine.sessionId, recent.roomId)).exhausted).toBe(true)
  );
  expect(order).toEqual([
    '!child:new',
    'body-child',
    '!unread:new',
    'body-unread',
    '!recent:new',
    'body-recent',
    '!child:older',
    '!unread:older',
    '!recent:older',
    '!child:oldest',
    '!unread:oldest',
    '!recent:oldest',
  ]);
  expect(await loadCachedRoomEvent(f.engine.sessionId, child.roomId, '$live!child')).toBeDefined();
  await vi.waitFor(async () =>
    expect((await f.engine.offline.readStorageStatus()).phase).toBe('idle')
  );
});

it('reports account scope coverage and gate state without starting work', async () => {
  vi.stubGlobal('navigator', { storage: { estimate: async () => ({ quota: 1000 }) } });
  __setCacheStoreByteBudgetForTests(1000);
  const f = fixture();
  const cached = f.add('cached');
  const publicRoom = f.add('public', JoinRule.Public);
  f.add('uncached');
  await seedLedger(f.engine.sessionId, cached.roomId, 400);
  await seedLedger(f.engine.sessionId, publicRoom.roomId, 100);
  expect(await f.engine.offline.readStorageStatus()).toMatchObject({
    available: true,
    writable: true,
    textBytes: 500,
    mediaBytes: 0,
    eligibleRooms: 2,
    cachedRooms: 1,
    configuredBudgetBytes: 1000,
    effectiveBudgetBytes: 500,
    quotaCapped: true,
    storagePaused: false,
    live: false,
  });
  f.engine.start();
  await vi.waitFor(async () =>
    expect((await f.engine.offline.readStorageStatus()).storagePaused).toBe(true)
  );
  f.setNetwork(false, false);
  f.engine.noteRoomFocused(cached.roomId);
  reportCacheWriteError('test', new DOMException('disk full', 'QuotaExceededError'));
  expect(await f.engine.offline.readStorageStatus()).toMatchObject({
    writable: false,
    connected: false,
    unmetered: false,
    live: true,
    storagePaused: true,
    eligibleRooms: 2,
    cachedRooms: 1,
  });
  f.setScope('current-room-only');
  expect(await f.engine.offline.readStorageStatus()).toMatchObject({
    eligibleRooms: 0,
    cachedRooms: 0,
  });
  expect(f.request).not.toHaveBeenCalled();
});

it('resets the background phase immediately when stopped during a page', async () => {
  const f = fixture();
  f.add('background');
  let finish!: () => void;
  f.request.mockReturnValue(
    new Promise((resolve) => {
      finish = () => resolve({ chunk: [], start: '' });
    })
  );
  f.engine.start();
  try {
    await vi.waitFor(() => expect(f.request).toHaveBeenCalledOnce());
    expect((await f.engine.offline.readStorageStatus()).phase).toBe('recent');
    f.engine.stop();
    expect(await f.engine.offline.readStorageStatus()).toMatchObject({
      phase: 'idle',
      live: false,
    });
  } finally {
    finish();
  }
});

it('honors scope and membership changes, and isolates failed rooms until recheck', async () => {
  const f = fixture('current-room-only');
  const dm = f.add('dm', JoinRule.Knock, 2);
  f.mx.store.storeAccountDataEvents([
    new MatrixEvent({ type: 'm.direct', content: { '@agent:test': [dm.roomId] } }),
  ]);
  f.add('private', JoinRule.Invite, 100);
  f.add('restricted', JoinRule.Restricted, 50);
  f.add('public', JoinRule.Public);
  f.add('large', JoinRule.Invite, 101);
  const newlyJoined = f.add('new');
  vi.mocked(newlyJoined.getMyMembership).mockReturnValue('invite');
  f.request.mockImplementation(async (roomId) => {
    if (roomId === '!dm') throw new Error('forbidden');
    return { chunk: [], start: '' };
  });
  f.engine.start();
  await idleTurn();
  expect(f.request).not.toHaveBeenCalled();
  f.setScope('private-and-agent-rooms');
  await vi.waitFor(() =>
    expect(f.request.mock.calls.map(([id]) => id)).toEqual(['!dm', '!private', '!restricted'])
  );
  await idleTurn();
  expect(f.request).toHaveBeenCalledTimes(3);
  f.setScope('all-rooms');
  await vi.waitFor(() =>
    expect(f.request.mock.calls.slice(3).map(([id]) => id)).toEqual(['!dm', '!large', '!public'])
  );
  vi.mocked(newlyJoined.getMyMembership).mockReturnValue('join');
  f.mx.emit(RoomEvent.MyMembership, newlyJoined, 'join', 'invite');
  await vi.waitFor(() => expect(f.request.mock.calls.some(([id]) => id === '!new')).toBe(true));
  expect(f.request.mock.calls.filter(([id]) => id === dm.roomId)).toHaveLength(2);
  f.mx.emit(RoomEvent.MyMembership, newlyJoined, 'ban', 'invite');
  await idleTurn();
  expect(f.request.mock.calls.filter(([id]) => id === dm.roomId)).toHaveLength(2);
});

it('skips deeper background pages at either runaway guard, but explicit Download overrides both', async () => {
  const f = fixture();
  const events = f.add('events');
  const bytes = f.add('bytes');
  const allowed = f.add('allowed');
  const { sessionId } = f.engine;
  await updateRoomOfflineProgress(sessionId, events.roomId, {
    savedEvents: 10_000,
    nextToken: 'older',
  });
  await updateRoomOfflineProgress(sessionId, bytes.roomId, { savedEvents: 1, nextToken: 'older' });
  await seedLedger(sessionId, bytes.roomId, 50 * 1024 ** 2);
  f.engine.start();
  await vi.waitFor(async () =>
    expect((await readRoomOfflineProgress(sessionId, allowed.roomId)).exhausted).toBe(true)
  );
  expect(f.request.mock.calls.map(([id]) => id)).toEqual([allowed.roomId]);
  f.engine.offline.download(events.roomId);
  f.engine.offline.download(bytes.roomId);
  await vi.waitFor(() => {
    expect(f.engine.offline.getSnapshot(bytes.roomId).historyExhausted).toBe(true);
    expect(f.engine.offline.getSnapshot(events.roomId).historyExhausted).toBe(true);
  });
  expect(
    f.request.mock.calls
      .slice(1)
      .map(([id]) => id)
      .sort()
  ).toEqual([bytes.roomId, events.roomId]);
});

it('saves only small images and thumbnails, including focused-room media, after all text', async () => {
  vi.stubGlobal('window', { crypto, atob, btoa, location: { protocol: 'https:' } });
  const f = fixture();
  const background = f.add('background');
  const focused = f.add('focused', JoinRule.Public);
  const inline = await encryptAttachment(new Uint8Array([1, 2, 3]));
  const order: string[] = [];
  const fetch = vi.fn(async (url: string) => {
    const name = url.split('/').at(-1)!;
    order.push(name);
    return new Response(name === 'inline' ? inline.data : 'body');
  });
  vi.stubGlobal('fetch', fetch);
  f.request.mockImplementation(async (id, cursor) => {
    order.push(`${id}:${cursor ?? 'new'}`);
    if (cursor) return { chunk: [], start: '' };
    if (id === focused.roomId)
      return {
        start: '',
        chunk: [
          text(id, 'focused-image', {
            msgtype: 'm.image',
            url: 'mxc://test/focused-image',
            info: { size: 100 },
          }),
        ],
      };
    return {
      start: '',
      end: 'older',
      chunk: [
        ...['video', 'file', 'audio'].map((type) =>
          text(id, type, {
            msgtype: `m.${type}`,
            url: `mxc://test/${type}`,
            info: {
              size: 100,
              thumbnail_url: `mxc://test/thumb-${type}`,
              thumbnail_info: { size: 100 },
            },
          })
        ),
        text(id, 'inline', {
          [INLINE_MEDIA_CONTENT_KEY]: {
            'mxc://test/inline': {
              ...inline.info,
              url: 'mxc://test/inline',
              mimetype: 'image/png',
              size: 3,
            },
          },
        }),
        text(id, 'image', {
          msgtype: 'm.image',
          url: 'mxc://test/image',
          info: { size: BACKGROUND_IMAGE_MAX_BYTES },
        }),
        {
          ...text(id, 'sticker', { url: 'mxc://test/sticker', info: { size: 100 } }),
          type: 'm.sticker',
        },
        text(id, 'large', {
          msgtype: 'm.image',
          url: 'mxc://test/large',
          info: { size: BACKGROUND_IMAGE_MAX_BYTES + 1 },
        }),
        text(id, 'unknown', { msgtype: 'm.image', url: 'mxc://test/unknown' }),
      ],
    };
  });
  f.engine.start();
  f.engine.noteRoomFocused(focused.roomId);
  const media = [
    'thumb-audio',
    'thumb-file',
    'thumb-video',
    'inline',
    'image',
    'sticker',
    'focused-image',
  ];
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(media.length));
  expect(order.slice(0, 3)).toEqual([
    `${focused.roomId}:new`,
    `${background.roomId}:new`,
    `${background.roomId}:older`,
  ]);
  expect(order.slice(3).sort()).toEqual(media.sort());
  await vi.waitFor(async () =>
    expect(await loadCachedAttachment(f.engine.sessionId, 'mxc://test/inline')).toBeDefined()
  );
});

it('stops at the watermark without evicting and resumes when Clear lands at 60%', async () => {
  __setCacheStoreByteBudgetForTests(1_000_000);
  const f = fixture();
  f.add('selected');
  const { sessionId } = f.engine;
  await seedLedger(sessionId, '!keep', 600_000);
  await seedLedger(sessionId, '!clear', 150_000);
  f.engine.start();
  await idleTurn();
  expect(f.request).not.toHaveBeenCalled();
  await seedLedger(sessionId, '!clear', 100_000);
  f.setNetwork(true, true);
  await idleTurn();
  expect(f.request).not.toHaveBeenCalled();
  await f.engine.offline.clear('!clear');
  await vi.waitFor(() => expect(f.request).toHaveBeenCalledOnce());
});

it('waits for Prepared, visible unmetered connectivity, and idle navigation', async () => {
  const f = fixture();
  f.add('background');
  f.sync.mockReturnValue(null);
  f.setNetwork(true, false);
  const document = { hidden: true };
  vi.stubGlobal('document', document);
  let moving = true;
  cleanup.push(registerNavigationMotion(() => moving));
  f.engine.start();
  await idleTurn();
  expect(f.request).not.toHaveBeenCalled();
  f.mx.emit(ClientEvent.Sync, SyncState.Prepared, null);
  await idleTurn();
  expect(f.request).not.toHaveBeenCalled();
  document.hidden = false;
  f.setNetwork(false, true);
  await idleTurn();
  expect(f.request).not.toHaveBeenCalled();
  f.setNetwork(true, false);
  await idleTurn();
  expect(f.request).not.toHaveBeenCalled();
  f.setNetwork(true, true);
  await idleTurn();
  expect(f.request).not.toHaveBeenCalled();
  moving = false;
  await vi.waitFor(() => expect(f.request).toHaveBeenCalledOnce());
});

it.each(['metered', 'above watermark'] as const)(
  'defers a private background gap %s without evicting',
  async (condition) => {
    const f = fixture();
    const room = f.add('private');
    const { sessionId } = f.engine;
    await updateRoomOfflineProgress(sessionId, room.roomId, { exhausted: true });
    const marker = { markedAt: 1, prevBatch: 'gap', overlapEventIds: [] };
    await markRoomTailDiscontinuity(sessionId, room.roomId, marker);
    __setCacheStoreByteBudgetForTests(1_000_000);
    const metered = condition === 'metered';
    if (metered) f.setNetwork(true, false);
    else await seedLedger(sessionId, '!other', 800_000);
    const eviction = vi.spyOn(cacheDb, 'runCacheEvictionIfOverBudget');
    const enqueue = vi.spyOn(f.engine.scheduler, 'enqueue');
    f.engine.start();
    f.mx.emit(ClientEvent.Sync, SyncState.Prepared, null);
    if (metered) expect(f.engine.backgroundPageAllowance(room.roomId)).toBe(0);
    await vi.waitFor(() =>
      expect(enqueue).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'gap-fill',
          roomId: room.roomId,
          priority: 4,
        })
      )
    );
    await vi.waitFor(() => expect(f.engine.scheduler.pendingJobs()).toHaveLength(0));
    expect(f.request).not.toHaveBeenCalled();
    expect(eviction).not.toHaveBeenCalled();
    expect(await loadRoomTailDiscontinuity(sessionId, room.roomId)).toMatchObject(marker);

    if (metered) f.setNetwork(true, true);
    else await f.engine.offline.clear('!other');
    await vi.waitFor(() =>
      expect(f.request).toHaveBeenCalledExactlyOnceWith(room.roomId, 'gap', 200, 'b')
    );
    expect(eviction).not.toHaveBeenCalled();
  }
);

it('retries a durable missing body before optional images in an exhausted room', async () => {
  const f = fixture();
  const { roomId } = f.add('exhausted');
  const { sessionId } = f.engine;
  await persistRoomChunkWithPreferLive({
    mx: f.mx,
    sessionId,
    room: f.mx.getRoom(roomId)!,
    skipEvictionCheck: true,
    chunk: [
      text(roomId, 'missing-body', newBody('retry')),
      text(roomId, 'missing-image', {
        msgtype: 'm.image',
        url: 'mxc://test/retry-image',
        info: { size: 5 },
      }),
    ],
  });
  await updateRoomOfflineProgress(sessionId, roomId, { opened: true, exhausted: true });
  const fetch = vi.fn(
    async (url: string) =>
      new Response(
        url.endsWith('/body-retry')
          ? JSON.stringify({ msgtype: 'm.text', body: 'complete' })
          : 'image'
      )
  );
  vi.stubGlobal('fetch', fetch);
  f.engine.start();
  await vi.waitFor(async () =>
    expect(await loadCachedAttachment(sessionId, 'mxc://test/retry-image')).toBeDefined()
  );
  expect(fetch.mock.calls.map(([url]) => url.split('/').at(-1))).toEqual([
    'body-retry',
    'retry-image',
  ]);
  expect(await loadCachedAttachment(sessionId, 'mxc://test/body-retry')).toBeDefined();
  expect(f.request).not.toHaveBeenCalled();
});

it('restarts a finished sweep for a live image revision previously attempted', async () => {
  const window = new EventTarget();
  vi.stubGlobal('window', window);
  const f = fixture();
  const room = f.add('live');
  const { roomId } = room;
  const { sessionId } = f.engine;
  const original = text(roomId, 'original', {
    msgtype: 'm.image',
    url: 'mxc://test/old-image',
    info: { size: 10 },
  });
  f.request.mockResolvedValueOnce({ chunk: [original] });
  const fetch = vi.fn(async (url: string) =>
    url.endsWith('old-image') ? new Response(null, { status: 404 }) : new Response('updated')
  );
  vi.stubGlobal('fetch', fetch);
  f.engine.start();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  await idleTurn();
  const replacement = { msgtype: 'm.image', url: 'mxc://test/new-image', info: { size: 7 } };
  const edit = new MatrixEvent({
    ...text(roomId, 'edit', {
      ...replacement,
      'm.relates_to': { rel_type: 'm.replace', event_id: original.event_id },
      'm.new_content': replacement,
    }),
    origin_server_ts: 2,
  });
  f.mx.emit(ClientEvent.Event, edit);
  // Flush the debounced edit write as the browser does before page freeze.
  window.dispatchEvent(new Event('pagehide'));
  await vi.waitFor(async () =>
    expect(await loadCachedAttachment(sessionId, 'mxc://test/new-image')).toBeDefined()
  );
  expect(fetch.mock.calls.map(([url]) => url.split('/').at(-1))).toEqual([
    'old-image',
    'new-image',
  ]);
  expect(f.request).toHaveBeenCalledOnce();
});

it('counts deduplicated cached essential bytes, but not optional media or missing bodies, in the text cap', async () => {
  const f = fixture();
  const essential = f.add('essential');
  const optional = f.add('optional');
  const { sessionId } = f.engine;
  const cap = ROOM_AUTO_PREFETCH_MAX_TEXT_BYTES;
  const ledgerBytes = cap - 1024;
  await seedLedger(sessionId, essential.roomId, ledgerBytes);
  await seedLedger(sessionId, optional.roomId, ledgerBytes);
  await updateRoomOfflineProgress(sessionId, essential.roomId, {
    savedEvents: 1,
    nextToken: 'older',
  });
  await updateRoomOfflineProgress(sessionId, optional.roomId, {
    savedEvents: 1,
    nextToken: 'older',
  });
  const db = (await openCacheStore(sessionId))!;
  await new Promise<void>((resolve, reject) => {
    const txn = db.transaction(ATTACHMENT_REFERENCES_STORE, 'readwrite');
    const store = txn.objectStore(ATTACHMENT_REFERENCES_STORE);
    const records: CachedAttachmentReferenceRecord[] = [
      {
        roomId: essential.roomId,
        referenceKey: 'a',
        mxcUri: 'mxc://test/body',
        byteLength: 600,
        essential: true,
        status: 'cached',
        updatedAt: 0,
      },
      {
        roomId: essential.roomId,
        referenceKey: 'b',
        mxcUri: 'mxc://test/body',
        byteLength: 1024,
        essential: true,
        status: 'cached',
        updatedAt: 0,
      },
      {
        roomId: optional.roomId,
        referenceKey: 'c',
        mxcUri: 'mxc://test/image',
        byteLength: 2048,
        essential: false,
        status: 'cached',
        updatedAt: 0,
      },
      {
        roomId: optional.roomId,
        referenceKey: 'd',
        mxcUri: 'mxc://test/file',
        byteLength: 4096,
        essential: false,
        status: 'cached',
        updatedAt: 0,
      },
      {
        roomId: optional.roomId,
        referenceKey: 'e',
        mxcUri: 'mxc://test/missing',
        byteLength: 2048,
        essential: true,
        status: 'missing',
        updatedAt: 0,
      },
    ];
    records.forEach((row) => store.put(row));
    txn.oncomplete = () => resolve();
    txn.onerror = () => reject(txn.error);
  });
  expect(await readRoomTextBytes(sessionId, essential.roomId)).toBe(cap);
  expect(await readRoomTextBytes(sessionId, optional.roomId)).toBe(ledgerBytes);
  f.engine.start();
  await vi.waitFor(() => expect(f.request.mock.calls.map(([id]) => id)).toEqual([optional.roomId]));
  await idleTurn();
  expect(f.request).toHaveBeenCalledOnce();
});

it.each([false, true])(
  'only warms live bodies in an unopened swept room on unmetered links (unmetered: %s)',
  async (unmetered) => {
    const f = fixture('all-rooms');
    const room = f.add('unopened');
    const { roomId } = room;
    const { sessionId } = f.engine;
    f.request.mockResolvedValueOnce({ chunk: [text(roomId, 'history')] });
    const fetch = vi.fn(
      async () => new Response(JSON.stringify({ msgtype: 'm.text', body: 'Full' }))
    );
    vi.stubGlobal('fetch', fetch);
    f.engine.start();
    await vi.waitFor(async () =>
      expect(await readRoomOfflineProgress(sessionId, roomId)).toMatchObject({
        exhausted: true,
        savedEvents: 1,
      })
    );
    expect((await readRoomOfflineProgress(sessionId, roomId)).opened).toBeUndefined();

    if (!unmetered) f.setNetwork(true, false);
    const live = text(roomId, 'live', newBody('live'));
    f.mx.emit(RoomEvent.Timeline, new MatrixEvent(live), room, false, false, {
      liveEvent: true,
      timeline: room.getLiveTimeline(),
    });
    await vi.waitFor(async () =>
      expect(await loadCachedRoomEvent(sessionId, roomId, live.event_id)).toBeDefined()
    );
    if (unmetered) {
      await vi.waitFor(async () =>
        expect(await loadCachedAttachment(sessionId, 'mxc://test/body-live')).toBeDefined()
      );
      expect(fetch).toHaveBeenCalledOnce();
    } else {
      await idleTurn();
      expect(fetch).not.toHaveBeenCalled();
    }
    expect(f.request).toHaveBeenCalledOnce();
  }
);

it('does not fetch a durable missing body in an exhausted room at the text cap', async () => {
  const f = fixture();
  const room = f.add('at-cap');
  const { roomId } = room;
  const { sessionId } = f.engine;
  await persistRoomChunkWithPreferLive({
    mx: f.mx,
    sessionId,
    room,
    skipEvictionCheck: true,
    chunk: [text(roomId, 'body', newBody('at-cap'))],
  });
  await updateRoomOfflineProgress(sessionId, roomId, { exhausted: true });
  await seedLedger(sessionId, roomId, ROOM_AUTO_PREFETCH_MAX_TEXT_BYTES);
  const fetch = vi.fn(
    async () => new Response(JSON.stringify({ msgtype: 'm.text', body: 'Full' }))
  );
  vi.stubGlobal('fetch', fetch);
  const enqueue = vi.spyOn(f.engine.scheduler, 'enqueue');
  f.engine.start();
  await vi.waitFor(() =>
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ roomId, kind: 'room-attachments' })
    )
  );
  await vi.waitFor(() => expect(f.engine.scheduler.pendingJobs()).toHaveLength(0));
  expect(fetch).not.toHaveBeenCalled();
  expect(f.request).not.toHaveBeenCalled();

  f.engine.offline.download(roomId);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
});

it('does not scan room text bytes for a history page with no uncached essential attachments', async () => {
  const f = fixture();
  const { roomId } = f.add('text-only');
  f.request.mockResolvedValueOnce({ chunk: [text(roomId, 'message')] });
  const enqueue = vi.spyOn(f.engine.scheduler, 'enqueue');
  const textBytes = vi.spyOn(cacheDb, 'readRoomTextBytes');
  f.engine.start();
  await vi.waitFor(() =>
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ roomId, kind: 'room-attachments' })
    )
  );
  await vi.waitFor(() => expect(f.engine.scheduler.pendingJobs()).toHaveLength(0));
  expect(textBytes).not.toHaveBeenCalled();
});

it('rechecks the text cap between essential downloads from a history page', async () => {
  const f = fixture();
  const { roomId } = f.add('near-cap');
  const { sessionId } = f.engine;
  await seedLedger(sessionId, roomId, ROOM_AUTO_PREFETCH_MAX_TEXT_BYTES - 64 * 1024);
  f.request.mockResolvedValueOnce({
    chunk: [
      text(roomId, 'first', newBody('first')),
      text(roomId, 'second', newBody('second')),
      text(roomId, 'image', { msgtype: 'm.image', url: 'mxc://test/image', info: { size: 1 } }),
    ],
  });
  const fetch = vi.fn(
    async (url: string) =>
      new Response(
        url.endsWith('/image')
          ? 'i'
          : JSON.stringify({ msgtype: 'm.text', body: 'x'.repeat(70 * 1024) })
      )
  );
  vi.stubGlobal('fetch', fetch);
  f.engine.start();
  await vi.waitFor(async () =>
    expect(await loadCachedAttachment(sessionId, 'mxc://test/image')).toBeDefined()
  );
  expect(fetch.mock.calls.map(([url]) => url.split('/').at(-1))).toEqual(['body-first', 'image']);
  expect(await readRoomTextBytes(sessionId, roomId)).toBeGreaterThan(
    ROOM_AUTO_PREFETCH_MAX_TEXT_BYTES
  );
});

it('pauses a history body batch under a finger and drains it after touchend and scroll cooldown', async () => {
  const window = new EventTarget();
  vi.stubGlobal('window', window);
  const now = vi.spyOn(performance, 'now').mockReturnValue(0);
  const f = fixture();
  const { roomId } = f.add('touch');
  f.request.mockResolvedValueOnce({
    chunk: ['a', 'b', 'c'].map((id) => text(roomId, id, newBody(id))),
  });
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith('body-a')) window.dispatchEvent(new Event('touchstart'));
    return new Response(JSON.stringify({ msgtype: 'm.text', body: 'Full' }));
  });
  vi.stubGlobal('fetch', fetch);
  f.engine.start();
  await vi.waitFor(async () =>
    expect(await loadCachedAttachment(f.engine.sessionId, 'mxc://test/body-a')).toBeDefined()
  );
  now.mockReturnValue(1000);
  await idleTurn();
  expect(fetch).toHaveBeenCalledOnce();
  window.dispatchEvent(new Event('touchend'));
  now.mockReturnValue(1000 + USER_SCROLL_COOLDOWN_MS - 1);
  window.dispatchEvent(new Event('scroll'));
  now.mockReturnValue(1000 + USER_SCROLL_COOLDOWN_MS);
  await idleTurn();
  expect(fetch).toHaveBeenCalledOnce();
  now.mockReturnValue(1000 + 2 * USER_SCROLL_COOLDOWN_MS);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
  expect(f.request).toHaveBeenCalledOnce();
});

it('continues sweeping a room after its history attempt aborts', async () => {
  const f = fixture();
  const { roomId } = f.add('aborted');
  const { sessionId } = f.engine;
  f.request.mockRejectedValueOnce(new DOMException('backfill aborted', 'AbortError'));
  f.engine.start();
  await vi.waitFor(async () =>
    expect((await readRoomOfflineProgress(sessionId, roomId)).exhausted).toBe(true)
  );
  expect(f.request).toHaveBeenCalledTimes(2);
});

it('reads missing IDs once per tier and scans storage per batch, not per download', async () => {
  const f = fixture();
  const room = f.add('batched');
  const { roomId } = room;
  const { sessionId } = f.engine;
  await persistRoomChunkWithPreferLive({
    mx: f.mx,
    sessionId,
    room,
    skipEvictionCheck: true,
    chunk: [
      ...Array.from({ length: 51 }, (_, i) =>
        text(roomId, `image-${i}`, {
          msgtype: 'm.image',
          url: `mxc://test/image-${i}`,
          info: { size: 1 },
        })
      ),
      ...Array.from({ length: 12 }, (_, i) => text(roomId, `body-${i}`, newBody(`${i}`))),
    ],
  });
  await updateRoomOfflineProgress(sessionId, roomId, { exhausted: true });
  const read = vi.spyOn(attachmentStore, 'readRoomMissingAttachmentEventIds');
  const totalBytes = vi.spyOn(cacheDb, 'readSessionTotalCachedBytes');
  const textBytes = vi.spyOn(cacheDb, 'readRoomTextBytes');
  const fetch = vi.fn(
    async (url: string) =>
      new Response(
        url.includes('/body-') ? JSON.stringify({ msgtype: 'm.text', body: 'Full' }) : 'i'
      )
  );
  vi.stubGlobal('fetch', fetch);
  f.engine.start();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(63), { timeout: 3000 });
  await vi.waitFor(() => expect(f.engine.scheduler.pendingJobs()).toHaveLength(0));
  expect(read.mock.calls).toEqual([
    [sessionId, roomId, true],
    [sessionId, roomId, false],
  ]);
  expect(totalBytes.mock.calls.length).toBeGreaterThanOrEqual(3);
  expect(totalBytes.mock.calls.length).toBeLessThan(20);
  expect(textBytes).toHaveBeenCalledExactlyOnceWith(sessionId, roomId);
});

it('persists live events but skips their bodies once an unfocused swept room reaches the text cap', async () => {
  const f = fixture();
  const room = f.add('capped');
  const { roomId } = room;
  const { sessionId } = f.engine;
  f.request.mockResolvedValueOnce({ chunk: [text(roomId, 'history')] });
  const fetch = vi.fn(
    async () => new Response(JSON.stringify({ msgtype: 'm.text', body: 'Full' }))
  );
  vi.stubGlobal('fetch', fetch);
  const enqueue = vi.spyOn(f.engine.scheduler, 'enqueue');
  f.engine.start();
  await vi.waitFor(async () =>
    expect((await readRoomOfflineProgress(sessionId, roomId)).exhausted).toBe(true)
  );
  await seedLedger(sessionId, roomId, ROOM_AUTO_PREFETCH_MAX_TEXT_BYTES);
  const live = text(roomId, 'live', newBody('capped'));
  f.mx.emit(RoomEvent.Timeline, new MatrixEvent(live), room, false, false, {
    liveEvent: true,
    timeline: room.getLiveTimeline(),
  });
  await vi.waitFor(() =>
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        roomId,
        kind: 'room-attachments',
        threadId: live.event_id,
      })
    )
  );
  await vi.waitFor(() => expect(f.engine.scheduler.pendingJobs()).toHaveLength(0));
  expect(await loadCachedRoomEvent(sessionId, roomId, live.event_id)).toBeDefined();
  expect(fetch).not.toHaveBeenCalled();
});
