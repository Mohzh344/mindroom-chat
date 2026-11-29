import 'fake-indexeddb/auto';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { Direction, MatrixClient, MatrixEvent, Room, type IEvent } from 'matrix-js-sdk';
import type { CryptoBackend } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { Thread } from 'matrix-js-sdk/lib/models/thread';
import { afterEach, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { createSyncEngine } from '../../event-store/engine/syncEngine';
import { SyncEngineProvider } from '../../event-store/engine/engineContext';
import {
  clearRoomCachedContent,
  deleteCacheStoreDb,
  loadLatestCachedThreadEvents,
  saveRoomEventsToCache,
  saveThreadEventsToCache,
} from '../../event-store/cache/db';
import * as eventRepository from '../../event-store/cache/eventRepository';
import { loadRoomThreads } from '../../event-store/threads/roomThreadList';
import { createThreadRecordChanges } from '../../event-store/threads/threadRecord';
import { buildCompactThreadRootData } from '../../event-store/threads/compactThreadRootData';
import { listenThreadOverview } from './threadOverviewRefreshCounter';
import { useRoomThreadList } from './useRoomThreadList';
import {
  bundledReply,
  createListingRoom,
  listedRoot,
  listInPages,
  roomId,
  userId,
} from './useRoomThreadList.test.shared';

/** Roots whose revision the hook computed, in order. */
const revisedRoots: string[] = [];
/** Makes the next revision throw. */
let failNextRevision = false;
vi.mock('../../event-store/cache/eventRepository', async (original) => {
  const actual = await original<typeof import('../../event-store/cache/eventRepository')>();
  return {
    ...actual,
    serializeThreadCacheEvents: (...args: Parameters<typeof actual.serializeThreadCacheEvents>) => {
      revisedRoots.push(args[2]?.getId() ?? '');
      if (failNextRevision) {
        failNextRevision = false;
        throw new Error('Unreadable root');
      }
      return actual.serializeThreadCacheEvents(...args);
    },
  };
});

/** No listener marks it, so each build checks every thread. */
const changes = createThreadRecordChanges();
let renderer: ReactTestRenderer | undefined;
let sessionId: string;
const originalListSupport = Thread.hasServerSideListSupport;

afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  if (sessionId) await deleteCacheStoreDb(sessionId);
  Thread.hasServerSideListSupport = originalListSupport;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Saving 400 threads through fake-indexeddb and restoring them takes about 2 s alone; on a busy
// machine it passed the 5 s default, and the timed-out run kept working into the next tests.
it('restores 400 cached threads while only one is in the SDK and discovery is pending', async () => {
  const fetchFn = vi.fn(() => Promise.reject(new TypeError('Offline')));
  class OfflineClient extends MatrixClient {
    constructor() {
      super({ baseUrl: 'https://example.org', userId, fetchFn });
      this.clientOpts = { threadSupport: true };
    }
  }
  const mx = new OfflineClient();
  mx.threadSupportPending = new Promise(() => {});
  const room = new Room(roomId, mx, userId, { timelineSupport: true });
  room.setMaxListeners(500);
  mx.store.storeRoom(room);
  const engine = createSyncEngine({ mx });
  sessionId = engine.sessionId;
  const roots = Array.from({ length: 400 }, (_, index): Partial<IEvent> => {
    const reply = {
      event_id: `$reply-${index}`,
      room_id: roomId,
      sender: userId,
      origin_server_ts: 2000 + index,
      type: 'm.room.message',
      content: {
        msgtype: 'm.text',
        body: `Reply ${index}`,
        'm.relates_to': {
          rel_type: 'm.thread',
          event_id: `$root-${index}`,
        },
      },
    };
    return {
      event_id: `$root-${index}`,
      room_id: roomId,
      sender: userId,
      origin_server_ts: 1000 + index,
      type: 'm.room.message',
      content: { msgtype: 'm.text', body: `Thread ${index}` },
      unsigned: {
        'm.relations': {
          'm.thread': { count: 1, current_user_participated: true, latest_event: reply },
        },
      },
    };
  });
  await Promise.all(
    roots.map(async (root, index) => {
      // Historical pagination can save the reply before encountering the root.
      if (index % 2 === 0) {
        const reply = root.unsigned!['m.relations']!['m.thread']!.latest_event as IEvent;
        // A root cached before its first reply has no server thread bundle.
        root.unsigned = {};
        await saveRoomEventsToCache(sessionId, roomId, [root]);
        await saveThreadEventsToCache(sessionId, roomId, root.event_id!, [
          reply,
          {
            event_id: `$reaction-${index}`,
            room_id: roomId,
            sender: userId,
            origin_server_ts: 3000 + index,
            type: 'm.reaction',
            content: {
              'm.relates_to': { rel_type: 'm.annotation', event_id: reply.event_id, key: '👍' },
            },
          },
        ]);
      } else {
        await saveThreadEventsToCache(sessionId, roomId, root.event_id!, [], root);
      }
    })
  );
  await saveThreadEventsToCache(sessionId, '!another:example.org', '$foreign', [], {
    ...roots[0],
    event_id: '$foreign',
    room_id: '!another:example.org',
  });
  const liveRoot = new MatrixEvent({
    ...roots[399],
    content: { msgtype: 'm.text', body: 'Newer live title' },
  });
  room.processThreadRoots([liveRoot], false);
  expect(room.getThreads()).toHaveLength(1);
  let ids: string[] = [];
  function Harness() {
    const { threads } = useRoomThreadList(room, true, changes, 0);
    ids = buildCompactThreadRootData({
      room,
      threads,
      visibleIds: [],
      visibleIndexMap: new Map(),
      visibleBodyMap: new Map(),
    }).ids;
    return null;
  }
  await act(async () => {
    renderer = create(
      <MatrixClientProvider value={mx}>
        <SyncEngineProvider engine={engine}>
          <Harness />
        </SyncEngineProvider>
      </MatrixClientProvider>
    );
  });
  await vi.waitFor(
    async () => {
      await act(async () => {});
      expect(ids).toHaveLength(400);
    },
    { timeout: 20_000 }
  );
  expect(new Set(ids)).toEqual(new Set(roots.map((root) => root.event_id)));
  expect(fetchFn).not.toHaveBeenCalled();
  expect(room.getLiveTimeline().getEvents()).toHaveLength(0);
  expect(room.getThread('$root-399')?.rootEvent).toBe(liveRoot);
  expect(liveRoot.getContent().body).toBe('Newer live title');
  expect(room.getThread('$root-0')?.replyToEvent?.getId()).toBe('$reply-0');
  expect(room.getThread('$root-0')?.initialEventsFetched).toBe(false);
  expect(room.getThread('$root-1')?.events).toHaveLength(0);
}, 30_000);

type Engine = ReturnType<typeof createSyncEngine>;
type RootSave = Parameters<ReturnType<Engine['persist']['forRoom']>['persistThreadEventCache']>;

const setUpRoom = () => {
  const fixture = createListingRoom();
  sessionId = fixture.engine.sessionId;
  return fixture;
};

/** Calls `record` with each root save as it starts, then saves. */
const recordSaves = (engine: Engine, record: (...args: RootSave) => void) => {
  const forRoom = engine.persist.forRoom.bind(engine.persist);
  vi.spyOn(engine.persist, 'forRoom').mockImplementation((target) => {
    const persist = forRoom(target);
    return {
      ...persist,
      persistThreadEventCache: (...args) => {
        record(...args);
        return persist.persistThreadEventCache(...args);
      },
    };
  });
};

const encryptedListedRoot = (eventId: string) =>
  new MatrixEvent({
    event_id: eventId,
    room_id: roomId,
    sender: userId,
    origin_server_ts: 1000,
    type: 'm.room.encrypted',
    content: { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: eventId },
  });

const rootEdit = (eventId: string, body: string) =>
  new MatrixEvent({
    event_id: '$edit',
    room_id: roomId,
    sender: userId,
    origin_server_ts: 2000,
    type: 'm.room.message',
    content: {
      msgtype: 'm.text',
      body: `* ${body}`,
      'm.new_content': { msgtype: 'm.text', body },
      'm.relates_to': { rel_type: 'm.replace', event_id: eventId },
    },
  });

/** Decrypts `event` to a message with `content` once it settles; a rejected one fails it. */
const decryptEvent = (event: MatrixEvent, content: Promise<object>) =>
  event.attemptDecryption({
    decryptEvent: async () => ({
      clearEvent: { room_id: roomId, type: 'm.room.message', content: await content },
    }),
  } as unknown as CryptoBackend);

/** Shows the room's thread list; `list.current` is the hook's latest result. */
const showList = (mx: MatrixClient, engine: Engine, room: Room, uncommittedBackPeek = false) => {
  type ListProps = { enabled: boolean; peek: boolean };
  let props: ListProps = { enabled: true, peek: uncommittedBackPeek };
  const list: { current?: ReturnType<typeof useRoomThreadList> } = {};
  function Harness({ enabled, peek }: ListProps) {
    list.current = useRoomThreadList(room, enabled, changes, 0, peek);
    return null;
  }
  const render = () => (
    <MatrixClientProvider value={mx}>
      <SyncEngineProvider engine={engine}>
        <Harness {...props} />
      </SyncEngineProvider>
    </MatrixClientProvider>
  );
  act(() => {
    renderer = create(render());
  });
  const update = (next: Partial<ListProps>) => {
    props = { ...props, ...next };
    act(() => renderer?.update(render()));
  };
  return Object.assign(list, {
    commit: () => update({ peek: false }),
    pause: () => update({ peek: true }),
    setEnabled: (enabled: boolean) => update({ enabled }),
  });
};

const closeList = async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
};

