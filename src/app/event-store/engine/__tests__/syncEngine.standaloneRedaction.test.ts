import 'fake-indexeddb/auto';
import {
  ClientEvent,
  createClient,
  Direction,
  MatrixEvent,
  MatrixEventEvent,
  Room,
  RoomEvent,
  SyncState,
  ThreadEvent,
} from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import {
  clearRoomCachedContent,
  deleteCacheStoreDb,
  loadCachedRoomEvent,
  loadCachedRoomPaginationToken,
  loadLatestCachedRoomEvents,
  loadLatestCachedThreadEvents,
  revokeCacheStoreWrites,
  revokeRoomCacheStoreWrites,
  openCacheStore,
  resetCacheStoreForTesting,
  saveRoomEventsToCache,
  saveThreadEventsToCache,
} from '../../cache/db';
import {
  persistRoomChunkWithPreferLive,
  persistRoomEventCacheSnapshot,
} from '../../cache/eventRepository';
import { getRoomStandaloneRoots, loadRoomStandaloneRoots } from '../../threads/roomStandaloneRoots';
import { installEventContentGuard } from '../../../matrix/protocol/untrustedContent';
import { getQuotedContent } from '../../../matrix/quotedContent';
import { receiptEventsVersion, receiptReadTs } from '../../../matrix/receiptReadTs';
import { createSyncEngine } from '../syncEngine';

const roomId = '!room:example.org';
const author = '@writer:example.org';
const visitor = '@visitor:elsewhere.org';
const makeRoom = () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: author });
  const room = new Room(roomId, mx, author);
  mx.store.storeRoom(room);
  return { mx, room };
};
const makeEngine = (mx: ReturnType<typeof createClient>) =>
  createSyncEngine({ mx, getPrefetchConfig: () => ({ scope: 'current-room-only' }) });
const text = (id: string, body: string, ts: number) => ({
  event_id: id,
  room_id: roomId,
  sender: author,
  type: 'm.room.message',
  origin_server_ts: ts,
  content: { msgtype: 'm.text', body },
});
const redaction = (id: string, target: string, sender: string, ts: number) =>
  new MatrixEvent({
    event_id: id,
    room_id: roomId,
    sender,
    type: 'm.room.redaction',
    origin_server_ts: ts,
    redacts: target,
    content: { redacts: target },
  });
const rootBodies = (room: Room) =>
  getRoomStandaloneRoots(room).map((root) => root.getContent<{ body?: string }>().body);

it.each(['ClientEvent.Event', 'RoomEvent.Timeline'])(
  '%s keeps an unauthorized detached root redaction out of the cache',
  async (route) => {
    const { mx, room } = makeRoom();
    const engine = makeEngine(mx);
    const { sessionId } = engine;
    const loadRoots = (target: Room) =>
      loadRoomStandaloneRoots({ room: target, sessionId, signal: new AbortController().signal });
    try {
      await saveRoomEventsToCache(sessionId, roomId, [
        text('$keep', 'Keep this root', 100),
        text('$remove', 'Remove this root', 101),
      ]);
      await loadRoots(room);
      expect(rootBodies(room)).toEqual(['Remove this root', 'Keep this root']);
      expect(room.getTimelineForEvent('$keep')).toBeNull();
      expect(room.getTimelineForEvent('$remove')).toBeNull();
      expect(room.findEventById('$keep')).toBe(room.getKnownEvent('$keep'));

      room.currentState.setStateEvents([
        new MatrixEvent({
          event_id: '$member',
          room_id: roomId,
          sender: visitor,
          type: 'm.room.member',
          state_key: visitor,
          content: { membership: 'join' },
        }),
        new MatrixEvent({
          event_id: '$power',
          room_id: roomId,
          sender: author,
          type: 'm.room.power_levels',
          state_key: '',
          content: { redact: 50, users_default: 0 },
        }),
      ]);
      engine.start();
      mx.emit(ClientEvent.Sync, SyncState.Syncing, null, {});
      const denied = redaction('$denied', '$keep', visitor, 102);
      const allowed = redaction('$allowed', '$remove', author, 103);
      // An unauthorized redaction loses its target before cache write-through.
      vi.spyOn(mx, 'supportsThreads').mockReturnValue(route === 'ClientEvent.Event');
      mx.reEmitter.reEmit(room, [RoomEvent.Timeline, RoomEvent.Redaction]);
      await room.addLiveEvents([denied, allowed], { addToState: false });
      if (route === 'ClientEvent.Event') {
        mx.emit(ClientEvent.Event, denied);
        mx.emit(ClientEvent.Event, allowed);
      }
      const liveBodies = rootBodies(room);
      expect(room.findEventById('$remove')?.isRedacted()).toBe(true);

      // The allowed write drains after the denied event would have been queued.
      await vi.waitFor(async () => {
        const { events } = await loadLatestCachedRoomEvents(sessionId, roomId, 10);
        expect(events.map((event) => event.event_id)).toContain('$allowed');
      });
      engine.stop();
      (await openCacheStore(sessionId))?.close();
      resetCacheStoreForTesting();
      const reloaded = makeRoom().room;
      await loadRoots(reloaded);
      expect(rootBodies(reloaded)).toEqual(['Keep this root']);
      expect(liveBodies).toEqual(['Keep this root']);
      expect(denied.getAssociatedId()).toBeUndefined();
      expect(denied.getContent().redacts).toBeUndefined();
    } finally {
      engine.stop();
      await deleteCacheStoreDb(sessionId);
    }
  }
);

