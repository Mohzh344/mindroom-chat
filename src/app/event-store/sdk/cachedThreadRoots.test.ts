import { createClient, MatrixEvent, Room, type MatrixClient } from 'matrix-js-sdk';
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
  adoptCachedRoot: ReturnType<typeof vi.fn<(root: MatrixEvent) => void>>;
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

const makeThread = (rootEvent?: MatrixEvent): FakeThread => {
  const thread: FakeThread = {
    rootEvent,
    adoptCachedRoot: vi.fn((root: MatrixEvent) => {
      thread.rootEvent = root;
    }),
  };
  return thread;
};

const mx = {
  getEventMapper: () => (raw: { event_id?: string }) => fakeEvent(raw.event_id ?? ''),
} as unknown as MatrixClient;

describe('cached thread roots', () => {
  beforeEach(() => {
    cache.load.mockReset();
  });

  it('delegates cached root adoption to the SDK thread', () => {
    const thread = makeThread();
    const root = fakeEvent('$root');
    adoptCachedThreadRoot(makeRoom({ $root: thread }), root);

    expect(thread.rootEvent).toBe(root);
    expect(thread.adoptCachedRoot).toHaveBeenCalledExactlyOnceWith(root);
  });

  it.each(['no revision', 'newer edit', 'older edit', 'redaction'] as const)(
    'restores a real thread summary from disk without network access (%s)',
    async (revision) => {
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
        const replyId = '$reply';
        const sender = '@bob:example.org';
        const rawReply = {
          event_id: replyId,
          room_id: room.roomId,
          sender,
          type: 'm.room.message',
          origin_server_ts: 2,
          content: {
            body: 'partial',
            msgtype: 'm.text',
            'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
          },
          unsigned: {},
        };
        const edit = (body: string, ts: number) => ({
          event_id: `$edit-${ts}`,
          room_id: room.roomId,
          sender,
          type: 'm.room.message',
          origin_server_ts: ts,
          content: {
            'm.relates_to': { rel_type: 'm.replace', event_id: replyId },
            'm.new_content': { body, msgtype: 'm.text' },
            body: `* ${body}`,
            msgtype: 'm.text',
          },
        });
        const reply = new MatrixEvent(rawReply);
        await room.addLiveEvents([reply], { fromCache: true, addToState: false });
        const thread = room.getThread(rootId)!;
        expect(thread.length).toBe(1);
        expect(thread.hasCurrentUserParticipated).toBe(false);
        if (revision === 'older edit') reply.makeReplaced(new MatrixEvent(edit('v2', 300)));
        const bundledEdit = revision === 'newer edit' ? edit('finished', 300) : edit('v1', 200);
        const latest = {
          ...rawReply,
          unsigned:
            revision === 'redaction'
              ? {
                  redacted_because: {
                    event_id: '$redaction',
                    type: 'm.room.redaction',
                    sender,
                    origin_server_ts: 400,
                    content: {},
                    unsigned: {},
                  },
                }
              : revision === 'no revision'
                ? {}
                : { 'm.relations': { 'm.replace': bundledEdit } },
        };
        expect(thread.replyToEvent?.getContent().body).toBe(revision === 'older edit' ? 'v2' : 'partial');
        const root = new MatrixEvent({
          ...rawReply,
          event_id: rootId,
          sender: userId,
          origin_server_ts: 1,
          content: { body: 'Root restored from disk', msgtype: 'm.text' },
          unsigned: {
            'm.relations': {
              'm.thread': { count: 12, current_user_participated: true, latest_event: latest },
            },
          },
        });

        adoptCachedThreadRoot(room, root);
        expect(thread.rootEvent).toBe(root);
        expect(thread.length).toBe(12);
        expect(thread.hasCurrentUserParticipated).toBe(true);
        const timelineReply = thread.findEventById(replyId);
        expect(timelineReply).toBe(reply);
        if (revision === 'redaction') {
          expect(timelineReply?.isRedacted()).toBe(true);
          expect(timelineReply?.getContent().body).toBeUndefined();
        } else {
          const body = revision === 'newer edit' ? 'finished' : revision === 'older edit' ? 'v2' : 'partial';
          expect(thread.replyToEvent?.getContent().body).toBe(body);
          expect(timelineReply?.getContent().body).toBe(body);
        }
        expect(fetchFn).not.toHaveBeenCalled();
      } finally {
        client.stopClient();
        Thread.hasServerSideSupport = previousSupport;
      }
    }
  );

  it('leaves a thread that already has its root alone', () => {
    const live = fakeEvent('$root');
    const thread = makeThread(live);
    adoptCachedThreadRoot(makeRoom({ $root: thread }), fakeEvent('$root'));

    expect(thread.rootEvent).toBe(live);
    expect(thread.adoptCachedRoot).not.toHaveBeenCalled();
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
    expect(rooted.adoptCachedRoot).not.toHaveBeenCalled();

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
    expect(first.adoptCachedRoot).not.toHaveBeenCalled();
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