/** Whether a saved root and its edit were readable when saved. */
const describeSave = (root: MatrixEvent | null | undefined) => {
  const edit = root?.replacingEvent();
  const state = (event: MatrixEvent) => (event.isDecryptionFailure() ? 'undecrypted' : 'readable');
  return root ? [state(root), ...(edit ? [`${state(edit)} edit`] : [])].join(', ') : '';
};

/** Each change made between the list's first and second page, and the saves it leads to. */
const changesBeforeLaterPage = {
  none: ['readable'],
  edit: ['readable', 'readable, readable edit'],
  redaction: ['readable', 'readable'],
  decryption: ['undecrypted', 'readable'],
  'bundled reply': ['readable', 'readable'],
  'edit decryption': ['readable, undecrypted edit', 'readable, readable edit'],
};

it.each(Object.keys(changesBeforeLaterPage) as (keyof typeof changesBeforeLaterPage)[])(
  'saves server-listed roots, and again when one changes before a later page, without claiming replies downloaded (change: %s)',
  async (change) => {
    const { mx, room, engine } = setUpRoom();
    const saves: string[] = [];
    recordSaves(engine, (_threadId, _replies, root) => saves.push(describeSave(root)));
    const root =
      change === 'decryption'
        ? encryptedListedRoot('$listed')
        : listedRoot('$listed', 'Listed by server');
    if (change === 'decryption') {
      await decryptEvent(root, Promise.reject(new Error('Missing key')));
    }
    if (change === 'bundled reply') root.setUnsigned(bundledReply('$reply-1', '$listed'));
    const encryptedEdit =
      change === 'edit decryption'
        ? new MatrixEvent({
            event_id: '$edit',
            room_id: roomId,
            sender: userId,
            origin_server_ts: 2000,
            type: 'm.room.encrypted',
            content: {
              algorithm: 'm.megolm.v1.aes-sha2',
              ciphertext: 'edit',
              'm.relates_to': { rel_type: 'm.replace', event_id: '$listed' },
            },
          })
        : undefined;
    if (encryptedEdit) {
      await decryptEvent(encryptedEdit, Promise.reject(new Error('Missing key')));
      root.makeReplaced(encryptedEdit);
    }
    if (change !== 'none') {
      const timeline = listInPages(room);
      let changed = false;
      vi.spyOn(mx, 'paginateEventTimeline').mockImplementation(async () => {
        if (changed) {
          // A further unchanged page must not rewrite all restored roots.
          timeline.setPaginationToken(null, Direction.Backward);
          return false;
        }
        // First progress callback has already saved this same root.
        await vi.waitFor(() => expect(saves).toHaveLength(1));
        // What the first save holds, so that the later one is seen to replace it.
        await vi.waitFor(async () => {
          const first = await loadLatestCachedThreadEvents(sessionId, roomId, '$listed', 1);
          if (change === 'bundled reply')
            expect(first.events.map((event) => event.event_id)).toEqual(['$reply-1']);
          if (change === 'edit decryption')
            expect(JSON.stringify(first.rootEvent)).toContain('$edit');
        });
        changed = true;
        if (change === 'edit') {
          root.makeReplaced(rootEdit('$listed', 'Newer server title'));
        } else if (change === 'redaction') {
          root.makeRedacted(
            new MatrixEvent({
              event_id: '$redaction',
              room_id: roomId,
              sender: userId,
              origin_server_ts: 2000,
              type: 'm.room.redaction',
              redacts: '$listed',
              content: { redacts: '$listed' },
            }),
            room
          );
        } else if (change === 'decryption') {
          await decryptEvent(root, Promise.resolve({ body: 'Clear title' }));
        } else if (change === 'bundled reply') {
          // The list's later page carries the root again, with a newer reply in its summary.
          root.setUnsigned(bundledReply('$reply-2', '$listed'));
        } else {
          await decryptEvent(
            encryptedEdit!,
            Promise.resolve(rootEdit('$listed', 'Newer title').getContent())
          );
        }
        timeline.setPaginationToken('unchanged-page', Direction.Backward);
        return true;
      });
    }
    vi.spyOn(room, 'fetchRoomThreads').mockImplementation(async () => {
      room.processThreadRoots([root], false);
    });
    const list = showList(mx, engine, room);
    await vi.waitFor(async () => {
      await act(async () => {});
      const cached = await loadLatestCachedThreadEvents(sessionId, roomId, '$listed', 1);
      expect(cached.rootEvent).toBeDefined();
      const saved = JSON.stringify(cached.rootEvent);
      if (change === 'edit') expect(saved).toContain('Newer server title');
      else if (change === 'redaction')
        expect(cached.rootEvent?.unsigned?.redacted_because).toBeTruthy();
      else if (change === 'bundled reply') expect(saved).toContain('$reply-2');
      else if (change === 'edit decryption') expect(saved).toContain('$edit');
      else if (change === 'none') expect(cached.rootEvent?.content?.body).toBe('Listed by server');
      // The listed reply is kept as an edit target, not as downloaded history.
      expect(cached.events.map((event) => event.event_id)).toEqual(
        change === 'bundled reply' ? ['$reply-2'] : []
      );
      expect(cached.tailLoaded).toBe(false);
      expect(cached.snapshotComplete).toBe(false);
      expect(list.current?.loading).toBe(false);
    });
    expect(saves).toEqual(changesBeforeLaterPage[change]);
    // The decrypted edit is one the root shows.
    if (change === 'edit decryption') expect(root.getContent().body).toBe('Newer title');
  }
);

