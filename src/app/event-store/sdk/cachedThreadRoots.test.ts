import { createClient, MatrixEvent, Room, ThreadEvent, type MatrixClient } from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  adoptCachedThreadRoot,
  requestCachedThreadRoot,
  saveThreadRoot,
} from './cachedThreadRoots';
import type { EnginePersistFacade } from '../engine/enginePersistFacade';

const cache = vi.hoisted(() => ({ load: vi.fn() }));

vi.mock('../cache/eventCacheEditUtils', () => ({ hydrateCachedEvents: vi.fn() }));
vi.mock('../cache/eventRepository', () => ({
  loadCachedThreadRootsByIds: cache.load,
  createPreferLiveEventMapper:
    (_room: Room, map: (raw: { event_id?: string }) => MatrixEvent) =>
    (raw: { event_id?: string }) =>
      map(raw),
}));

type FakeThread = {
  rootEvent?: MatrixEvent;
  setEventMetadata: ReturnType<typeof vi.fn>;
  emit: ReturnType<typeof vi.fn>;
};

const fakeEvent = (eventId: string) =>
  ({
    getId: () => eventId,
    isSending: () => false,
    isDecryptionFailure: () => false,
    isBeingDecrypted: () => false,
  }) as unknown as MatrixEvent;

const makeRoom = (threads: Record<string, FakeThread>) =>
  ({
    roomId: '!room:example.org',
    getThread: (id: string) => threads[id] ?? null,
    getThreads: () => Object.entries(threads).map(([id, thread]) => ({ id, ...thread })),
  }) as unknown as Room;

const makeThread = (rootEvent?: MatrixEvent): FakeThread => ({
  rootEvent,
  setEventMetadata: vi.fn(),
  emit: vi.fn(),
});

const mx = {
  getEventMapper: () => (raw: { event_id?: string }) => fakeEvent(raw.event_id ?? ''),
} as unknown as MatrixClient;