it('persists revisions at the live edge without inserting an uncached standalone root into room history', async () => {
  const { mx, room } = makeRoom();
  const engine = makeEngine(mx);
  const { sessionId } = engine;
  const rows = Array.from({ length: 200 }, (_, i) => text(`$row-${i}`, 'cached', 801 + i));
  const remote = text('$remote', 'remote-only', 100);
  room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
  vi.spyOn(mx, 'createMessagesRequest').mockResolvedValueOnce({ start: 'edge', chunk: [remote] });
  try {
    await saveRoomEventsToCache(sessionId, roomId, rows, 'edge');
    await loadRoomStandaloneRoots({ room, sessionId, signal: new AbortController().signal });
    const root = room.getKnownEvent('$remote')!;
    expect(root).toBeDefined();
    expect(room.getKnownEvent('$row-0')).toBeDefined();
    // Opening the root seeds thread metadata without putting it on the room timeline.
    vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(remote);
    room.createThread('$remote', root, [], false);
    await saveThreadEventsToCache(sessionId, roomId, '$remote', [], root.event);
    const loadThread = () => loadLatestCachedThreadEvents(sessionId, roomId, '$remote', 10);
    expect((await loadThread()).rootEvent?.event_id).toBe('$remote');
    expect(room.getUnfilteredTimelineSet().findEventById('$remote')).toBeUndefined();
    mx.reEmitter.reEmit(room, [RoomEvent.Timeline, RoomEvent.Redaction]);
    engine.start();
    mx.emit(ClientEvent.Sync, SyncState.Syncing, null, {});
    const edit = (target: string) =>
      new MatrixEvent({
        ...text(`$edit-${target}`, '* revised', 1001),
        content: {
          msgtype: 'm.text',
          body: '* revised',
          'm.new_content': { msgtype: 'm.text', body: 'revised' },
          'm.relates_to': { rel_type: 'm.replace', event_id: target },
        },
      });
    const edits = [edit('$remote'), edit('$row-0')];
    await room.addLiveEvents(edits, { addToState: false });
    edits.forEach((event) => mx.emit(ClientEvent.Event, event));
    const load = (id: string) => loadCachedRoomEvent(sessionId, roomId, id);
    await vi.waitFor(
      async () => {
        expect((await load('$edit-$remote'))?.origin_server_ts).toBe(1001);
        expect(await load('$remote')).toBeUndefined();
        expect(root.replacingEventId()).toBe('$edit-$remote');
        expect((await load('$row-0'))?.unsigned?.['m.relations']?.['m.replace']?.event_id).toBe(
          '$edit-$row-0'
        );
      },
      { timeout: 5000 }
    );
    const deletions = [
      redaction('$delete-remote', '$remote', author, 1001),
      redaction('$delete-cached', '$row-0', author, 1001),
    ];
    await room.addLiveEvents(deletions, { addToState: false });
    await vi.waitFor(async () => {
      expect((await load('$delete-remote'))?.origin_server_ts).toBe(1001);
      expect((await loadThread()).rootEvent?.unsigned?.redacted_because?.event_id).toBe(
        '$delete-remote'
      );
      expect((await load('$row-0'))?.unsigned?.redacted_because?.event_id).toBe('$delete-cached');
    });
    expect(await load('$remote')).toBeUndefined();
    const { events } = await loadLatestCachedRoomEvents(sessionId, roomId, 220);
    expect(events[0]?.origin_server_ts).toBe(801);
  } finally {
    engine.stop();
    await deleteCacheStoreDb(sessionId);
  }
});