it('does not scan or persist roots on pause; catches changes when the overview resumes', async () => {
  const { mx, room, engine } = setUpRoom();
  let saves = 0;
  recordSaves(engine, () => (saves += 1));
  const root = listedRoot('$listed', 'Cached title');
  const timeline = listInPages(room);
  let finishLastPage!: (more: boolean) => void;
  let pages = 0;
  vi.spyOn(mx, 'paginateEventTimeline').mockImplementation(async () => {
    pages += 1;
    if (pages > 1) return new Promise<boolean>((resolve) => (finishLastPage = resolve));
    await vi.waitFor(() => expect(saves).toBe(1));
    // This page lists the root with a newer title.
    root.makeReplaced(rootEdit('$listed', 'Listed title'));
    timeline.setPaginationToken('older-page', Direction.Backward);
    return true;
  });
  vi.spyOn(room, 'fetchRoomThreads').mockImplementation(async () => {
    room.processThreadRoots([root], false);
  });
  const list = showList(mx, engine, room);
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(pages).toBe(2);
  });
  const revised = revisedRoots.length;
  list.pause();
  expect(revisedRoots).toHaveLength(revised);
  expect(saves).toBe(1);
  await act(async () => {
    timeline.setPaginationToken(null, Direction.Backward);
    finishLastPage(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(revisedRoots).toHaveLength(revised);
  expect(saves).toBe(1);

  list.commit();
  await vi.waitFor(async () => {
    expect(saves).toBe(2);
    const cached = await loadLatestCachedThreadEvents(sessionId, roomId, '$listed', 1);
    expect(JSON.stringify(cached.rootEvent)).toContain('Listed title');
  });
});

it('keeps a loaded list free of errors when checking its roots at the end fails', async () => {
  const { mx, room, engine } = setUpRoom();
  const root = listedRoot('$listed');
  const timeline = listInPages(room);
  vi.spyOn(mx, 'paginateEventTimeline').mockImplementation(async () => {
    timeline.setPaginationToken(null, Direction.Backward);
    failNextRevision = true;
    return false;
  });
  vi.spyOn(room, 'fetchRoomThreads').mockImplementation(async () => {
    room.processThreadRoots([root], false);
  });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const list = showList(mx, engine, room);
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(list.current?.loading).toBe(false);
    expect(failNextRevision).toBe(false);
  });
  expect(list.current?.error).toBeUndefined();
  expect(list.current?.loadedSuccessfully).toBe(true);
  expect(warn).toHaveBeenCalledWith(
    '[threadList] checking listed roots failed:',
    expect.any(Error)
  );
});

