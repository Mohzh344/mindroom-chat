import {
  ClientEvent,
  createClient,
  MatrixEvent,
  Room,
  SyncState,
  ThreadEvent,
  type IEvent,
  type MatrixClient,
} from 'matrix-js-sdk';
import { Feature, ServerSupport } from 'matrix-js-sdk/lib/feature';
import {
  FeatureSupport,
  FILTER_RELATED_BY_REL_TYPES,
  FILTER_RELATED_BY_SENDERS,
  THREAD_RELATION_TYPE,
  Thread,
} from 'matrix-js-sdk/lib/models/thread';
import { MemoryStore } from 'matrix-js-sdk/lib/store/memory';
import type { ISavedSync } from 'matrix-js-sdk/lib/store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  loadRoomThreads,
  roomThreadListIsComplete,
  roomThreadListIsListed,
} from '../event-store/threads/roomThreadList';
import { closeClient } from './client/closeClient';

const roomId = '!room:example.org';
const userId = '@alice:example.org';
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
};
const settle = async () => {
  for (let i = 0; i < 100; i += 1) await Promise.resolve();
};
const event = (id: string, timestamp: number, threadRoot?: string): IEvent =>
  ({
    event_id: id,
    room_id: roomId,
    sender: userId,
    type: 'm.room.message',
    origin_server_ts: timestamp,
    content: {
      msgtype: 'm.text',
      body: id,
      ...(threadRoot ? { 'm.relates_to': { rel_type: 'm.thread', event_id: threadRoot } } : {}),
    },
  }) as unknown as IEvent;
const reply = event('$cached-reply', 2, '$root');
const summarizedRoot = (id: string, latest: IEvent) => ({
  ...event(id, 1),
  unsigned: {
    'm.relations': {
      'm.thread': { count: 2, current_user_participated: true, latest_event: latest },
    },
  },
});
const root = summarizedRoot('$root', reply);
const savedSync = {
  nextBatch: 'cached-token',
  accountData: [],
  roomsData: {
    join: {
      [roomId]: {
        state: {
          events: [
            {
              type: 'm.room.member',
              event_id: '$membership',
              sender: userId,
              state_key: userId,
              content: { membership: 'join' },
            },
          ],
        },
        timeline: { events: [root, reply], prev_batch: 'cached-history' },
        ephemeral: { events: [] },
        account_data: { events: [] },
      },
    },
    invite: {},
    leave: {},
    knock: {},
  },
} as unknown as ISavedSync;
const clients: MatrixClient[] = [];
const threadNamespaces = [
  FILTER_RELATED_BY_REL_TYPES,
  FILTER_RELATED_BY_SENDERS,
  THREAD_RELATION_TYPE,
];

const json = (body: unknown, status = 200) => Response.json(body, { status });

const fixture = (
  snapshot: Promise<ISavedSync | null> = Promise.resolve(structuredClone(savedSync)),
  override?: (url: URL, signal: RequestInit['signal']) => Response | Promise<Response> | undefined
) => {
  const versions = deferred<string[]>();
  const network = deferred<void>();
  const live = Array.from({ length: 3 }, () => deferred<Response>());
  const requests: URL[] = [];
  let syncRequests = 0;

  const store = new MemoryStore();
  const readSavedSync = vi.spyOn(store, 'getSavedSync').mockReturnValue(snapshot);
  vi.spyOn(store, 'getSavedSyncToken').mockImplementation(() =>
    snapshot.then((saved) => saved?.nextBatch ?? null)
  );
  const mx = createClient({
    baseUrl: 'https://example.org',
    userId,
    accessToken: 'token',
    timelineSupport: true,
    store,
    fetchFn: async (input, init) => {
      const url = new URL(String(input));
      requests.push(url);
      const overridden = override?.(url, init?.signal);
      if (overridden) return overridden;
      if (url.pathname.endsWith('/versions')) {
        return json({ versions: await versions.promise, unstable_features: {} });
      }
      await network.promise;
      if (url.pathname.endsWith('/pushrules/')) return json({ global: {} });
      if (url.pathname.endsWith('/filter')) return json({ filter_id: 'startup-filter' });
      if (url.pathname.endsWith('/filter/saved-filter')) return json({});
      if (url.pathname.endsWith('/capabilities')) return json({ capabilities: {} });
      if (url.pathname.endsWith('/sync')) {
        return live[syncRequests++]?.promise ?? new Promise<Response>(() => {});
      }
      if (url.pathname.includes('/event/')) return json(root);
      if (url.pathname.includes('/relations/')) return json({ chunk: [reply] });
      if (url.pathname.endsWith('/threads')) return json({ chunk: [root] });
      throw new Error('Unexpected startup request: ' + url.pathname);
    },
  });
  clients.push(mx);
  const syncEvents: Array<{ state: SyncState; fromCache: boolean }> = [];
  mx.on(ClientEvent.Sync, (state, _previous, data) => {
    syncEvents.push({ state, fromCache: data?.fromCache === true });
  });
  return {
    mx,
    requests,
    readSavedSync,
    syncEvents,
    start: () => mx.startClient({ threadSupport: true, lazyLoadMembers: true }),
    releaseVersions: (supported = ['v1.4']) => versions.resolve(supported),
    releaseNetwork: () => network.resolve(),
    releaseLive: (index = 0, events?: IEvent[]) =>
      live[index]?.resolve(
        json({
          next_batch: `live-token-${index}`,
          rooms: {
            join: {
              [roomId]: { timeline: { events: events ?? [event(index ? `$live-message-${index}` : '$live-message', 3 + index)] } },
            },
          },
        })
      ),
  };
};