it('does not rewrite a thread-only root into room history after eviction and a live edit', async () => {
  const { mx, room } = makeRoom();
  const engine = makeEngine(mx);
  const { sessionId } = engine;
  const remote = text('$thread-only', 'Before edit', 100);
  room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
  vi.spyOn(mx, 'createMessagesRequest').mockResolvedValueOnce({ start: 'edge', chunk: [remote] });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(remote);
  try {
    await loadRoomStandaloneRoots({ room, sessionId, signal: new AbortController().signal });
    const root = room.getKnownEvent(remote.event_id)!;
    const thread = room.createThread(remote.event_id, root, [], false);
    thread.timelineSet.addLiveEvent(root, { addToState: false });
    await saveThreadEventsToCache(sessionId, roomId, remote.event_id, [], root.event);
    expect(thread.findEventById(remote.event_id)).toBe(root);
    mx.reEmitter.reEmit(room, [RoomEvent.Timeline]);
    engine.start();
    mx.emit(ClientEvent.Sync, SyncState.Syncing, null, {});
    revokeCacheStoreWrites(sessionId);
    expect(room.getKnownEvent(remote.event_id)).toBeUndefined();
    expect(room.findEventById(remote.event_id)).toBe(root);
    expect(room.getUnfilteredTimelineSet().findEventById(remote.event_id)).toBeUndefined();

    const next = new MatrixEvent({
      ...text('$edit', '* Revised', 1001),
      content: {
        msgtype: 'm.text',
        body: '* Revised',
        'm.new_content': { msgtype: 'm.text', body: 'Revised' },
        'm.relates_to': { rel_type: 'm.replace', event_id: remote.event_id },
      },
    });
    await room.addLiveEvents([next], { addToState: false });
    mx.emit(ClientEvent.Event, next);
    await vi.waitFor(
      async () => {
        const snapshot = await loadLatestCachedThreadEvents(sessionId, roomId, remote.event_id, 10);
        expect(snapshot.rootEvent?.unsigned?.['m.relations']?.['m.replace']?.event_id).toBe(
          '$edit'
        );
      },
      { timeout: 5000 }
    );
    expect(await loadCachedRoomEvent(sessionId, roomId, remote.event_id)).toBeUndefined();
  } finally {
    engine.stop();
    await deleteCacheStoreDb(sessionId);
  }
});

it('persists a Classic room page after a cache clear without backfilling thread roots or misplacing its cursor', async () => {
  const { mx, room } = makeRoom();
  const sessionId = 'classic-pagination-after-clear';
  const threadRoot = new MatrixEvent(text('$thread-root', 'Thread only', 100));
  const roomTarget = new MatrixEvent(text('$room-target', 'Older room event', 50));
  const pageStart = new MatrixEvent(text('$page-start', 'First event in the page', 200));
  const threadReplace = new MatrixEvent({
    ...text('$thread-edit', '* New body', 210),
    content: {
      msgtype: 'm.text',
      body: '* New body',
      'm.new_content': { msgtype: 'm.text', body: 'New body' },
      'm.relates_to': { rel_type: 'm.replace', event_id: threadRoot.getId() },
    },
  });
  const roomRedaction = redaction('$room-redaction', '$room-target', author, 220);
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const thread = room.createThread('$thread-root', threadRoot, [], false);
  thread.timelineSet.addLiveEvent(threadRoot, { addToState: false });
  room.getUnfilteredTimelineSet().addLiveEvent(roomTarget, { addToState: false });
  try {
    await saveRoomEventsToCache(sessionId, roomId, [roomTarget.event], 'old');
    await clearRoomCachedContent(sessionId, roomId);
    expect(room.findEventById('$thread-root')).toBe(threadRoot);
    expect(room.getUnfilteredTimelineSet().findEventById('$thread-root')).toBeUndefined();

    await persistRoomEventCacheSnapshot({
      sessionId,
      room,
      events: [pageStart, threadReplace, roomRedaction],
      beforeTokenForEarliest: 'before-page',
    }).write;
    expect(await loadCachedRoomEvent(sessionId, roomId, '$thread-root')).toBeUndefined();
    expect(
      (await loadCachedRoomEvent(sessionId, roomId, '$room-target'))?.unsigned?.redacted_because
        ?.event_id
    ).toBe('$room-redaction');
    expect(await loadCachedRoomPaginationToken(sessionId, roomId, '$room-target')).toBeUndefined();
    expect(await loadCachedRoomPaginationToken(sessionId, roomId, '$page-start')).toBe(
      'before-page'
    );
  } finally {
    await deleteCacheStoreDb(sessionId);
  }
});