it('checks new roots after pages render and rechecks earlier ones after the last page', async () => {
  const { mx, room, engine } = setUpRoom();
  const saved: string[] = [];
  recordSaves(engine, (threadId) => saved.push(threadId));
  const firstPage = ['$first-0', '$first-1', '$first-2'].map((id) => listedRoot(id));
  const laterPages = ['$page-1', '$page-2'].map((id) => listedRoot(id));
  const timeline = listInPages(room);
  let page = 0;
  vi.spyOn(mx, 'paginateEventTimeline').mockImplementation(async () => {
    // Simulate the next request taking at least a task, as a network response would.
    await vi.waitFor(() =>
      expect(saved).toEqual([...firstPage, ...laterPages.slice(0, page)].map((r) => r.getId()))
    );
    room.processThreadRoots([laterPages[page]!], false);
    page += 1;
    const more = page < laterPages.length;
    timeline.setPaginationToken(more ? `page-${page}` : null, Direction.Backward);
    return more;
  });
  vi.spyOn(room, 'fetchRoomThreads').mockImplementation(async () => {
    room.processThreadRoots(firstPage, false);
  });
  revisedRoots.length = 0;
  const showOverview = async () => {
    const list = showList(mx, engine, room);
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(list.current?.loading).toBe(false);
    });
  };

  await showOverview();
  const all = [...firstPage, ...laterPages].map((r) => r.getId());
  const earlier = all.slice(0, -1);
  await vi.waitFor(() => expect(revisedRoots).toHaveLength(earlier.length + all.length));
  await closeList();
  expect(saved).toEqual(all);
  expect(revisedRoots.slice(0, earlier.length)).toEqual(earlier);
  expect(revisedRoots.slice(earlier.length).sort()).toEqual([...all].sort());

  // A complete list checks each root once, after paint.
  revisedRoots.length = 0;
  await showOverview();
  await vi.waitFor(() => expect([...revisedRoots].sort()).toEqual([...all].sort()));
  expect(saved).toEqual(all);
});

