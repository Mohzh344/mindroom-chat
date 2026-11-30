import 'fake-indexeddb/auto';
import { IDBFactory, IDBIndex } from 'fake-indexeddb';
import { createClient, JoinRule, MatrixEvent, Room, type IServerVersions } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRoomOfflineController } from '../roomOffline';
import { createBackfillScheduler } from '../backfillScheduler';
import * as cacheDb from '../../cache/db';
import {
  __setCacheStoreByteBudgetForTests,
  readSessionTotalCachedBytes,
  resetCacheStoreForTesting,
} from '../../cache/db';
import type { PrefetchScope } from '../prefetchPolicy';
import { resetCacheHealthForTesting } from '../../cache/cacheHealth';
import { updateRoomOfflineProgress } from '../../cache/db/cacheStoreMeta';
import { persistRoomChunkWithPreferLive } from '../../cache/eventRepository';

const sessionId = 'live-policy';
const roomId = '!room:example.org';
beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  resetCacheStoreForTesting();
  resetCacheHealthForTesting();
});
afterEach(() => {
  __setCacheStoreByteBudgetForTests(undefined);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const setup = async (scope: PrefetchScope, unmetered = false) => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: '@alice:example.org' });
  const room = new Room(roomId, mx, '@alice:example.org');
  mx.store.storeRoom(room);
  vi.spyOn(room, 'isSpaceRoom').mockReturnValue(false);
  vi.spyOn(room, 'getMyMembership').mockReturnValue('join');
  vi.spyOn(room, 'getJoinRule').mockReturnValue(JoinRule.Invite);
  vi.spyOn(room, 'getJoinedMemberCount').mockReturnValue(2);
  vi.spyOn(mx, 'getVersions').mockResolvedValue({ versions: ['v1.11'] } as IServerVersions);
  const scheduler = createBackfillScheduler();
  const control = createRoomOfflineController({
    mx,
    sessionId,
    scheduler,
    connection: {
      getSnapshot: () => ({ connected: true, unmetered }),
      subscribe: () => () => undefined,
    },
    getPrefetchConfig: () => ({ scope }),
    isLive: () => false, // Exercise observe() independently of the sweep.
    onChanged: () => undefined,
  });
  await updateRoomOfflineProgress(sessionId, roomId, { opened: true });
  const event = new MatrixEvent({
    event_id: '$body',
    room_id: roomId,
    sender: '@alice:example.org',
    type: 'm.room.message',
    origin_server_ts: 1,
    content: {
      msgtype: 'm.text',
      body: 'preview',
      url: 'mxc://example.org/body',
      'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
    },
  });
  await persistRoomChunkWithPreferLive({
    mx,
    sessionId,
    room,
    chunk: [event.event],
    mappedEvents: [event],
    skipEvictionCheck: true,
  });
  const fetch = vi.fn(
    async () => new Response(JSON.stringify({ msgtype: 'm.text', body: 'full body' }))
  );
  vi.stubGlobal('fetch', fetch);
  control.start();
  return { control, event, fetch, mx };
};

it.each(['current-room-only', 'all-rooms'] as const)(
  'live bodies in an opened background room obey %s scope',
  async (scope) => {
    const { control, event, fetch } = await setup(scope);
    try {
      await control.observe([event], roomId);
      expect(fetch).toHaveBeenCalledTimes(scope === 'all-rooms' ? 1 : 0);
    } finally {
      control.stop();
    }
  }
);

it('ordinary live events do not rescan attachment counts without a subscriber', async () => {
  const { control } = await setup('current-room-only');
  const scans = vi.spyOn(IDBIndex.prototype, 'getAll');
  try {
    await control.observe([], roomId);
    expect(scans).not.toHaveBeenCalled();
  } finally {
    control.stop();
  }
});

it('does not schedule attachment work for an inline replacement', async () => {
  const { control, event, mx } = await setup('all-rooms');
  event.makeReplaced(
    new MatrixEvent({
      ...event.event,
      event_id: '$inline-edit',
      origin_server_ts: 2,
      content: {
        'm.relates_to': { rel_type: 'm.replace', event_id: event.getId() },
        'm.new_content': { msgtype: 'm.text', body: 'inline now' },
      },
    })
  );
  try {
    await control.observe([event], roomId);
    expect(mx.getVersions).not.toHaveBeenCalled();
  } finally {
    control.stop();
  }
});

it('skips meta IDB reads in observe() when there are no subscribers and no eligible attachments', async () => {
  const { control } = await setup('all-rooms');
  const plainText = new MatrixEvent({
    event_id: '$plain',
    room_id: roomId,
    sender: '@alice:example.org',
    type: 'm.room.message',
    origin_server_ts: 2,
    content: { msgtype: 'm.text', body: 'hello' },
  });
  const txSpy = vi.spyOn(IDBDatabase.prototype, 'transaction');
  try {
    await control.observe([plainText], roomId);
    expect(txSpy).not.toHaveBeenCalled();
    control.stop();
    await control.observe([plainText], roomId);
    expect(txSpy).not.toHaveBeenCalled();
    control.start();

    // With a UI subscriber, plain live events still refresh the room snapshot.
    const onSnapshot = vi.fn();
    const unsubscribe = control.controller.subscribe(roomId, onSnapshot);
    await vi.waitFor(() => expect(onSnapshot).toHaveBeenCalled());
    txSpy.mockClear();

    await control.observe([plainText], roomId);
    expect(txSpy).toHaveBeenCalled();
    unsubscribe();
  } finally {
    control.stop();
  }
});

it.each([false, true])(
  'defers live private-room bodies without eviction (unmetered: %s)',
  async (unmetered) => {
    const { control, event, fetch } = await setup('private-and-agent-rooms', unmetered);
    try {
      if (unmetered) {
        const bytes = await readSessionTotalCachedBytes(sessionId);
        expect(bytes).toBeGreaterThan(0);
        __setCacheStoreByteBudgetForTests(Math.floor(bytes / 0.8));
      } else expect(control.allowance(roomId)).toBe(0);
      const evict = vi.spyOn(cacheDb, 'runCacheEvictionIfOverBudget');
      const schedule = vi.spyOn(cacheDb, 'maybeScheduleEvictionCheck');
      await control.observe([event], roomId);
      expect(fetch).not.toHaveBeenCalled();
      expect(evict).not.toHaveBeenCalled();
      expect(schedule).not.toHaveBeenCalled();
    } finally {
      control.stop();
    }
  }
);

it('admits unmetered background bodies without scheduling eviction', async () => {
  const { control, event, fetch } = await setup('private-and-agent-rooms', true);
  try {
    const evict = vi.spyOn(cacheDb, 'runCacheEvictionIfOverBudget');
    const schedule = vi.spyOn(cacheDb, 'maybeScheduleEvictionCheck');
    await control.observe([event], roomId);
    expect(fetch).toHaveBeenCalledOnce();
    expect(evict).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
  } finally {
    control.stop();
  }
});