it('keeps a thread-only encrypted root out of room history when its key arrives after opening', async () => {
  const { mx, room } = makeRoom();
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const engine = makeEngine(mx);
  const { sessionId } = engine;
  const root = room.addKnownEvent(
    new MatrixEvent({
      ...text('$filtered', '', 100),
      type: 'm.room.encrypted',
      content: { ciphertext: 'encrypted', algorithm: 'm.megolm.v1.aes-sha2' },
    })
  );
  const thread = room.createThread('$filtered', root, [], false);
  thread.timelineSet.addLiveEvent(root, { addToState: false });
  mx.reEmitter.reEmit(room, [RoomEvent.Timeline]);
  engine.start();
  mx.emit(ClientEvent.Sync, SyncState.Syncing, null, {});
  try {
    engine.persist.forRoom(room).persistThreadEventCache('$filtered', [root], root);
    await vi.waitFor(async () =>
      expect(
        (await loadLatestCachedThreadEvents(sessionId, roomId, '$filtered', 10)).rootEvent?.type
      ).toBe('m.room.encrypted')
    );
    root['setClearData']({
      clearEvent: { type: 'm.room.message', content: { msgtype: 'm.text', body: 'decoded' } },
    });
    mx.emit(MatrixEventEvent.Decrypted, root);
    await room.addLiveEvents([new MatrixEvent(text('$live', 'live', 1000))], { addToState: false });
    await vi.waitFor(async () =>
      expect((await loadCachedRoomEvent(sessionId, roomId, '$live'))?.event_id).toBe('$live')
    );
    expect(await loadCachedRoomEvent(sessionId, roomId, '$filtered')).toBeUndefined();
  } finally {
    engine.stop();
    await deleteCacheStoreDb(sessionId);
  }
});

it('prunes guarded agent content and bundled edits before a server tombstone reaches the cache', async () => {
  const { mx, room } = makeRoom();
  const sessionId = 'promoted-tombstone';
  installEventContentGuard();
  const sender = '@mindroom_helper:example.org';
  const raw = {
    ...text('$root', 'deleted sample', 100),
    sender,
    content: {
      msgtype: 'm.text',
      body: 'deleted sample',
      'io.mindroom.tool_trace': { v: 3, entries: [] },
    },
  };
  const edit = {
    ...text('$edit', '* deleted edit', 101),
    sender,
    content: {
      'm.new_content': { msgtype: 'm.text', body: 'deleted edit' },
      'm.relates_to': { rel_type: 'm.replace', event_id: '$root' },
    },
  };
  const unsigned = { 'm.relations': { 'm.replace': edit } };
  const map = mx.getEventMapper({ decrypt: false });
  const root = room.addKnownEvent(map({ ...raw, unsigned }));
  expect(root.getOriginalContent().body).toBe('deleted sample');
  expect(root.getOriginalContent()).not.toBe(root.event.content);
  expect(getQuotedContent(room, '$root', root).body).toBe('deleted edit');
  const tombstone = {
    ...raw,
    content: {},
    unsigned: {
      redacted_because: {
        ...text('$redaction', '', 101),
        type: 'm.room.redaction',
        redacts: '$root',
        content: {},
        unsigned: {},
      },
    },
  };
  try {
    const mapped = map(tombstone);
    expect(mapped).toBe(root);
    expect(mapped.isRedacted()).toBe(true);
    expect(mapped.getContent().body).toBeUndefined();
    expect(mapped.event.content?.body).toBeUndefined();
    expect(getQuotedContent(room, '$root', mapped).body).toBeUndefined();
    expect(mapped.getUnsigned()['m.relations']?.['m.replace']).toBeUndefined();
    expect(unsigned['m.relations']['m.replace']).toBe(edit);
    // A stale copy mapped later cannot put the old bundle back either.
    expect(map({ ...raw, unsigned })).toBe(mapped);
    expect(mapped.getUnsigned()['m.relations']?.['m.replace']).toBeUndefined();
    expect(room.getTimelineForEvent('$root')).toBeNull();
    room.addEventsToTimeline([mapped], true, false, room.getLiveTimeline());
    expect(room.getTimelineForEvent('$root')).toBe(room.getLiveTimeline());
    expect(room.getKnownEvent('$root')).toBeUndefined();
    await persistRoomChunkWithPreferLive({
      mx,
      room,
      sessionId,
      chunk: [tombstone],
      mappedEvents: [mapped],
    });
    const saved = await loadCachedRoomEvent(sessionId, roomId, '$root');
    expect(saved?.unsigned?.redacted_because?.event_id).toBe('$redaction');
    expect(saved?.content).toEqual({});
    expect(saved?.unsigned?.['m.relations']?.['m.replace']).toBeUndefined();
  } finally {
    await deleteCacheStoreDb(sessionId);
  }
});