it.each(['completion', 'error'])(
  'publishes page one and batches older roots until a live event or %s',
  async (outcome) => {
    const { mx, room, engine } = setUpRoom();
    const timeline = listInPages(room);
    vi.spyOn(room, 'fetchRoomThreads').mockImplementation(async () => {
      room.processThreadRoots([listedRoot('$first')], true);
    });
    let deliver!: (id: string, nextToken: string | null) => void;
    let fail!: (error: Error) => void;
    vi.spyOn(mx, 'paginateEventTimeline').mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          fail = reject;
          deliver = (id, nextToken) => {
            const roots = [listedRoot(id)];
            timeline.getTimelineSet().addEventsToTimeline(roots, true, false, timeline, nextToken);
            room.processListedThreadRoots(roots, true);
            timeline.setPaginationToken(nextToken, Direction.Backward);
            resolve(nextToken !== null);
          };
        })
    );
    const bump = vi.fn();
    const stop = listenThreadOverview(room, createThreadRecordChanges(), bump);
    // The fake IDB implementation schedules transactions with setImmediate. Keep it real.
    vi.spyOn(eventRepository, 'loadCachedThreadRootsForRoom').mockResolvedValueOnce([]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const list = showList(mx, engine, room);
      const ids = () => list.current?.threads.map((thread) => thread.id);
      const page = (id: string, nextToken: string | null) =>
        act(async () => deliver(id, nextToken));
      await act(async () => {});
      expect(ids()).toEqual(['$first']);
      expect(list.current?.loadedSuccessfully).toBe(true);
      const initialBumps = bump.mock.calls.length;

      await page('$second', 'page-3');
      await page('$third', 'page-4');
      expect(ids()).toEqual(['$first']);
      expect(bump).toHaveBeenCalledTimes(initialBumps);

      await act(async () => room.processThreadRoots([listedRoot('$live')], false));
      expect(ids()).toEqual(['$first', '$second', '$third', '$live']);
      expect(bump).toHaveBeenCalledTimes(initialBumps + 1);

      await page('$last', outcome === 'completion' ? null : 'page-5');
      if (outcome === 'error') {
        expect(ids()).not.toContain('$last');
        await act(async () => fail(new Error('Pagination failed')));
        expect(list.current?.error?.message).toBe('Pagination failed');
      }
      expect(ids()).toEqual(['$first', '$second', '$third', '$live', '$last']);
      expect(list.current?.fullyLoaded).toBe(outcome === 'completion');
      expect(bump).toHaveBeenCalledTimes(initialBumps + 2);
    } finally {
      stop();
      await closeList();
      vi.useRealTimers();
    }
  }
);