describe('cached thread roots', () => {
  beforeEach(() => {
    cache.load.mockReset();
  });

  it('gives a rootless thread its cached root and announces the change', () => {
    const thread = makeThread();
    const root = fakeEvent('$root');
    adoptCachedThreadRoot(makeRoom({ $root: thread }), root);

    expect(thread.rootEvent).toBe(root);
    expect(thread.setEventMetadata).toHaveBeenCalledWith(root);
    expect(thread.emit).toHaveBeenCalledWith(ThreadEvent.Update, thread);
  });

  it('applies a disk-restored root summary to a real SDK thread without network access', async () => {
    const previousSupport = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    const fetchFn = vi.fn<typeof fetch>();
    const userId = '@alice:example.org';
    const client = createClient({ baseUrl: 'https://example.org', userId, fetchFn });
    vi.spyOn(client, 'supportsThreads').mockReturnValue(true);
    const room = new Room('!room:example.org', client, userId, { timelineSupport: true });
    client.store.storeRoom(room);
    try {
      const rootId = '$root';
      const reply = new MatrixEvent({
        event_id: '$reply',
        room_id: room.roomId,
        sender: '@bob:example.org',
        type: 'm.room.message',
        origin_server_ts: 2,
        content: {
          body: 'Cached reply',
          msgtype: 'm.text',
          'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
        },
      });
      await room.addLiveEvents([reply], { fromCache: true, addToState: false });
      const thread = room.getThread(rootId)!;
      expect(thread.length).toBe(1);
      expect(thread.hasCurrentUserParticipated).toBe(false);
      const root = new MatrixEvent({
        ...reply.event,
        event_id: rootId,
        sender: userId,
        origin_server_ts: 1,
        content: { body: 'Root restored from disk', msgtype: 'm.text' },
        unsigned: {
          'm.relations': {
            'm.thread': { count: 12, current_user_participated: true, latest_event: reply.event },
          },
        },
      });

      adoptCachedThreadRoot(room, root);
      expect(thread.rootEvent).toBe(root);
      expect(thread.length).toBe(12);
      expect(thread.hasCurrentUserParticipated).toBe(true);
      expect(thread.replyToEvent).toBe(reply);
      expect(fetchFn).not.toHaveBeenCalled();
    } finally {
      client.stopClient();
      Thread.hasServerSideSupport = previousSupport;
    }
  });

  it('leaves a thread that already has its root alone', () => {
    const live = fakeEvent('$root');
    const thread = makeThread(live);
    adoptCachedThreadRoot(makeRoom({ $root: thread }), fakeEvent('$root'));

    expect(thread.rootEvent).toBe(live);
    expect(thread.emit).not.toHaveBeenCalled();
  });

  it('reads a room once for the rows that ask together and adopts every rootless thread', async () => {
    const first = makeThread();
    const second = makeThread();
    const rooted = makeThread(fakeEvent('$rooted'));
    const room = makeRoom({ $first: first, $second: second, $rooted: rooted });
    cache.load.mockResolvedValue([
      { rootEvent: { event_id: '$first' } },
      { rootEvent: { event_id: '$second' } },
      { rootEvent: { event_id: '$rooted' } },
      { rootEvent: { event_id: '$unknown' } },
    ]);

    requestCachedThreadRoot(mx, 'session', room, '$first');
    requestCachedThreadRoot(mx, 'session', room, '$first');
    await vi.waitFor(() => expect(second.rootEvent?.getId()).toBe('$second'));

    expect(cache.load).toHaveBeenCalledOnce();
    expect(cache.load).toHaveBeenCalledWith('session', '!room:example.org', ['$first', '$second']);
    expect(first.rootEvent?.getId()).toBe('$first');
    expect(rooted.emit).not.toHaveBeenCalled();

    // A thread asked about before is not read again on this page.
    requestCachedThreadRoot(mx, 'session', room, '$first');
    await Promise.resolve();
    expect(cache.load).toHaveBeenCalledOnce();
  });

  it('drains requests arriving mid-flight without overlapping reads or replacing a live root', async () => {
    const first = makeThread();
    const threadMap: Record<string, FakeThread> = { $first: first };
    const room = makeRoom(threadMap);
    type Roots = { rootEvent: { event_id: string } }[];
    let finishRead!: (roots: Roots) => void;
    const read = new Promise<Roots>((resolve) => {
      finishRead = resolve;
    });
    cache.load
      .mockReturnValueOnce(read)
      .mockResolvedValueOnce([{ rootEvent: { event_id: '$later' } }]);
    requestCachedThreadRoot(mx, 'session', room, '$first');
    await vi.waitFor(() => expect(cache.load).toHaveBeenCalledOnce());

    const later = makeThread();
    threadMap.$later = later;
    requestCachedThreadRoot(mx, 'session', room, '$later');
    await Promise.resolve();
    expect(cache.load).toHaveBeenCalledOnce();

    const live = fakeEvent('$first');
    first.rootEvent = live;
    finishRead([{ rootEvent: { event_id: '$first' } }]);
    await vi.waitFor(() => expect(later.rootEvent?.getId()).toBe('$later'));
    expect(cache.load.mock.calls).toEqual([
      ['session', room.roomId, ['$first']],
      ['session', room.roomId, ['$later']],
    ]);
    expect(first.rootEvent).toBe(live);
    expect(first.emit).not.toHaveBeenCalled();
  });

  it('saves a root once and never writes back a root it took from the cache', () => {
    const persist = { persistThreadEventCache: vi.fn() } as unknown as EnginePersistFacade;
    const room = makeRoom({ $root: makeThread() });
    const live = fakeEvent('$live');
    saveThreadRoot(persist, room, '$live', live);
    saveThreadRoot(persist, room, '$live', live);
    expect(persist.persistThreadEventCache).toHaveBeenCalledOnce();
    expect(persist.persistThreadEventCache).toHaveBeenCalledWith(room, '$live', [], live);

    const cached = fakeEvent('$root');
    adoptCachedThreadRoot(room, cached);
    saveThreadRoot(persist, room, '$root', cached);
    expect(persist.persistThreadEventCache).toHaveBeenCalledOnce();
  });
});