it('invalidates an asked-for receipt target when a catalog gains or loses it with no mounted reader', async () => {
  const { room } = makeRoom();
  const sessionId = 'known-root-receipt';
  const read = () => receiptReadTs(room, room, '$past', 200);
  try {
    expect(read()).toBe(200);
    const before = receiptEventsVersion(room);
    await saveRoomEventsToCache(
      sessionId,
      roomId,
      [text('$past', 'past', 100), text('$unasked', 'other', 101)],
      null
    );
    await loadRoomStandaloneRoots({ room, sessionId, signal: new AbortController().signal });
    expect(receiptEventsVersion(room)).toBe(before + 1);
    expect(read()).toBe(100);
    revokeRoomCacheStoreWrites(sessionId, roomId);
    expect(room.getKnownEvent('$past')).toBeUndefined();
    expect(room.getKnownEvent('$unasked')).toBeUndefined();
    expect(getRoomStandaloneRoots(room)).toEqual([]);
    expect(receiptEventsVersion(room)).toBe(before + 2);
    expect(read()).toBe(200);
  } finally {
    await deleteCacheStoreDb(sessionId);
  }
});

it.each(['room cache clear', 'session revocation', 'engine stop', 'forgotten room'] as const)(
  'releases known events that were never in Compact on %s',
  async (reason) => {
    const { mx, room } = makeRoom();
    const engine = makeEngine(mx);
    const reply = {
      ...text('$reply', 'reply', 105),
      content: {
        msgtype: 'm.text',
        body: 'reply',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    };
    const root = {
      ...text('$root', 'root', 100),
      unsigned: {
        'm.relations': { 'm.thread': { count: 1, latest_event: reply } },
      },
    };
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(root);
    vi.spyOn(mx, 'getOrCreateFilter').mockResolvedValue('thread-filter');
    vi.spyOn(mx, 'createMessagesRequest').mockResolvedValue({
      start: '',
      chunk: [structuredClone(root)],
    });
    engine.start();
    try {
      await room.fetchRoomThreads();
      const thread = room.getThread('$root')!;
      thread.addEvents([mx.getEventMapper()(reply)], false);
      const deleted = vi.fn();
      room.on(ThreadEvent.Delete, deleted);
      await room.addLiveEvents([redaction('$delete', '$reply', author, 110)], {
        addToState: false,
      });
      expect(deleted).toHaveBeenCalledOnce();
      expect(room.getKnownEvent('$root')).toBe(thread.rootEvent);
      expect(room.getTimelineForEvent('$root')).toBeNull();
      // The pin refresh can independently register a tombstone.
      room.addKnownEvent(
        new MatrixEvent({
          ...text('$pin', '', 90),
          unsigned: {
            redacted_because: {
              ...text('$pin-deleted', '', 91),
              type: 'm.room.redaction',
              redacts: '$pin',
              unsigned: {},
            },
          },
        })
      );
      expect(getRoomStandaloneRoots(room)).toEqual([]);

      if (reason === 'room cache clear') {
        await clearRoomCachedContent(engine.sessionId, roomId);
      } else if (reason === 'session revocation') {
        revokeRoomCacheStoreWrites(engine.sessionId, '!unrelated:example.org');
        expect(room.getKnownEvent('$root')).toBeDefined();
        revokeCacheStoreWrites(engine.sessionId);
      } else if (reason === 'engine stop') engine.stop();
      else {
        mx.store.removeRoom(roomId);
        mx.emit(ClientEvent.DeleteRoom, roomId);
      }
      expect(room.findEventById('$root')).toBeUndefined();
      expect(room.findEventById('$pin')).toBeUndefined();
    } finally {
      engine.stop();
      await deleteCacheStoreDb(engine.sessionId);
    }
  }
);