it('shows SDK threads in a cold peek without fetching or restoring the list, but allows retry', async () => {
  const { mx, room, engine } = setUpRoom();
  const root = listedRoot('$known');
  room.processThreadRoots([root], false);
  const fetch = vi.spyOn(room, 'fetchRoomThreads').mockResolvedValue(undefined);
  const restore = vi.spyOn(eventRepository, 'loadCachedThreadRootsForRoom');
  revisedRoots.length = 0;

  const list = showList(mx, engine, room, true);
  expect(list.current?.threads.map((thread) => thread.id)).toEqual(['$known']);
  expect(list.current?.loading).toBe(true);
  await act(async () => {});
  expect(fetch).not.toHaveBeenCalled();
  expect(restore).not.toHaveBeenCalled();
  expect(revisedRoots).toEqual([]);

  await act(async () => list.current?.retry());
  expect(fetch).toHaveBeenCalledOnce();
  expect(list.current?.loadedSuccessfully).toBe(true);
});

it('checks warm roots after paint, not while peeking or after a cancelled mount', async () => {
  const { mx, room, engine } = setUpRoom();
  listInPages(room).setPaginationToken(null, Direction.Backward);
  const roots = [listedRoot('$first'), listedRoot('$edited')];
  const saved: string[] = [];
  recordSaves(engine, (id) => saved.push(id));
  const fetch = vi.spyOn(room, 'fetchRoomThreads').mockImplementation(async () => {
    room.processThreadRoots(roots, false);
  });
  const initial = showList(mx, engine, room);
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(initial.current?.loading).toBe(false);
    expect([...saved].sort()).toEqual(['$edited', '$first']);
  });
  await closeList();
  saved.length = 0;
  revisedRoots.length = 0;
  roots[1]!.makeReplaced(rootEdit('$edited', 'Edited while away'));

  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => frames.push(frame));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  const paint = () => frames.splice(0).forEach((frame) => frame(0));

  const warm = showList(mx, engine, room);
  expect(warm.current?.loadedSuccessfully).toBe(true);
  expect(warm.current?.loading).toBe(false);
  paint();
  expect(revisedRoots).toEqual([]);
  await closeList();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(revisedRoots).toEqual([]);
  expect(saved).toEqual([]);

  const peek = showList(mx, engine, room, true);
  expect(peek.current?.threads).toHaveLength(2);
  expect(peek.current?.loadedSuccessfully).toBe(true);
  expect(peek.current?.loading).toBe(false);
  await act(async () => {});
  expect(frames).toHaveLength(0);
  expect(revisedRoots).toEqual([]);
  expect(saved).toEqual([]);

  peek.commit();
  expect(peek.current?.loadedSuccessfully).toBe(true);
  expect(peek.current?.loading).toBe(false);
  expect(frames.length).toBeGreaterThan(0);
  expect(revisedRoots).toEqual([]);
  paint();
  expect(revisedRoots).toEqual([]);
  await vi.waitFor(() => expect(saved).toEqual(['$edited']));
  await closeList();

  // A cleared room cache gets every root again, without another SDK list load.
  saved.length = 0;
  await clearRoomCachedContent(sessionId, roomId);
  showList(mx, engine, room);
  paint();
  await vi.waitFor(async () => {
    expect([...saved].sort()).toEqual(['$edited', '$first']);
    const cached = await loadLatestCachedThreadEvents(sessionId, roomId, '$edited', 1);
    expect(JSON.stringify(cached.rootEvent)).toContain('Edited while away');
  });
  expect(fetch).toHaveBeenCalledOnce();
});

it('yields between save slices and stops at pause without marking unsaved roots as saved', async () => {
  const { mx, room, engine } = setUpRoom();
  listInPages(room).setPaginationToken(null, Direction.Backward);
  const roots = [listedRoot('$unchanged'), listedRoot('$edited'), listedRoot('$later')];
  vi.spyOn(room, 'fetchRoomThreads').mockImplementation(async () => {
    room.processThreadRoots(roots, false);
  });
  const saved: string[] = [];
  let afterEdited: (() => void) | undefined;
  recordSaves(engine, (id) => {
    saved.push(id);
    if (id === '$edited') afterEdited?.();
  });
  showList(mx, engine, room);
  await vi.waitFor(() => expect(saved).toEqual(['$unchanged', '$edited', '$later']));
  await closeList();

  roots[1]!.makeReplaced(rootEdit('$edited', 'First edit'));
  roots[2]!.makeReplaced(rootEdit('$later', 'Later edit'));
  saved.length = 0;
  revisedRoots.length = 0;
  let now = performance.now();
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => (now += 9));
  const sawEdit = new Promise<void>((resolve) => {
    afterEdited = resolve;
  });
  const list = showList(mx, engine, room);
  await sawEdit;
  list.pause();
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(revisedRoots).toEqual(['$unchanged', '$edited']);
  expect(saved).toEqual(['$edited']);

  clock.mockRestore();
  list.commit();
  await vi.waitFor(() => expect(saved).toEqual(['$edited', '$later']));
});

