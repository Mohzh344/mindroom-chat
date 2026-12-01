import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { SyncState } from 'matrix-js-sdk';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { createSyncEngine } from '../syncEngine';
import {
  getEvictionProtectedRoomIds,
  __resetEvictionForTests,
  META_STORE,
  openCacheStore,
  resetCacheStoreForTesting,
} from '../../cache/db';
import { readMetaRecord } from '../../cache/db/cacheStoreMeta';
import { ROOM_SCOPE } from '../../cache/db/cacheStoreSchema';

const makeRoom = (roomId: string): Room =>
  ({
    roomId,
    hasEncryptionStateEvent: () => false,
    getLastActiveTimestamp: () => 0,
  }) as unknown as Room;

const createClient = (rooms: Map<string, Room>): MatrixClient =>
  ({
    on: () => undefined,
    removeListener: () => undefined,
    getSyncState: () => SyncState.Syncing,
    getHomeserverUrl: () => 'https://mindroom.chat',
    getSafeUserId: () => '@bob:mindroom.chat',
    getRoom: (roomId: string) => rooms.get(roomId) ?? null,
    getRooms: () => Array.from(rooms.values()),
  }) as unknown as MatrixClient;

describe('engine.noteRoomFocused (ISSUE-207 P4.2)', () => {
  beforeEach(() => {
    resetCacheStoreForTesting();
    __resetEvictionForTests();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resetCacheStoreForTesting();
    __resetEvictionForTests();
  });

  it('replaces the protection set with the currently-focused room (single-element v1)', async () => {
    const rooms = new Map<string, Room>();
    rooms.set('!a:mindroom.chat', makeRoom('!a:mindroom.chat'));
    rooms.set('!b:mindroom.chat', makeRoom('!b:mindroom.chat'));
    const mx = createClient(rooms);
    const engine = createSyncEngine({ mx });

    engine.noteRoomFocused('!a:mindroom.chat');
    expect(getEvictionProtectedRoomIds()).toEqual(['!a:mindroom.chat']);
    engine.noteRoomFocused('!b:mindroom.chat');
    expect(getEvictionProtectedRoomIds()).toEqual(['!b:mindroom.chat']);
  });

  it('stamps room and thread recency with one transaction and timestamp', async () => {
    const roomId = '!room:example.org';
    const threadId = '$thread';
    const mx = createClient(new Map([[roomId, makeRoom(roomId)]]));
    const engine = createSyncEngine({ mx });
    const db = (await openCacheStore(engine.sessionId))!;
    const transactions = vi.spyOn(db, 'transaction');
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 1));

    engine.noteRoomFocused(roomId, threadId);
    await vi.waitFor(async () => {
      const [room, thread] = await Promise.all([
        readMetaRecord(engine.sessionId, roomId, ROOM_SCOPE),
        readMetaRecord(engine.sessionId, roomId, threadId),
      ]);
      expect(room?.lastOpenedTs).toBeGreaterThan(0);
      expect(thread?.lastOpenedTs).toBe(room?.lastOpenedTs);
    });
    expect(transactions.mock.calls.filter(([, mode]) => mode === 'readwrite')).toEqual([
      [META_STORE, 'readwrite'],
    ]);
  });
});