const heldStartupRequest = (path: string, holdBody = false) => {
  const transport = deferred<never>();
  const signals: AbortSignal[] = [];
  const f = fixture(undefined, (url, signal) => {
    if (!url.pathname.endsWith(path) || signals.length || !signal) return undefined;
    signals.push(signal);
    // Both the transport and a response body can ignore the abort event in WebKit.
    return holdBody
      ? Object.assign(new Response(), { json: () => transport.promise })
      : transport.promise;
  });
  if (path.endsWith('/saved-filter')) {
    vi.spyOn(f.mx.store, 'getFilterIdByName').mockReturnValue('saved-filter');
  }
  f.releaseVersions();
  f.releaseNetwork();
  return { ...f, signals, rejectHeld: transport.reject };
};

describe('cached Matrix startup before server discovery', () => {
  let previousSupport: [FeatureSupport, FeatureSupport, FeatureSupport];
  let previousNamespacePreferences: boolean[];
  beforeEach(() => {
    previousNamespacePreferences = threadNamespaces.map((value) => value.name === value.unstable);
    threadNamespaces.forEach((value) => value.setPreferUnstable(false));
    previousSupport = [
      Thread.hasServerSideSupport,
      Thread.hasServerSideListSupport,
      Thread.hasServerSideFwdPaginationSupport,
    ];
    Thread.hasServerSideSupport = FeatureSupport.None;
    Thread.hasServerSideListSupport = FeatureSupport.None;
    Thread.hasServerSideFwdPaginationSupport = FeatureSupport.None;
  });
  afterEach(() => {
    clients.splice(0).forEach((mx) => mx.stopClient());
    [
      Thread.hasServerSideSupport,
      Thread.hasServerSideListSupport,
      Thread.hasServerSideFwdPaginationSupport,
    ] = previousSupport;
    threadNamespaces.forEach((value, index) =>
      value.setPreferUnstable(previousNamespacePreferences[index]!)
    );
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('restores cached rooms and thread metadata before versions, then syncs on the same room', async () => {
    const f = fixture();
    const starting = f.start();
    await vi.waitFor(() =>
      expect(f.syncEvents).toContainEqual({ state: SyncState.Prepared, fromCache: true })
    );
    const room = f.mx.getRoom(roomId)!;
    const thread = room.getThread('$root')!;
    expect(thread.events.map((item) => item.getId())).toContain('$cached-reply');
    expect(thread.length).toBe(2);
    expect(thread.hasCurrentUserParticipated).toBe(true);
    expect(f.requests.some((url) => url.pathname.endsWith('/sync'))).toBe(false);
    const threadListLoading = loadRoomThreads(room);
    await settle();
    expect(f.requests.some((url) => /\/(threads|messages)$/.test(url.pathname))).toBe(false);

    f.releaseVersions();
    await starting;
    expect(f.mx.canSupport.get(Feature.ThreadUnreadNotifications)).toBe(ServerSupport.Stable);
    expect(Thread.hasServerSideSupport).toBe(FeatureSupport.Stable);
    expect(thread.length).toBe(2);
    expect(thread.hasCurrentUserParticipated).toBe(true);
    f.releaseNetwork();
    f.releaseLive();
    await threadListLoading;
    expect(f.requests.some((url) => url.pathname.endsWith('/threads'))).toBe(true);
    expect(f.requests.some((url) => url.pathname.endsWith('/messages'))).toBe(false);
    await vi.waitFor(() => expect(room.findEventById('$live-message')).toBeDefined());
    expect(f.mx.getRoom(roomId)).toBe(room);
    expect(room.getThread('$root')).toBe(thread);
    expect(thread.events.map((item) => item.getId())).toContain('$cached-reply');
    expect(f.readSavedSync).toHaveBeenCalledOnce();
    expect(f.syncEvents.filter(({ fromCache }) => fromCache)).toHaveLength(1);
    expect(
      f.requests.find((url) => url.pathname.endsWith('/sync'))?.searchParams.get('since')
    ).toBe('cached-token');
  });

  it('applies buffered cached edits when discovery removes prior server thread support', async () => {
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    const snapshot = structuredClone(savedSync);
    snapshot.roomsData.join[roomId]!.timeline.events.push({
      ...event('$cached-edit', 3),
      content: {
        msgtype: 'm.text',
        body: '* corrected reply',
        'm.new_content': { msgtype: 'm.text', body: 'corrected reply' },
        'm.relates_to': { rel_type: 'm.replace', event_id: '$cached-reply' },
      },
    });
    const f = fixture(Promise.resolve(snapshot));
    const starting = f.start();
    await vi.waitFor(() =>
      expect(f.syncEvents).toContainEqual({ state: SyncState.Prepared, fromCache: true })
    );
    const thread = f.mx.getRoom(roomId)!.getThread('$root')!;
    const cachedReply = thread.findEventById('$cached-reply')!;
    expect(cachedReply.getContent().body).toBe('$cached-reply');

    f.releaseVersions(['v1.3']);
    await starting;
    await vi.waitFor(() => expect(cachedReply.getContent().body).toBe('corrected reply'));
    expect(thread.findEventById('$cached-reply')).toBe(cachedReply);
    expect(cachedReply.replacingEvent()?.getId()).toBe('$cached-edit');
    expect(thread.replayEvents).toBeNull();
  });

  it.each([false, true])('yields during cached room replay (stop mid-replay: %s)', async (stop) => {
    const ids = ['!first:example.org', '!second:example.org', '!third:example.org'];
    const snapshot = structuredClone(savedSync);
    snapshot.roomsData.join = Object.fromEntries(
      ids.map((id) => [
        id,
        { ...snapshot.roomsData.join[roomId]!, state: { events: [] }, timeline: { events: [], prev_batch: null } },
      ])
    );
    const read = Promise.resolve(snapshot);
    const f = fixture(read);
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    f.readSavedSync.mockImplementation(() => {
      clock += 12;
      return read;
    });

    const replayed: string[] = [];
    const checkpoints: number[] = [];
    const onNextTask = (callback: () => void) =>
      new Promise<void>((resolve) => {
        setTimeout(() => {
          callback();
          resolve();
        }, 0);
      });
    const tasks = [onNextTask(() => checkpoints.push(replayed.length))];
    f.mx.on(ClientEvent.Room, (room) => {
      replayed.push(room.roomId);
      clock += 12;
      if (replayed.length < ids.length) {
        tasks.push(
          onNextTask(() => {
            checkpoints.push(replayed.length);
            if (stop) f.mx.stopClient();
          })
        );
      }
    });
    f.releaseVersions();
    await f.start();
    await Promise.all(tasks);

    expect(checkpoints).toEqual(stop ? [0, 1] : [0, 1, 2]);
    expect(replayed).toEqual(stop ? ids.slice(0, 1) : ids);
    expect(f.syncEvents.some(({ state }) => state === SyncState.Prepared)).toBe(!stop);
  });

  it('does not replay saved rooms or emit Prepared after stopping a pending saved read', async () => {
    const saved = deferred<ISavedSync | null>();
    const f = fixture(saved.promise);
    const starting = f.start();
    f.releaseVersions();
    f.releaseNetwork();
    await vi.waitFor(() => expect(f.readSavedSync).toHaveBeenCalledOnce());
    f.mx.stopClient();
    saved.resolve(structuredClone(savedSync));
    await starting;
    await settle();
    expect(f.mx.getRoom(roomId) === null).toBe(true);
    expect(f.syncEvents.some(({ state }) => state === SyncState.Prepared)).toBe(false);
  });

  it('retries held versions on a same-turn restart and keeps a resolved cache', async () => {
    vi.useFakeTimers();
    const versionSignals: AbortSignal[] = [];
    const f = fixture(Promise.resolve(null), (url, signal) => {
      if (url.pathname.endsWith('/versions') && signal) versionSignals.push(signal);
      return undefined;
    });
    f.releaseNetwork();
    const firstStart = f.start();
    await vi.waitFor(() => expect(versionSignals).toHaveLength(1));
    expect(versionSignals[0]?.aborted).toBe(false);

    f.mx.stopClient();
    const secondStart = f.start();
    await firstStart;
    expect(versionSignals[0]?.aborted).toBe(true);
    await vi.waitFor(() => expect(versionSignals).toHaveLength(2));
    expect(versionSignals[1]?.aborted).toBe(false);
    await settle();
    expect(f.requests.some((url) => url.pathname.endsWith('/sync'))).toBe(false);

    f.releaseVersions();
    await secondStart;
    await vi.waitFor(() => expect(f.requests.some((url) => url.pathname.endsWith('/sync'))).toBe(true));
    expect(Thread.hasServerSideSupport).toBe(FeatureSupport.Stable);
    f.mx.stopClient();
    await f.start();
    expect(versionSignals).toHaveLength(2);
  });

  it('publishes a live reply while versions discovery is still held after a timeout', async () => {
    vi.useFakeTimers();
    const f = fixture();
    vi.spyOn(f.mx, 'getRTCTransports').mockResolvedValue([]);
    const starting = f.start();
    f.releaseNetwork();
    await vi.advanceTimersByTimeAsync(15_000);
    await starting;
    const thread = f.mx.getRoom(roomId)!.getThread('$root')!;
    const pending = f.mx.threadSupportPending;
    expect(pending).toBeDefined();
    f.releaseLive();
    await vi.waitFor(() => expect(f.requests.filter((url) => url.pathname.endsWith('/versions'))).toHaveLength(2));
    expect(f.mx.getSyncState()).toBe(SyncState.Syncing);

    const updates = vi.fn();
    const replies: (string | undefined)[] = [];
    thread.on(ThreadEvent.Update, updates);
    thread.on(ThreadEvent.NewReply, (_, replyEvent) => replies.push(replyEvent.getId()));
    f.releaseLive(1, [event('$live-reply', 5, '$root')]);
    await vi.waitFor(() => expect(replies).toEqual(['$live-reply']));
    expect(updates).toHaveBeenCalled();
    expect(thread.replyToEvent?.getId()).toBe('$live-reply');
    expect(f.mx.threadSupportPending).toBe(pending);
  });

  it('does not publish a cached echo after a stop during discovery', async () => {
    const f = fixture();
    const starting = f.start();
    await vi.waitFor(() => expect(f.mx.getSyncState()).toBe(SyncState.Prepared));
    const thread = f.mx.getRoom(roomId)!.getThread('$root')!;
    const newReply = vi.fn();
    thread.on(ThreadEvent.NewReply, newReply);
    expect(f.mx.threadSupportPending).toBeDefined();

    thread.addEvents([new MatrixEvent(event('$another-cached-reply', 4, '$root'))], false);
    f.mx.stopClient();
    await starting;
    await settle();
    expect(newReply).not.toHaveBeenCalled();
  });

  it.each(['/pushrules/', '/filter/saved-filter', '/filter'])(
    'bounds held %s, then recovers and resumes from the saved token',
    async (path) => {
      vi.useFakeTimers();
      const f = heldStartupRequest(path, path.endsWith('/saved-filter'));
      await f.start();
      await vi.advanceTimersByTimeAsync(14_999);
      expect(f.signals[0]?.aborted).toBe(false);
      expect(f.syncEvents).not.toContainEqual({ state: SyncState.Error, fromCache: false });
      await vi.advanceTimersByTimeAsync(1);
      expect(f.signals[0]?.aborted).toBe(true);
      expect(f.mx.getSyncState()).toBe(SyncState.Error);
      expect(f.mx.getSyncStateData()?.error).toMatchObject({ name: 'AbortError' });
      if (path.endsWith('/saved-filter')) {
        expect(f.requests.some((url) => url.pathname.endsWith('/filter'))).toBe(false);
      }

      f.rejectHeld(new Error('Transport rejected after the deadline'));
      await vi.advanceTimersByTimeAsync(7_000);
      expect(f.requests.filter((url) => url.pathname.endsWith('/versions'))).toHaveLength(2);
      await vi.waitFor(() =>
        expect(f.requests.find((url) => url.pathname.endsWith('/sync'))?.searchParams.get('since')).toBe(
          'cached-token'
        )
      );
    }
  );

  it.each(['/pushrules/', '/filter/saved-filter', '/filter'])(
    'aborts held %s on account close without retrying or emitting an error',
    async (path) => {
      vi.useFakeTimers();
      const f = heldStartupRequest(path);
      await f.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.signals[0]?.aborted).toBe(false);
      const requestCount = f.requests.length;

      closeClient(f.mx);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(f.signals[0]?.aborted).toBe(true);
      expect(f.requests).toHaveLength(requestCount);
      expect(f.syncEvents).not.toContainEqual({ state: SyncState.Error, fromCache: false });
    }
  );

  it.each([false, true])('stops keepalive recovery (probe in flight: %s)', async (probeStarted) => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    let probe: AbortSignal | undefined;
    const f = fixture(undefined, (url, signal) => {
      if (
        url.pathname.endsWith('/versions') &&
        f.requests.filter((item) => item.pathname.endsWith('/versions')).length > 1
      ) {
        probe = signal ?? undefined;
        return probeStarted ? new Promise(() => {}) : new Response('Unavailable', { status: 503 });
      }
      return undefined;
    });
    f.releaseVersions();
    await f.start(); // Leave push rules waiting on the transport.
    await vi.advanceTimersByTimeAsync(17_000);
    if (!probeStarted) {
      await vi.waitFor(() =>
        expect(f.syncEvents.filter(({ state }) => state === SyncState.Error)).toHaveLength(2)
      );
    }
    expect(f.mx.getSyncState()).toBe(SyncState.Error);
    expect(probe?.aborted).toBe(false);
    const requests = f.requests.length;
    const states = f.syncEvents.length;

    f.mx.stopClient();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(probe?.aborted).toBe(probeStarted);
    expect(f.requests).toHaveLength(requests);
    expect(f.syncEvents.slice(states)).not.toContainEqual({
      state: SyncState.Error,
      fromCache: false,
    });
  });

  it('does not emit Stopped from a recovering sync into an immediate restart', async () => {
    vi.useFakeTimers();
    let syncRequests = 0;
    const f = fixture(Promise.resolve(null), (url) => {
      if (url.pathname.endsWith('/sync') && ++syncRequests === 1) {
        return json({ errcode: 'M_UNKNOWN', error: 'Unavailable' }, 503);
      }
      return undefined;
    });
    f.releaseNetwork();
    f.releaseVersions();
    await f.start();
    await vi.waitFor(() => expect(f.mx.getSyncState()).toBe(SyncState.Reconnecting));
    expect(f.mx.getSyncStateData()?.error).toMatchObject({ httpStatus: 503 });

    f.mx.stopClient();
    const replacementStates: SyncState[] = [];
    f.mx.on(ClientEvent.Sync, (state) => replacementStates.push(state));
    const restarting = f.start();
    f.releaseLive();
    await restarting;
    await vi.waitFor(() => expect(replacementStates).toContain(SyncState.Syncing));
    expect(replacementStates).toContain(SyncState.Prepared);
    expect(replacementStates).not.toContain(SyncState.Stopped);
  });

  it.each(['manual request', 'live sync'])('recovers thread support after a versions timeout via %s', async (source) => {
    vi.useFakeTimers();
    const snapshot = structuredClone(savedSync);
    snapshot.roomsData.join[roomId]!.timeline.events = [reply];
    const automatic = source === 'live sync';
    let versionsRequests = 0;
    const f = fixture(Promise.resolve(automatic ? snapshot : null), (url) => {
      if (automatic && url.pathname.endsWith('/versions') && ++versionsRequests === 2) {
        return json({ errcode: 'M_UNKNOWN', error: 'Unavailable' }, 503);
      }
      return undefined;
    });
    const discover = vi.spyOn(f.mx, 'getVersions');
    // Keep the unrelated RTC capability poll from issuing its own versions retry.
    vi.spyOn(f.mx, 'getRTCTransports').mockResolvedValue([]);
    const starting = f.start();
    f.releaseNetwork();
    await vi.advanceTimersByTimeAsync(15_000);
    await starting;
    await vi.advanceTimersByTimeAsync(0);
    expect(f.requests.some((url) => url.pathname.endsWith('/sync'))).toBe(true);
    expect(Thread.hasServerSideSupport).toBe(FeatureSupport.None);
    const pending = f.mx.threadSupportPending;
    expect(pending).toBeDefined();
    expect(f.requests.filter((url) => url.pathname.endsWith('/versions'))).toHaveLength(1);

    if (automatic) {
      expect(f.mx.getRoom(roomId)?.getThread('$root')?.initialEventsFetched).toBe(false);
      f.releaseLive();
      await vi.waitFor(() =>
        expect(f.requests.filter((url) => url.pathname.endsWith('/versions'))).toHaveLength(2)
      );
      await expect(discover.mock.results[1]?.value).rejects.toMatchObject({ httpStatus: 503 });
      expect(f.mx.threadSupportPending).toBe(pending);
      await vi.waitFor(() =>
        expect(f.requests.filter((url) => url.pathname.endsWith('/sync'))).toHaveLength(2)
      );
      f.releaseLive(1);
      await vi.waitFor(() =>
        expect(f.requests.filter((url) => url.pathname.endsWith('/sync'))).toHaveLength(3)
      );
      expect(f.requests.filter((url) => url.pathname.endsWith('/versions'))).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(15_000);
      f.releaseVersions();
      f.releaseLive(2);
    } else {
      f.releaseVersions();
      await expect(f.mx.getVersions()).resolves.toMatchObject({ versions: ['v1.4'] });
    }
    await pending;
    expect(f.mx.threadSupportPending).toBeUndefined();
    expect(Thread.hasServerSideSupport).toBe(FeatureSupport.Stable);
    expect(f.requests.filter((url) => url.pathname.endsWith('/versions'))).toHaveLength(
      automatic ? 3 : 2
    );

    const room = f.mx.getRoom(roomId) ?? new Room(roomId, f.mx, userId, { timelineSupport: true });
    if (!automatic) {
      f.mx.store.storeRoom(room);
      await room.addLiveEvents([new MatrixEvent(reply)], { addToState: false, fromCache: true });
    }
    const thread = room.getThread('$root')!;
    expect(thread.initialEventsFetched).toBe(false);
    expect(thread.rootEvent).toBeUndefined();
    await thread.initialize();
    expect(thread.rootEvent?.getId()).toBe('$root');
    expect(f.requests.filter((url) => url.pathname.includes('/event/'))).toHaveLength(1);
  });

  it.each(['live recovery', 'stop'])('settles pending list and open calls on %s', async (outcome) => {
    vi.useFakeTimers();
    const snapshot = structuredClone(savedSync);
    snapshot.roomsData.join[roomId]!.timeline.events = [event('$root', 1), reply];
    const recent = summarizedRoot('$recent-root', event('$recent-reply', 2, '$recent-root'));
    const older = summarizedRoot('$older-root', event('$older-reply', 2, '$older-root'));
    const f = fixture(Promise.resolve(snapshot), (url) => {
      if (!url.pathname.endsWith('/threads')) return undefined;
      return url.searchParams.get('from') === 'older'
        ? json({ chunk: [older] })
        : json({ chunk: [recent], next_batch: 'older' });
    });
    vi.spyOn(f.mx, 'getRTCTransports').mockResolvedValue([]);
    const starting = f.start();
    const pending = f.mx.threadSupportPending;
    await vi.waitFor(() => expect(f.mx.getRoom(roomId)?.getThread('$root')).toBeTruthy());
    const room = f.mx.getRoom(roomId)!;
    const thread = room.getThread('$root')!;
    const cached = thread.findEventById(reply.event_id);
    expect(cached).toBeDefined();
    const count = thread.length;
    const opened = vi.fn();
    const listed = vi.fn();
    const opening = thread.initialize()!.then(opened);
    const listing = loadRoomThreads(room).then(listed);
    f.releaseNetwork();
    await vi.advanceTimersByTimeAsync(15_000);
    await starting;
    await vi.waitFor(() => expect(f.requests.some((url) => url.pathname.endsWith('/sync'))).toBe(true));

    expect(pending).toBeDefined();
    expect(f.mx.threadSupportPending).toBe(pending);
    expect(opened).not.toHaveBeenCalled();
    expect(listed).not.toHaveBeenCalled();
    expect(thread.initialEventsFetched).toBe(false);
    expect(thread.length).toBe(count);
    expect(thread.findEventById(reply.event_id)).toBe(cached);
    expect(f.requests.some((url) => /\/(messages|threads|relations|event)(\/|$)/.test(url.pathname))).toBe(false);

    if (outcome === 'stop') {
      const requestsAtStop = f.requests.length;
      f.mx.stopClient();
      await Promise.all([opening, listing]);
      expect(f.mx.threadSupportPending).toBeUndefined();
      expect(f.requests).toHaveLength(requestsAtStop);
      expect(thread.initialEventsFetched).toBe(false);
      expect(thread.findEventById(reply.event_id)).toBe(cached);
      return;
    }

    f.releaseVersions();
    f.releaseLive();
    await Promise.all([opening, listing]);
    expect(f.mx.threadSupportPending).toBeUndefined();
    expect(thread.initialEventsFetched).toBe(true);
    expect(thread.findEventById(reply.event_id)).toBeDefined();
    expect(f.requests.filter((url) => url.pathname.includes('/relations/'))).toHaveLength(1);
    expect(f.requests.filter((url) => url.pathname.endsWith('/threads'))).toHaveLength(3);
    expect(f.requests.some((url) => url.pathname.endsWith('/messages'))).toBe(false);
    expect(room.getThread('$older-root')).toBeTruthy();
    expect(roomThreadListIsComplete(room)).toBe(true);
    expect(roomThreadListIsListed(room)).toBe(true);
  });

  it.each([401, 403])('retries authenticated startup when the keepalive probe returns %s', async (status) => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    let pushRules = 0;
    let versions = 0;
    const f = fixture(undefined, (url) => {
      if (url.pathname.endsWith('/pushrules/') && ++pushRules === 1) return new Promise(() => {});
      if (url.pathname.endsWith('/versions') && ++versions === 2) {
        return json({ errcode: 'M_FORBIDDEN', error: 'Authentication required' }, status);
      }
      return undefined;
    });
    f.releaseVersions();
    f.releaseNetwork();
    await f.start();
    await vi.advanceTimersByTimeAsync(19_000);
    await vi.waitFor(() => expect(f.requests.some((url) => url.pathname.endsWith('/sync'))).toBe(true));
    expect(pushRules).toBe(2);
    expect(versions).toBe(2);
    expect(f.syncEvents.filter(({ state }) => state === SyncState.Error)).toHaveLength(1);
  });

  it('waits for live sync before Prepared when no saved snapshot exists', async () => {
    const f = fixture(Promise.resolve(null));
    const starting = f.start();
    f.releaseVersions();
    f.releaseNetwork();
    await starting;
    await vi.waitFor(() =>
      expect(f.requests.some((url) => url.pathname.endsWith('/sync'))).toBe(true)
    );
    expect(f.syncEvents.some(({ state }) => state === SyncState.Prepared)).toBe(false);
    f.releaseLive();
    await vi.waitFor(() =>
      expect(f.syncEvents).toContainEqual({ state: SyncState.Prepared, fromCache: false })
    );
  });
});