it('shows an off-timeline thread created while the warm list was disabled without fetching again', async () => {
  const { mx, room, engine } = setUpRoom();
  listInPages(room).setPaginationToken(null, Direction.Backward);
  const fetch = vi.spyOn(room, 'fetchRoomThreads').mockImplementation(async () => {
    room.processThreadRoots([listedRoot('$known')], false);
  });
  const restore = vi.spyOn(eventRepository, 'loadCachedThreadRootsForRoom');
  const list = showList(mx, engine, room);
  const ids = () => list.current?.threads.map(({ id }) => id);
  await act(async () => {
    // Finish the initial cache restore before switching views.
    await restore.mock.results[0]?.value;
  });
  expect(list.current?.fullyLoaded).toBe(true);
  expect(ids()).toEqual(['$known']);

  list.setEnabled(false);
  const root = listedRoot('$new');
  const reply = new MatrixEvent({
    event_id: '$first-reply',
    room_id: roomId,
    sender: userId,
    origin_server_ts: 2000,
    type: 'm.room.message',
    content: {
      msgtype: 'm.text',
      body: 'First reply',
      'm.relates_to': { rel_type: 'm.thread', event_id: '$new' },
    },
  });
  await act(async () => {
    room.createThread('$new', root, [reply], false);
  });
  expect(room.getThread('$new')?.replyToEvent).toBe(reply);
  expect(room.getUnfilteredTimelineSet().findEventById('$new')).toBeUndefined();

  list.setEnabled(true);
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  expect(fetch).toHaveBeenCalledOnce();
  expect(ids()).toEqual(['$new', '$known']);
});

it('saves encrypted listed roots once decrypted, and again when a failed one decrypts', async () => {
  class Client extends MatrixClient {
    constructor() {
      super({ baseUrl: 'https://example.org', userId });
      this.clientOpts = { threadSupport: true };
      this.threadSupportPending = Promise.resolve();
    }
  }
  const mx = new Client();
  const room = new Room(roomId, mx, userId, { timelineSupport: true });
  mx.store.storeRoom(room);
  const engine = createSyncEngine({ mx });
  sessionId = engine.sessionId;
  const saved: string[] = [];
  const forRoom = engine.persist.forRoom.bind(engine.persist);
  vi.spyOn(engine.persist, 'forRoom').mockImplementation((target) => {
    const persist = forRoom(target);
    return {
      ...persist,
      persistThreadEventCache: (...args) => {
        const root = args[2];
        saved.push(
          `${args[0]} ${root?.getType()}${root?.isDecryptionFailure() ? ' (failed)' : ''}`
        );
        return persist.persistThreadEventCache(...args);
      },
    };
  });
  const encryptedRoot = (eventId: string) =>
    new MatrixEvent({
      event_id: eventId,
      room_id: roomId,
      sender: userId,
      origin_server_ts: 1000,
      type: 'm.room.encrypted',
      content: { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: eventId },
    });
  const decrypting = encryptedRoot('$decrypting');
  const lateKey = encryptedRoot('$late-key');
  const decrypt = (root: MatrixEvent, result: Promise<{ type: string; content: object }>) =>
    root.attemptDecryption({
      decryptEvent: async () => ({ clearEvent: { room_id: roomId, ...(await result) } }),
    } as unknown as CryptoBackend);
  const clear = (body: string) => Promise.resolve({ type: 'm.room.message', content: { body } });
  vi.spyOn(room, 'fetchRoomThreads').mockImplementation(async () => {
    room.processThreadRoots([decrypting, lateKey], false);
  });
  let loading = true;
  function Harness() {
    loading = useRoomThreadList(room, true, changes, 0).loading;
    return null;
  }
  const showOverview = async (whileShown?: () => Promise<void>) => {
    await act(async () => {
      renderer = create(
        <MatrixClientProvider value={mx}>
          <SyncEngineProvider engine={engine}>
            <Harness />
          </SyncEngineProvider>
        </MatrixClientProvider>
      );
    });
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(loading).toBe(false);
    });
    if (whileShown) {
      await act(async () => {
        await whileShown();
      });
    }
    await act(async () => renderer?.unmount());
    renderer = undefined;
  };

  await decrypt(lateKey, Promise.reject(new Error('Missing key')));
  let releaseKey!: () => void;
  const decrypted = decrypt(
    decrypting,
    new Promise((resolve) => {
      releaseKey = () => resolve(clear('Clear title'));
    })
  );
  await showOverview(async () => {
    // A root listed while its decryption runs is saved once, with its clear content.
    expect(decrypting.isBeingDecrypted()).toBe(true);
    await vi.waitFor(() => expect(saved).toEqual(['$late-key m.room.message (failed)']));
    releaseKey();
    await decrypted;
    await vi.waitFor(() =>
      expect(saved).toEqual(['$late-key m.room.message (failed)', '$decrypting m.room.message'])
    );
  });

  // Its ciphertext is unchanged, but a root that decrypts later is a new revision.
  saved.length = 0;
  await decrypt(lateKey, clear('Late title'));
  await showOverview(() => vi.waitFor(() => expect(saved).toEqual(['$late-key m.room.message'])));
});

it.each(['cold', 'warm'])(
  'saves a listed root that is still being decrypted when the overview closes (%s)',
  async (mount) => {
    const { mx, room, engine } = setUpRoom();
    listInPages(room).setPaginationToken(null, Direction.Backward);
    const saved: string[] = [];
    recordSaves(engine, (threadId, _replies, root) => saved.push(`${threadId} ${root?.getType()}`));
    const root = encryptedListedRoot('$decrypting');
    const fetch = vi.spyOn(room, 'fetchRoomThreads').mockImplementation(async () => {
      room.processThreadRoots([root], false);
    });
    // Prime the list without mounting a cold overview that could queue its own save.
    if (mount === 'warm') await loadRoomThreads(room);

    let releaseKey!: () => void;
    const decrypted = decryptEvent(
      root,
      new Promise((resolve) => {
        releaseKey = () => resolve({ body: 'Clear' });
      })
    );
    const then = vi.spyOn(root.getDecryptionPromise()!, 'then');
    const list = showList(mx, engine, room);
    expect(then).not.toHaveBeenCalled();
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(list.current?.loading).toBe(false);
      // The scan registers the same save callback for either decryption outcome.
      expect(then.mock.calls.some(([save, fail]) => !!save && save === fail)).toBe(true);
    });
    expect(fetch).toHaveBeenCalledOnce();
    await closeList();
    expect(saved).toEqual([]);
    releaseKey();
    await decrypted;
    await vi.waitFor(async () => {
      expect(saved).toEqual(['$decrypting m.room.message']);
      const cached = await loadLatestCachedThreadEvents(sessionId, roomId, '$decrypting', 1);
      expect(cached.rootEvent?.event_id).toBe('$decrypting');
    });
  }
);

it('does not rewrite unchanged cached roots restored on a fresh Room when listing threads', async () => {
  const { mx, room, engine } = setUpRoom();
  room.setMaxListeners(100);
  // Seed 40 cached thread roots (as from a prior session before an account switch creates a new
  // Room instance whose savedRootRevisions WeakMap is empty).
  for (let i = 0; i < 40; i += 1) {
    const rootId = `$cached-root-${i}`;
    const reply: Partial<IEvent> = {
      event_id: `$cached-reply-${i}`,
      room_id: roomId,
      sender: userId,
      origin_server_ts: 2_000 + i,
      type: 'm.room.message',
      content: {
        msgtype: 'm.text',
        body: `Cached reply ${i}`,
        'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
      },
    };
    const root: Partial<IEvent> = {
      event_id: rootId,
      room_id: roomId,
      sender: userId,
      origin_server_ts: 1_000 + i,
      type: 'm.room.message',
      content: { msgtype: 'm.text', body: `Cached thread ${i}` },
      unsigned: {
        'm.relations': {
          'm.thread': { count: 1, current_user_participated: true, latest_event: reply },
        },
      },
    };
    // eslint-disable-next-line no-await-in-loop
    await saveThreadEventsToCache(sessionId, roomId, rootId, [reply], root);
  }

  const saved: string[] = [];
  recordSaves(engine, (threadId) => saved.push(threadId));
  let releaseServerList!: () => void;
  vi.spyOn(room, 'fetchRoomThreads').mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        releaseServerList = () => {
          room.processThreadRoots(
            [
              new MatrixEvent({
                event_id: '$newly-listed-root',
                room_id: roomId,
                sender: userId,
                origin_server_ts: 9_000,
                type: 'm.room.message',
                content: { msgtype: 'm.text', body: 'Newly listed thread' },
              }),
            ],
            false
          );
          resolve();
        };
      })
  );

  const list = showList(mx, engine, room);
  // Wait until loadCachedThreadRootsForRoom restores all 40 cached threads into `room`.
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(room.getThreads().length).toBe(40);
  });
  releaseServerList();
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(list.current?.loading).toBe(false);
    // Only the new root changes; 40 unchanged cached roots should not be serialized again.
    expect(saved).toEqual(['$newly-listed-root']);
  });
});
