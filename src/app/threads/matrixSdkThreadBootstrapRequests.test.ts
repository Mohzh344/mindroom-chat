import {
  createClient,
  MatrixEvent,
  Room,
  RoomEvent,
  ThreadEvent,
  type IEvent,
  type MatrixClient,
} from 'matrix-js-sdk';
import { Feature, ServerSupport } from 'matrix-js-sdk/lib/feature';
import { Direction } from 'matrix-js-sdk/lib/models/event-timeline';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { MemoryStore } from 'matrix-js-sdk/lib/store/memory';
import type { ISavedSync } from 'matrix-js-sdk/lib/store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadRoomThreads } from '../event-store/threads/roomThreadList';
import { adoptCachedThreadRoot } from '../event-store/sdk/cachedThreadRoots';
import { restoreCachedRoomThreads } from '../event-store/sdk/roomTimelineSdk';
import { resolveThreadPresentationSnapshot } from '../event-store/threads/threadPresentation';
import { keepUnopenedThreadEditsShown } from '../matrix/client/unopenedThreadEdits';

const roomId = '!room:example.org';
const userId = '@alice:example.org';

const message = (eventId: string, ts: number, content: Record<string, unknown> = {}): IEvent => ({
  event_id: eventId,
  room_id: roomId,
  sender: userId,
  type: 'm.room.message',
  origin_server_ts: ts,
  unsigned: {},
  content: { msgtype: 'm.text', body: eventId, ...content },
});
const reply = (rootId: string, index: number, ts = index + 1): IEvent =>
  message(`${rootId}-reply-${index}`, ts, {
    'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
  });
/** A root as listed by /threads or /event: its unsigned bundle is the server's thread summary. */
const summarizedRoot = (rootId: string, count: number, ts = 0): IEvent => ({
  ...message(rootId, ts),
  unsigned: {
    'm.relations': {
      'm.thread': {
        count,
        current_user_participated: true,
        latest_event: reply(rootId, count, ts + count),
      },
    },
  },
});
const rootIdAt = (index: number) => `$root-${String(index).padStart(3, '0')}`;
const edit = (targetId: string, body: string, ts: number) =>
  new MatrixEvent(
    message(`$edit-${ts}`, ts, {
      body: `* ${body}`,
      'm.new_content': { msgtype: 'm.text', body },
      'm.relates_to': { rel_type: 'm.replace', event_id: targetId },
    })
  );
const replyCount = (root: IEvent | undefined) =>
  (root?.unsigned?.['m.relations'] as { 'm.thread'?: { count: number } } | undefined)?.['m.thread']
    ?.count ?? 0;

const settle = async () => {
  for (let i = 0; i < 20; i += 1) {
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  }
};

type ServerOptions = { roots?: IEvent[]; store?: MemoryStore; syncs?: unknown[] };

/** Real SDK client whose fetch transport records every Matrix request it is asked to send. */
const server = ({ roots = [], store, syncs = [] }: ServerOptions = {}) => {
  const requests: URL[] = [];
  const rootRequestSignals: AbortSignal[] = [];
  const relationRequestSignals: AbortSignal[] = [];
  const network: {
    relationsDown: boolean;
    relationsHeld?: Promise<void>;
    relationsChunk?: IEvent[];
    relationsEnd?: boolean;
    rootHeld?: Promise<void>;
    rootError?: number;
  } = { relationsDown: false };
  const rootsById = new Map(roots.map((root) => [root.event_id, root]));
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
  const client = createClient({
    baseUrl: 'https://example.org',
    userId,
    accessToken: 'token',
    timelineSupport: true,
    store,
    fetchFn: async (input, init) => {
      const url = new URL(String(input));
      requests.push(url);
      const path = decodeURIComponent(url.pathname);
      if (path.endsWith('/versions'))
        return json({ versions: ['v1.4', 'v1.10'], unstable_features: {} });
      if (path.endsWith('/pushrules/')) return json({ global: {} });
      if (path.endsWith('/filter')) return json({ filter_id: 'filter' });
      if (path.endsWith('/capabilities')) return json({ capabilities: {} });
      if (path.endsWith('/sync')) {
        const response = syncs.shift();
        return response ? json(response) : new Promise<Response>(() => {});
      }
      if (path.endsWith('/messages')) return json({ chunk: [], start: 'start', end: 'end' });
      if (path.endsWith('/threads')) {
        const listed = [...rootsById.values()].reverse();
        const from = Number(url.searchParams.get('from') ?? 0);
        const limit = Number(url.searchParams.get('limit'));
        const next = from + limit < listed.length ? String(from + limit) : undefined;
        return json({ chunk: listed.slice(from, from + limit), next_batch: next });
      }
      const eventId = path.match(/\/event\/(.+)$/)?.[1];
      if (eventId) {
        if (init?.signal) rootRequestSignals.push(init.signal);
        await network.rootHeld;
        if (network.rootError) {
          return Response.json({ errcode: 'M_UNKNOWN', error: 'Root unavailable' }, {
            status: network.rootError,
          });
        }
        return json(rootsById.get(eventId) ?? message(eventId, 0));
      }
      const relationsRoot = path.match(/\/relations\/([^/]+)/)?.[1];
      if (relationsRoot) {
        if (init?.signal) relationRequestSignals.push(init.signal);
        await network.relationsHeld;
        if (network.relationsDown) throw new TypeError('Load failed');
        const latest = reply(relationsRoot, replyCount(rootsById.get(relationsRoot)));
        return json({
          chunk: network.relationsChunk ?? [latest],
          next_batch: network.relationsEnd ? undefined : 'older',
        });
      }
      throw new Error(`Unexpected request ${path}`);
    },
  });
  const count = (pattern: RegExp, from = 0) =>
    requests.slice(from).filter((url) => pattern.test(decodeURIComponent(url.pathname))).length;
  return {
    client,
    network,
    requests,
    rootRequestSignals,
    relationRequestSignals,
    rootFetches: (from?: number) => count(/\/event\//, from),
    relationPages: (from?: number) => count(/\/relations\//, from),
    threadListPages: (from?: number) => count(/\/threads$/, from),
  };
};

const roomFor = (client: MatrixClient) => {
  vi.spyOn(client, 'supportsThreads').mockReturnValue(true);
  const room = new Room(roomId, client, userId, { timelineSupport: true });
  room.setMaxListeners(0);
  client.store.storeRoom(room);
  return room;
};

describe('SDK thread bootstrap requests', () => {
  let support: [FeatureSupport, FeatureSupport, FeatureSupport];
  beforeEach(() => {
    support = [
      Thread.hasServerSideSupport,
      Thread.hasServerSideListSupport,
      Thread.hasServerSideFwdPaginationSupport,
    ];
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    Thread.hasServerSideListSupport = FeatureSupport.Stable;
    Thread.hasServerSideFwdPaginationSupport = FeatureSupport.Stable;
  });
  afterEach(() => {
    [
      Thread.hasServerSideSupport,
      Thread.hasServerSideListSupport,
      Thread.hasServerSideFwdPaginationSupport,
    ] = support;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('lists 100 cached roots from their summaries without a request per thread', async () => {
    // Before deferral this sent 200 root requests and 100 relation pages.
    const f = server();
    const room = roomFor(f.client);
    const mapper = f.client.getEventMapper();
    const roots = Array.from({ length: 100 }, (_, index) => ({
      rootEvent: mapper(summarizedRoot(rootIdAt(index), 3)),
    }));

    restoreCachedRoomThreads(room, roots);
    await settle();

    expect(f.requests).toHaveLength(0);
    expect(room.getThreads()).toHaveLength(100);
    const thread = room.getThread(rootIdAt(7))!;
    expect(thread.length).toBe(3);
    expect(thread.replyToEvent?.getId()).toBe(`${rootIdAt(7)}-reply-3`);
    expect(thread.hasCurrentUserParticipated).toBe(true);
  });

  it('pages the server thread list without initializing every listed thread', async () => {
    const f = server({
      roots: Array.from({ length: 90 }, (_, index) => summarizedRoot(rootIdAt(index), 2, index)),
    });
    const room = roomFor(f.client);

    await loadRoomThreads(room);
    await settle();

    expect(room.getThreads()).toHaveLength(90);
    // All and My lists, then two more pages of the All list.
    expect(f.threadListPages()).toBe(4);
    expect(f.rootFetches()).toBe(0);
    expect(f.relationPages()).toBe(0);
  });

  it('initializes a listed thread once when it is opened', async () => {
    const root = summarizedRoot(rootIdAt(1), 4);
    const f = server({ roots: [root] });
    const room = roomFor(f.client);
    room.processThreadRoots([f.client.getEventMapper()(root)], true);
    const thread = room.getThread(rootIdAt(1))!;
    await settle();
    expect(thread.initialEventsFetched).toBe(false);

    await Promise.all([thread.initialize(), thread.initialize()]);
    await thread.initialize();

    expect(f.rootFetches()).toBe(1);
    expect(f.relationPages()).toBe(1);
    expect(thread.initialEventsFetched).toBe(true);
    expect(thread.events.map((event) => event.getId())).toContain(`${rootIdAt(1)}-reply-4`);
    expect(thread.liveTimeline.getPaginationToken(Direction.Backward)).toBe('older');
  });

  it.each([true, false])('refreshes a disk-restored root only when opened during discovery (%s)', async (opened) => {
    const rootId = '$root';
    const f = server({ roots: [summarizedRoot(rootId, 40)] });
    const room = roomFor(f.client);
    let finishDiscovery!: () => void;
    f.client.threadSupportPending = new Promise<void>((resolve) => {
      finishDiscovery = resolve;
    });
    f.client.clientRunning = true;
    Thread.hasServerSideSupport = FeatureSupport.None;

    try {
      await room.addLiveEvents([new MatrixEvent(reply(rootId, 1))], {
        fromCache: true,
        addToState: false,
      });
      const thread = room.getThread(rootId)!;
      expect(thread.rootEvent).toBeUndefined();
      expect(thread.initialEventsFetched).toBe(false);
      const opening = opened ? thread.initialize() : undefined;
      const cachedRoot = new MatrixEvent(summarizedRoot(rootId, 1));
      adoptCachedThreadRoot(room, cachedRoot);
      expect(thread.rootEvent).toBe(cachedRoot);
      expect(thread.length).toBe(1);
      expect(f.requests).toHaveLength(0);

      Thread.hasServerSideSupport = FeatureSupport.Stable;
      f.client.threadSupportPending = undefined;
      finishDiscovery();
      await opening;
      await settle();

      expect(thread.initialEventsFetched).toBe(opened);
      expect(thread.length).toBe(opened ? 40 : 1);
      expect(f.rootFetches()).toBe(opened ? 1 : 0);
      expect(f.relationPages()).toBe(opened ? 1 : 0);
      if (!opened) expect(f.requests).toHaveLength(0);
    } finally {
      f.client.stopClient();
      finishDiscovery();
    }
  });

  it('keeps the cached reply as the preview when the first relations page has only a reaction', async () => {
    const rootId = '$root';
    const latest = { ...reply(rootId, 1), event_id: '$reply' };
    const cachedRoot = message(rootId, 1);
    const root = {
      ...cachedRoot,
      unsigned: { 'm.relations': { 'm.thread': { count: 1, latest_event: latest } } },
    };
    const f = server({ roots: [root] });
    f.network.relationsChunk = [
      {
        ...message('$reaction', 3),
        type: 'm.reaction',
        content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$reply', key: '+' } },
      },
    ];
    const room = roomFor(f.client);
    const cachedReply = new MatrixEvent(latest);
    await room.addLiveEvents([new MatrixEvent(cachedRoot), cachedReply], {
      fromCache: true,
      addToState: false,
    });
    const thread = room.getThread(rootId)!;
    cachedReply.makeReplaced(edit('$reply', 'Existing edit', 4));
    expect(thread.findEventById('$reply')).toBe(cachedReply);

    await thread.initialize();

    expect(thread.initialEventsFetched).toBe(true);
    expect(thread.findEventById('$reply')).toBeUndefined();
    expect(thread.liveTimeline.getPaginationToken(Direction.Backward)).toBe('older');
    expect(thread.replyToEvent?.getId()).toBe('$reply');
    expect(thread.replyToEvent).toBe(cachedReply);
    expect(thread.replyToEvent?.getContent().body).toBe('Existing edit');
    expect(f.relationPages()).toBe(1);
  });

  it('opens a thread while the first pages of three shown threads hang', async () => {
    const roots = [1, 2, 3, 4].map((index) => summarizedRoot(rootIdAt(index), 3));
    const f = server({ roots });
    const room = roomFor(f.client);
    room.processThreadRoots(roots.map(f.client.getEventMapper()), true);
    const [opened, ...shown] = roots.map((root) => room.getThread(root.event_id)!).reverse();
    // Three cards load their first page over a connection that answers nothing, as after a resume.
    f.network.relationsHeld = new Promise(() => {});
    shown.forEach((thread) => void thread.initialize());
    await vi.waitFor(() => expect(f.relationPages()).toBe(3));

    // An explicit open need not wait for first pages the list started loading.
    f.network.relationsHeld = undefined;
    await opened?.initialize();

    expect(f.relationPages()).toBe(4);
    expect(opened?.initialEventsFetched).toBe(true);
  });

  it.each([
    ['listing', 45],
    ['listing', 1],
    ['reopening', 45],
    ['reopening', 1],
    ['stopped reopen', 45],
  ] as const)('recovers a timed-out root by %s (count %s) without replacing the page', async (source, summaryCount) => {
    vi.useFakeTimers();
    const rootId = rootIdAt(1);
    const root = summarizedRoot(rootId, summaryCount);
    const f = server({ roots: [root] });
    const room = roomFor(f.client);
    const otherReply = (index: number) => ({ ...reply(rootId, index), sender: '@bob:example.org' });
    f.network.relationsChunk = [otherReply(1)];
    f.network.rootHeld = new Promise(() => {});
    await room.addLiveEvents([new MatrixEvent(otherReply(1))], {
      addToState: false,
      fromCache: true,
    });
    const thread = room.getThread(rootId)!;
    const opening = thread.initialize();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(f.rootFetches()).toBe(1);
    expect(f.relationPages()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await opening;
    expect(f.relationPages()).toBe(1);
    expect(thread.initialEventsFetched).toBe(true);
    expect(thread.rootEvent).toBeUndefined();
    expect(thread.length).toBe(1);
    expect(thread.hasCurrentUserParticipated).toBe(false);

    if (summaryCount === 1) {
      await room.addLiveEvents([2, 3].map((index) => new MatrixEvent(otherReply(index))), {
        addToState: false,
        fromCache: false,
      });
      expect(thread.length).toBe(3);
      // A live reply may start a background retry. Hold it while testing listing and explicit open.
      await vi.waitFor(() => expect(f.rootFetches()).toBe(2));
    }
    const fetchesBeforeRecovery = f.rootFetches();
    const timeline = thread.liveTimeline;
    const shown = thread.replyToEvent;
    const count = thread.length;
    const updates = vi.fn();
    thread.on(ThreadEvent.Update, updates);
    if (source === 'listing') {
      room.processListedThreadRoots([new MatrixEvent(root)], true);
      await vi.waitFor(() => expect(updates).toHaveBeenCalled());
      expect(f.rootFetches()).toBe(fetchesBeforeRecovery);
    } else {
      if (source === 'reopening') f.network.rootHeld = undefined;
      const reopening = thread.initialize();
      expect(thread.initialize()).toBe(reopening);
      if (source === 'stopped reopen') {
        await vi.waitFor(() => expect(f.rootFetches()).toBe(2));
        f.client.stopClient();
      }
      await reopening;
      expect(f.rootFetches()).toBe(fetchesBeforeRecovery + 1);
    }
    const stopped = source === 'stopped reopen';
    expect(thread.rootEvent?.getId()).toBe(stopped ? undefined : rootId);
    expect(thread.length).toBe(stopped ? count : Math.max(count, summaryCount));
    expect(thread.hasCurrentUserParticipated).toBe(!stopped);
    if (stopped) expect(updates).not.toHaveBeenCalled();
    expect(thread.liveTimeline).toBe(timeline);
    expect(thread.replyToEvent).toBe(shown);
    expect(f.relationPages()).toBe(1);
  });

  it.each(['root', 'relations', 'fallback root'] as const)(
    'aborts the first open during a held %s request when the client stops',
    async (phase) => {
      vi.useFakeTimers();
      const rootId = rootIdAt(1);
      const f = server({ roots: [summarizedRoot(rootId, 1)] });
      const room = roomFor(f.client);
      const held = new Promise<void>(() => {});
      if (phase === 'relations') f.network.relationsHeld = held;
      else f.network.rootHeld = held;
      f.network.relationsEnd = phase === 'fallback root';
      const cached = new MatrixEvent(reply(rootId, 1));
      await room.addLiveEvents([cached], { addToState: false, fromCache: true });
      const thread = room.getThread(rootId)!;
      const opening = thread.initialize();
      const signals = phase === 'relations' ? f.relationRequestSignals : f.rootRequestSignals;
      const rootRequests = phase === 'fallback root' ? 2 : 1;
      const relationPages = phase === 'root' ? 0 : 1;
      if (phase === 'fallback root') await vi.advanceTimersByTimeAsync(15_000);
      await vi.waitFor(() => expect(signals).toHaveLength(phase === 'fallback root' ? 2 : 1));
      expect(signals.at(-1)?.aborted).toBe(false);

      f.client.stopClient();
      expect(signals.at(-1)?.aborted).toBe(true);
      await opening;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(thread.initialEventsFetched).toBe(false);
      if (phase !== 'fallback root') expect(thread.findEventById(cached.getId()!)).toBe(cached);
      expect(f.rootFetches()).toBe(rootRequests);
      expect(f.relationPages()).toBe(relationPages);
    }
  );

  it.each(['last page', 'later live reply'] as const)('adopts root metadata from the %s fetch', async (source) => {
    vi.useFakeTimers();
    const rootId = rootIdAt(1);
    const f = server({ roots: [summarizedRoot(rootId, 45)] });
    const room = roomFor(f.client);
    const otherReply = (index: number) => ({ ...reply(rootId, index), sender: '@bob:example.org' });
    f.network.relationsChunk = [otherReply(1)];
    if (source === 'last page') {
      f.network.relationsEnd = true;
      f.network.rootHeld = new Promise(() => {});
    } else {
      f.network.rootError = 503;
    }
    await room.addLiveEvents([new MatrixEvent(otherReply(1))], { addToState: false, fromCache: true });
    const thread = room.getThread(rootId)!;
    const opening = thread.initialize();
    await vi.waitFor(() => expect(f.rootFetches()).toBe(1));
    if (source === 'last page') {
      f.network.rootHeld = undefined;
      await vi.advanceTimersByTimeAsync(15_000);
    }
    await opening;
    expect(thread.initialEventsFetched).toBe(true);

    const timeline = thread.liveTimeline;
    if (source === 'later live reply') {
      expect(thread.rootEvent).toBeUndefined();
      expect(thread.hasCurrentUserParticipated).toBe(false);
      expect(f.rootFetches()).toBe(1);
      f.network.rootError = undefined;
      await room.addLiveEvents([new MatrixEvent(otherReply(2))], { addToState: false, fromCache: false });
      await vi.waitFor(() => expect(thread.length).toBe(45));
    }
    expect(f.rootFetches()).toBe(2);
    expect(f.relationPages()).toBe(1);
    expect(thread.rootEvent?.getId()).toBe(rootId);
    expect(thread.length).toBe(45);
    expect(thread.hasCurrentUserParticipated).toBe(true);
    expect(thread.liveTimeline).toBe(timeline);
    expect(thread.replyToEvent?.getId()).toBe(otherReply(source === 'last page' ? 1 : 2).event_id);
  });

  it('applies a recovered summary after both requests from an offline open failed', async () => {
    const rootId = rootIdAt(1);
    const f = server({ roots: [summarizedRoot(rootId, 21)] });
    const room = roomFor(f.client);
    const addReply = (index: number, fromCache: boolean) =>
      room.addLiveEvents(
        [new MatrixEvent({ ...reply(rootId, index, 30 + index), sender: '@bob:example.org' })],
        { addToState: false, fromCache }
      );
    f.network.rootError = 503;
    f.network.relationsDown = true;
    await addReply(1, true);
    const thread = room.getThread(rootId)!;
    await thread.initialize();
    expect(thread.rootEvent).toBeUndefined();
    expect(thread.initialEventsFetched).toBe(false);
    expect(thread.hasCurrentUserParticipated).toBe(false);

    f.network.rootError = undefined;
    f.network.relationsDown = false;
    await addReply(2, false);
    await vi.waitFor(() => expect(thread.length).toBe(21));
    expect(thread.rootEvent?.getId()).toBe(rootId);
    expect(thread.hasCurrentUserParticipated).toBe(true);
    await addReply(3, false);
    await settle();
    expect(thread.length).toBe(22);
    expect(thread.hasCurrentUserParticipated).toBe(true);
    expect(f.rootFetches()).toBe(2);
    expect(f.relationPages()).toBe(1);
  });

  it.each(['stop', 'timeout'] as const)('cancels both branches of an encrypted edit lookup on %s', async (cause) => {
    vi.useFakeTimers();
    const f = server();
    const held = new Promise<void>(() => {});
    f.network.rootHeld = held;
    f.network.relationsHeld = held;
    const result = f.client.relations(roomId, '$encrypted-reply', 'm.replace', 'm.room.encrypted', {
      dir: Direction.Backward,
      abortSignal: f.client.getBackgroundAbortSignal(),
      localTimeoutMs: 50,
    });
    const settled = result.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    const signals = [...f.rootRequestSignals, ...f.relationRequestSignals];
    expect(signals.map((signal) => signal.aborted)).toEqual([false, false]);
    if (cause === 'stop') f.client.stopClient();
    else await vi.advanceTimersByTimeAsync(50);
    expect(await settled).toMatchObject({ name: 'AbortError' });
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
  });

  it.each([403, 404])('does not re-request a permanently denied root (%s) on reopen', async (status) => {
    const rootId = rootIdAt(1);
    const root = summarizedRoot(rootId, 1);
    const f = server({ roots: [root] });
    const room = roomFor(f.client);
    f.network.rootError = status;
    f.network.relationsEnd = true;
    await room.addLiveEvents([new MatrixEvent(reply(rootId, 1))], {
      addToState: false,
      fromCache: true,
    });
    const thread = room.getThread(rootId)!;
    await thread.initialize();
    expect(thread.rootEvent).toBeUndefined();
    expect(thread.initialEventsFetched).toBe(true);
    expect(thread.initialize()).toBeUndefined();
    expect(f.rootFetches()).toBe(1);
    expect(f.relationPages()).toBe(1);

    room.processListedThreadRoots([new MatrixEvent(root)], true);
    expect(thread.rootEvent?.getId()).toBe(rootId);
  });

  it('loads a page instead of resetting a zero-count thread that holds a cached reply', async () => {
    const rootId = rootIdAt(1);
    const root = message(rootId, 0);
    const f = server({ roots: [root] });
    const room = roomFor(f.client);
    const thread = room.createThread(rootId, new MatrixEvent(root), [], false, true);
    const cached = new MatrixEvent(reply(rootId, 0));
    thread.addEvent(cached, true);
    expect(thread.length).toBe(0);

    let release!: () => void;
    f.network.relationsHeld = new Promise((resolve) => {
      release = resolve;
    });
    const opening = thread.initialize();
    try {
      await vi.waitFor(() => expect(f.relationPages()).toBe(1));
      expect(thread.lastReply()).toBe(cached);
    } finally {
      release();
      await opening;
    }
    expect(thread.lastReply()?.getId()).toBe(cached.getId());
    expect(thread.initialEventsFetched).toBe(true);
  });

  it('keeps a failed opening from resetting the thread on later events', async () => {
    const root = summarizedRoot(rootIdAt(1), 2);
    const f = server({ roots: [root] });
    const room = roomFor(f.client);
    room.processThreadRoots([f.client.getEventMapper()(root)], true);
    const thread = room.getThread(rootIdAt(1))!;
    f.network.relationsDown = true;
    await thread.initialize();
    // The app's own open bootstrap still fills the timeline.
    const fetched = new MatrixEvent(reply(rootIdAt(1), 1));
    thread.timelineSet.addEventsToTimeline([fetched], true, false, thread.liveTimeline, 'older');
    const pages = f.relationPages();

    const liveReply = new MatrixEvent(reply(rootIdAt(1), 3, 10));
    await room.addLiveEvents([liveReply], { addToState: false });
    await settle();

    expect(f.relationPages()).toBe(pages);
    expect(thread.events).toEqual([fetched, liveReply]);
  });

  it('does not reject events that arrived while a failing first page loaded', async () => {
    const root = summarizedRoot(rootIdAt(1), 2);
    const f = server({ roots: [root] });
    const room = roomFor(f.client);
    room.processThreadRoots([f.client.getEventMapper()(root)], true);
    const thread = room.getThread(rootIdAt(1))!;
    let release!: () => void;
    f.network.relationsHeld = new Promise((resolve) => {
      release = resolve;
    });
    f.network.relationsDown = true;
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const opening = thread.initialize();
      await vi.waitFor(() => expect(f.relationPages()).toBe(1));
      await room.addLiveEvents([new MatrixEvent(reply(rootIdAt(1), 3, 10))], { addToState: false });
      release();
      await opening;
      await settle();
    } finally {
      process.off('unhandledRejection', unhandled);
    }

    expect(unhandled).not.toHaveBeenCalled();
    expect(thread.initialEventsFetched).toBe(false);
  });

  it('keeps edits that arrived during a failed opening for the next one', async () => {
    const root = summarizedRoot(rootIdAt(1), 3);
    const f = server({ roots: [root] });
    const room = roomFor(f.client);
    room.processThreadRoots([f.client.getEventMapper()(root)], true);
    const thread = room.getThread(rootIdAt(1))!;
    const liveReply = reply(rootIdAt(1), 3, 10);
    await room.addLiveEvents([new MatrixEvent(liveReply)], { addToState: false });
    let release!: () => void;
    f.network.rootHeld = new Promise((resolve) => {
      release = resolve;
    });
    f.network.relationsDown = true;

    const opening = thread.initialize();
    await vi.waitFor(() => expect(f.rootFetches()).toBe(1));
    await room.addLiveEvents([edit(liveReply.event_id, 'edited while loading', 11)], {
      addToState: false,
    });
    release();
    await opening;
    f.network.relationsDown = false;
    await thread.initialize();
    await settle();

    // The first page shows this reply as a new object, with the buffered edit replayed onto it.
    expect(thread.findEventById(liveReply.event_id)!.getContent().body).toBe(
      'edited while loading'
    );
  });

  it.each([false, true])(
    'drops an edit and a reaction redacted before opening (after a failed first page: %s)',
    async (failedFirst) => {
      const rootId = rootIdAt(1);
      const f = server({ roots: [summarizedRoot(rootId, 3)] });
      const room = roomFor(f.client);
      room.processThreadRoots([f.client.getEventMapper()(summarizedRoot(rootId, 3))], true);
      const thread = room.getThread(rootId)!;
      const replyId = `${rootId}-reply-3`;
      await room.addLiveEvents([new MatrixEvent(reply(rootId, 3, 10))], { addToState: false });
      if (failedFirst) {
        f.network.relationsDown = true;
        await thread.initialize();
        f.network.relationsDown = false;
        await room.addLiveEvents([new MatrixEvent(reply(rootId, 3, 10))], { addToState: false });
      }
      const reaction = new MatrixEvent(
        message('$reaction', 11, {
          'm.relates_to': { rel_type: 'm.annotation', event_id: replyId, key: '🛑' },
        })
      );
      reaction.event.type = 'm.reaction';
      const redaction = (eventId: string, ts: number) =>
        new MatrixEvent({
          ...message(`$redaction-${ts}`, ts),
          type: 'm.room.redaction',
          redacts: eventId,
          content: { redacts: eventId },
        });
      const reactionCount = () =>
        thread.timelineSet.relations
          .getChildEventsForEvent(replyId, 'm.annotation', 'm.reaction')
          ?.getSortedAnnotationsByKey()
          ?.find(([key]) => key === '🛑')?.[1].size ?? 0;
      await room.addLiveEvents([reaction, edit(replyId, 'deleted edit', 12)], {
        addToState: false,
      });
      expect(reactionCount()).toBe(1);

      await room.addLiveEvents([redaction('$reaction', 13), redaction('$edit-12', 14)], {
        addToState: false,
      });
      expect(reactionCount()).toBe(0);
      await thread.initialize();
      await settle();

      expect(thread.initialEventsFetched).toBe(true);
      expect(reactionCount()).toBe(0);
      expect(thread.findEventById(replyId)!.getContent().body).toBe(replyId);
      // Nor does either come back as an event of the opened thread.
      const ids = thread.timeline.map((event) => event.getId());
      expect(ids).not.toContain('$reaction');
      expect(ids).not.toContain('$edit-12');
    }
  );

  it('retries opening a thread whose first page failed', async () => {
    const root = summarizedRoot(rootIdAt(1), 2);
    const f = server({ roots: [root] });
    const room = roomFor(f.client);
    room.processThreadRoots([f.client.getEventMapper()(root)], true);
    const thread = room.getThread(rootIdAt(1))!;

    f.network.relationsDown = true;
    await thread.initialize();
    expect(thread.initialEventsFetched).toBe(false);
    f.network.relationsDown = false;
    await thread.initialize();

    expect(thread.initialEventsFetched).toBe(true);
    expect(thread.events.map((event) => event.getId())).toContain(`${rootIdAt(1)}-reply-2`);
    expect(f.relationPages()).toBe(2);
  });

  it('keeps opened threads from refetching their roots when another thread initializes', async () => {
    const roots = [summarizedRoot(rootIdAt(1), 2), summarizedRoot(rootIdAt(2), 2)];
    const f = server({ roots });
    const room = roomFor(f.client);
    room.processThreadRoots(roots.map(f.client.getEventMapper()), true);
    const [first, second] = roots.map((root) => room.getThread(root.event_id)!);
    await first!.initialize();
    const before = f.requests.length;

    // The second thread's own timeline reset reaches every thread through the room.
    await second!.initialize();
    await room.addLiveEvents([new MatrixEvent(reply(rootIdAt(1), 3, 10))], { addToState: false });
    await settle();

    expect(f.rootFetches(before)).toBe(1);
    expect(f.relationPages(before)).toBe(1);
  });

  it('refreshes only initialized thread roots after a room sync gap', async () => {
    const roots = [summarizedRoot(rootIdAt(1), 2), summarizedRoot(rootIdAt(2), 2)];
    const f = server({ roots });
    const room = roomFor(f.client);
    room.processThreadRoots(roots.map(f.client.getEventMapper()), true);
    const [unopened, initialized] = roots.map((root) => room.getThread(root.event_id)!);
    // As the app's open bootstrap marks a zero-reply root it created itself.
    initialized!.initialEventsFetched = true;
    initialized!.replayEvents = null;
    await room.addLiveEvents([new MatrixEvent(reply(rootIdAt(1), 3, 10))], { addToState: false });

    room.resetLiveTimeline('back', 'forward');
    await settle();
    await room.addLiveEvents(
      [new MatrixEvent(reply(rootIdAt(1), 4, 20)), new MatrixEvent(reply(rootIdAt(2), 3, 21))],
      { addToState: false }
    );
    await settle();

    // The unopened thread keeps its live count instead of its stored summary.
    expect(unopened!.length).toBe(4);
    expect(
      f.requests
        .map((url) => decodeURIComponent(url.pathname))
        .filter((path) => path.includes('/event/'))
    ).toEqual([`/_matrix/client/v3/rooms/${roomId}/event/${rootIdAt(2)}`]);
  });

  it('applies edits made after opening to the replies the first page shows', async () => {
    const rootId = rootIdAt(1);
    const f = server({ roots: [summarizedRoot(rootId, 1)] });
    const room = roomFor(f.client);
    room.processThreadRoots([f.client.getEventMapper()(summarizedRoot(rootId, 1))], true);
    const thread = room.getThread(rootId)!;
    // The page returns this reply again as a new object.
    const replyId = `${rootId}-reply-1`;
    await room.addLiveEvents([new MatrixEvent(reply(rootId, 1))], { addToState: false });
    await room.addLiveEvents([edit(replyId, 'before opening', 5)], { addToState: false });

    await thread.initialize();
    await room.addLiveEvents([edit(replyId, 'after opening', 6)], { addToState: false });
    await settle();

    expect(thread.findEventById(replyId)!.getContent().body).toBe('after opening');
  });

  it('streams edits of a summary-only reply without a request per edit', async () => {
    const rootId = rootIdAt(1);
    const f = server({ roots: [summarizedRoot(rootId, 2)] });
    const room = roomFor(f.client);
    room.processThreadRoots([f.client.getEventMapper()(summarizedRoot(rootId, 2))], true);
    const thread = room.getThread(rootId)!;
    // The thread knows this reply only from its root's summary.
    const replyId = `${rootId}-reply-2`;

    for (let chunk = 1; chunk <= 5; chunk += 1) {
      await room.addLiveEvents([edit(replyId, `chunk ${chunk}`, 10 + chunk)], {
        addToState: false,
      });
    }
    await settle();
    expect(f.requests).toHaveLength(0);
    // Only the newest edit waits for the first page.
    expect(thread.replayEvents).toHaveLength(1);

    await thread.initialize();
    await settle();
    expect(f.rootFetches()).toBe(1);
    expect(f.relationPages()).toBe(1);
    expect(thread.findEventById(replyId)!.getContent().body).toBe('chunk 5');
  });

  it('replays what an unopened thread buffered as history, not as new events', async () => {
    // Opening a thread announced each buffered reaction and edit as a live event, one at a
    // time, so live-event listeners saved and rendered each on its own.
    const rootId = rootIdAt(1);
    const f = server({ roots: [summarizedRoot(rootId, 30)] });
    // Tuwunel serves recursive relations, so the SDK appends replayed relations.
    f.client.canSupport.set(Feature.RelationsRecursion, ServerSupport.Stable);
    const room = roomFor(f.client);
    room.processThreadRoots([f.client.getEventMapper()(summarizedRoot(rootId, 30))], true);
    const thread = room.getThread(rootId)!;
    // The saved sync holds the replies, then their reactions and streamed edits.
    await room.addLiveEvents(
      Array.from({ length: 30 }, (_, index) => new MatrixEvent(reply(rootId, index + 1))),
      { addToState: false, fromCache: true }
    );
    const relations = Array.from({ length: 30 }, (_, index) => {
      const replyId = `${rootId}-reply-${index + 1}`;
      const reaction = new MatrixEvent(
        message(`$reaction-${index}`, 100 + index, {
          'm.relates_to': { rel_type: 'm.annotation', event_id: replyId, key: '🛑' },
        })
      );
      reaction.event.type = 'm.reaction';
      return [reaction, edit(replyId, `final ${index + 1}`, 200 + index)];
    }).flat();
    await room.addLiveEvents(relations, { addToState: false, fromCache: true });
    expect(thread.replayEvents).toHaveLength(60);
    await settle();
    const live = vi.fn();
    const updates = vi.fn();
    room.on(RoomEvent.Timeline, (_event, _room, toStart, _removed, data) => {
      if (!toStart && data?.liveEvent) live();
    });
    room.on(ThreadEvent.Update, updates);

    await thread.initialize();
    await settle();

    expect(live).not.toHaveBeenCalled();
    // The opening's own updates, not one per replayed event.
    expect(updates.mock.calls.length).toBeLessThanOrEqual(2);
    // The first page holds the latest reply, whose buffered edit still applies.
    expect(thread.findEventById(`${rootId}-reply-30`)!.getContent().body).toBe('final 30');
    const stopCount = thread.timelineSet.relations
      .getChildEventsForEvent(`${rootId}-reply-1`, 'm.annotation', 'm.reaction')
      ?.getSortedAnnotationsByKey()
      ?.find(([key]) => key === '🛑')?.[1].size;
    expect(stopCount).toBe(1);
  });

  it('lists encrypted threads without fetching their edits', async () => {
    const f = server();
    const room = roomFor(f.client);
    const encryptedRoot = (rootId: string): IEvent => {
      const root = summarizedRoot(rootId, 1);
      const relations = root.unsigned['m.relations'] as { 'm.thread': { latest_event: IEvent } };
      relations['m.thread'].latest_event = {
        ...relations['m.thread'].latest_event,
        type: 'm.room.encrypted',
        content: {
          algorithm: 'm.megolm.v1.aes-sha2',
          ciphertext: 'ciphertext',
          'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
        },
      };
      return root;
    };
    const mapper = f.client.getEventMapper();

    // Without relations recursion, the SDK fetched each encrypted reply's latest edit.
    restoreCachedRoomThreads(
      room,
      Array.from({ length: 10 }, (_, index) => ({
        rootEvent: mapper(encryptedRoot(rootIdAt(index))),
      }))
    );
    await settle();

    expect(f.requests).toHaveLength(0);
  });

  it('gives a shown thread its server count when its replies came with its root', async () => {
    const rootId = rootIdAt(1);
    const f = server({ roots: [summarizedRoot(rootId, 2)] });
    const room = roomFor(f.client);
    await room.addLiveEvents(
      [summarizedRoot(rootId, 2), reply(rootId, 1), reply(rootId, 2)].map(
        (event) => new MatrixEvent(event)
      ),
      { addToState: false, fromCache: true }
    );
    const thread = room.getThread(rootId)!;
    await settle();

    await thread.initialize();
    await settle();

    expect(thread.length).toBe(2);
  });

  it('upgrades unopened threads from listed summaries without stale or older rollbacks', async () => {
    const rootId = rootIdAt(1);
    const f = server({ roots: [summarizedRoot(rootId, 3)] });
    const room = roomFor(f.client);
    const mapper = f.client.getEventMapper();
    restoreCachedRoomThreads(room, [{ rootEvent: mapper(summarizedRoot(rootId, 1)) }]);
    const thread = room.getThread(rootId)!;
    expect(thread.length).toBe(1);

    await loadRoomThreads(room);
    await settle();
    expect(thread.length).toBe(3);
    expect(thread.replyToEvent?.getId()).toBe(`${rootId}-reply-3`);

    // Cached history prepends the stale copy again.
    room.processThreadRoots([mapper(summarizedRoot(rootId, 1))], false);
    await room.addLiveEvents([new MatrixEvent(reply(rootId, 4, 10))], { addToState: false });
    // A listing requested before that reply arrived.
    room.threadsTimelineSets.forEach((set) => set.resetLiveTimeline());
    await room.client.paginateEventTimeline(room.threadsTimelineSets[0]!.getLiveTimeline(), {
      backwards: true,
    });
    await settle();

    expect(thread.length).toBe(4);
    expect(thread.replyToEvent?.getId()).toBe(`${rootId}-reply-4`);
    expect(f.rootFetches()).toBe(0);
    expect(f.relationPages()).toBe(0);
  });

  it.each([false, true])('applies a newer bundled edit to the shown reply (cached: %s)', async (cached) => {
    const rootId = rootIdAt(1);
    const latestWithEdit = (body: string, ts: number): IEvent => ({
      ...reply(rootId, 2),
      unsigned: { 'm.relations': { 'm.replace': edit(`${rootId}-reply-2`, body, ts).event } },
    });
    const listedRoot = (body: string, ts: number): IEvent => ({
      ...message(rootId, 0),
      unsigned: {
        'm.relations': {
          'm.thread': {
            count: 2,
            current_user_participated: true,
            latest_event: latestWithEdit(body, ts),
          },
        },
      },
    });
    const f = server();
    const room = roomFor(f.client);
    const root = f.client.getEventMapper()(listedRoot('partial', 5));
    room.processThreadRoots([root], true);
    const cachedReply = cached ? f.client.getEventMapper()(latestWithEdit('partial', 5)) : undefined;
    if (cachedReply) {
      await room.addLiveEvents([cachedReply], { addToState: false, fromCache: true });
    }
    const thread = room.getThread(rootId)!;
    await settle();
    if (cachedReply) expect(thread.lastReply()).toBe(cachedReply);
    expect(thread.replyToEvent?.getContent().body).toBe('partial');

    // The mapper merges a later listing into the same root object.
    root.setUnsigned(listedRoot('final answer', 6).unsigned);
    room.processListedThreadRoots([root], true);
    await settle();

    expect(thread.replyToEvent?.getContent().body).toBe('final answer');
    if (cachedReply) expect(cachedReply.getContent().body).toBe('final answer');
  });

  it('keeps a live reply over a listing with the same timestamp', async () => {
    const rootId = rootIdAt(1);
    const f = server();
    const room = roomFor(f.client);
    room.processThreadRoots([f.client.getEventMapper()(summarizedRoot(rootId, 1))], true);
    const thread = room.getThread(rootId)!;
    const liveReply = new MatrixEvent(reply(rootId, 2, 10));
    await room.addLiveEvents([liveReply], { addToState: false });

    // A listing taken just before that reply, whose latest reply has the same timestamp.
    room.processListedThreadRoots([f.client.getEventMapper()(summarizedRoot(rootId, 1, 9))], true);
    await settle();

    expect(thread.replyToEvent).toBe(liveReply);
    expect(thread.length).toBe(2);
  });

  // Regression (P3-webkit-cards-F008): cards of busy threads counted one reply too many on slow
  // clients. A root fetched or listed while sync still carried the thread's newest events counts
  // them, and their arrival through sync counted them again.
  it('does not count again the replies its summary counted when sync brings them later', async () => {
    const rootId = rootIdAt(2);
    const f = server();
    const room = roomFor(f.client);
    const mapper = f.client.getEventMapper();
    // The summary counts two events, the newest of them at 12.
    room.processThreadRoots([mapper(summarizedRoot(rootId, 2, 10))], true);
    const thread = room.getThread(rootId)!;
    await settle();
    expect(thread.length).toBe(2);

    await room.addLiveEvents([new MatrixEvent(reply(rootId, 1, 11))], { addToState: false });
    await room.addLiveEvents([new MatrixEvent(reply(rootId, 2, 12))], { addToState: false });
    await settle();
    expect(thread.length).toBe(2);

    // A reply after the summary's newest counts.
    await room.addLiveEvents([new MatrixEvent(reply(rootId, 3, 13))], { addToState: false });
    await settle();
    expect(thread.length).toBe(3);
  });

  // Regression (P3-webkit-cards-F001, F002): on slow clients thread cards showed a reply at its
  // first tool call long after its finishing edit, or the person's question instead of the reply.
  // Showing a thread emptied its timeline until its first page arrived, and for good when the page
  // failed; meanwhile its card fell back to the root's summary of that moment, or to the root.
  describe.each(['loads', 'fails'])('while a shown thread first page %s', (outcome) => {
    const preview = (room: Room, rootId: string) =>
      resolveThreadPresentationSnapshot({
        room,
        threadRootId: rootId,
        thread: room.getThread(rootId),
        rootEvent: room.getThread(rootId)?.rootEvent,
      }).latestReplyPreviewText;
    /** Shows `thread` as a card does, with the page held; returns what releases the page. */
    const show = async (f: ReturnType<typeof server>, thread: Thread) => {
      let release!: () => void;
      f.network.relationsHeld = new Promise((resolve) => {
        release = resolve;
      });
      f.network.relationsDown = outcome === 'fails';
      const opening = thread.initialize();
      await vi.waitFor(() => expect(f.relationPages()).toBe(1));
      return async () => {
        release();
        await opening;
        await settle();
      };
    };

    it('keeps a reply on its newest edit', async () => {
      const rootId = rootIdAt(1);
      const replyId = `${rootId}-reply-2`;
      const firstTool = edit(replyId, '🔧 1 tool', 20);
      // The root as the server returns it mid-stream: its summary bundles the first tool call.
      const midStream = summarizedRoot(rootId, 2);
      const latest = {
        ...reply(rootId, 2, 10),
        unsigned: { 'm.relations': { 'm.replace': firstTool.event } },
      };
      Object.assign((midStream.unsigned['m.relations'] as Record<string, object>)['m.thread']!, {
        latest_event: latest,
        'io.mindroom.latest_reply': latest,
      });
      const f = server({ roots: [midStream] });
      f.client.canSupport.set(Feature.RelationsRecursion, ServerSupport.Stable);
      const room = roomFor(f.client);
      const stopWatching = keepUnopenedThreadEditsShown(f.client);
      room.processThreadRoots([f.client.getEventMapper()(summarizedRoot(rootId, 1))], true);
      await room.addLiveEvents([new MatrixEvent(reply(rootId, 2, 10))], { addToState: false });
      await room.addLiveEvents([firstTool], { addToState: false });
      await settle();
      expect(preview(room, rootId)).toBe('🔧 1 tool');

      const finish = await show(f, room.getThread(rootId)!);
      await room.addLiveEvents([edit(replyId, '🔧 2 tools', 21)], { addToState: false });
      await room.addLiveEvents([edit(replyId, '🔧 3 tools · Finished', 22)], { addToState: false });
      await settle();
      expect(preview(room, rootId)).toBe('🔧 3 tools · Finished');

      await finish();
      expect(preview(room, rootId)).toBe('🔧 3 tools · Finished');
      stopWatching();
    });

    it('keeps a finished reply, not the question, after its title notice', async () => {
      const rootId = rootIdAt(1);
      const title = message(`${rootId}-reply-2`, 12, {
        msgtype: 'm.notice',
        body: 'Thread title',
        'io.mindroom.thread_summary': { summary: 'Thread title' },
        'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
      });
      const titled = summarizedRoot(rootId, 2);
      (titled.unsigned['m.relations'] as Record<string, { latest_event: IEvent }>)[
        'm.thread'
      ]!.latest_event = title;
      const f = server({ roots: [titled] });
      f.client.canSupport.set(Feature.RelationsRecursion, ServerSupport.Stable);
      const room = roomFor(f.client);
      await room.addLiveEvents([new MatrixEvent(message(rootId, 1))], { addToState: false });
      const answer = message(`${rootId}-reply-1`, 11, {
        body: 'The answer',
        'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
      });
      await room.addLiveEvents([new MatrixEvent(answer), new MatrixEvent(title)], {
        addToState: false,
      });
      await settle();
      expect(preview(room, rootId)).toBe('The answer');

      const finish = await show(f, room.getThread(rootId)!);
      expect(preview(room, rootId)).toBe('The answer');
      if (outcome === 'fails') {
        await finish();
        expect(preview(room, rootId)).toBe('The answer');
      }
    });
  });

  it('replaces the events a shown thread held with its first page, keeping those that came meanwhile', async () => {
    const rootId = rootIdAt(1);
    // The page holds the thread's latest reply, which sync has not brought yet.
    const f = server({ roots: [summarizedRoot(rootId, 2)] });
    const room = roomFor(f.client);
    room.processThreadRoots([f.client.getEventMapper()(summarizedRoot(rootId, 1))], true);
    await room.addLiveEvents([new MatrixEvent(reply(rootId, 1, 1))], { addToState: false });
    const thread = room.getThread(rootId)!;
    let release!: () => void;
    f.network.relationsHeld = new Promise((resolve) => {
      release = resolve;
    });
    const opening = thread.initialize();
    await vi.waitFor(() => expect(f.relationPages()).toBe(1));
    await room.addLiveEvents([new MatrixEvent(reply(rootId, 3, 30))], { addToState: false });
    release();
    await opening;
    await settle();

    expect(thread.events.map((event) => event.getId())).toEqual([
      `${rootId}-reply-2`,
      `${rootId}-reply-3`,
    ]);
  });

  it('asks for the latest first page after a room sync gap, and keeps the gap when it fails', async () => {
    const rootId = rootIdAt(1);
    const f = server({ roots: [summarizedRoot(rootId, 2)] });
    const room = roomFor(f.client);
    room.processThreadRoots([f.client.getEventMapper()(summarizedRoot(rootId, 1))], true);
    room.resetLiveTimeline('back', 'forward');
    await room.addLiveEvents([new MatrixEvent(reply(rootId, 2, 10))], { addToState: false });
    await settle();
    const thread = room.getThread(rootId)!;
    // The gap's token, converted for thread pagination.
    expect(thread.liveTimeline.getPaginationToken(Direction.Backward)).toBe('end');

    f.network.relationsDown = true;
    await thread.initialize();

    const page = f.requests.find((url) => /\/relations\//.test(url.pathname))!;
    expect(page.searchParams.get('from')).toBeNull();
    expect(thread.events.map((event) => event.getId())).toEqual([`${rootId}-reply-2`]);
    expect(thread.liveTimeline.getPaginationToken(Direction.Backward)).toBe('end');
  });

  it('records room sync gaps on 200 unopened threads without allocating timelines', async () => {
    const f = server();
    const room = roomFor(f.client);
    const mapper = f.client.getEventMapper();
    room.processThreadRoots(
      Array.from({ length: 200 }, (_, index) => mapper(summarizedRoot(rootIdAt(index), 1))),
      true
    );
    for (let gap = 0; gap < 20; gap += 1) room.resetLiveTimeline(`back-${gap}`, `forward-${gap}`);
    await settle();

    const timelines = () =>
      room
        .getThreads()
        .reduce((total, thread) => total + thread.timelineSet.getTimelines().length, 0);
    expect(timelines()).toBe(200);
    // One conversion per gap for the whole room, plus the earliest forward boundary.
    expect(f.requests.filter((url) => url.pathname.endsWith('/messages'))).toHaveLength(21);
    expect(f.rootFetches() + f.relationPages()).toBe(0);
  });

  it('caps background root requests without blocking replies or opening a cached thread', async () => {
    const roots = Array.from({ length: 6 }, (_, index) => summarizedRoot(rootIdAt(index), 1));
    const f = server({ roots });
    const room = roomFor(f.client);
    let release!: () => void;
    f.network.rootHeld = new Promise((resolve) => {
      release = resolve;
    });
    const addReplies = (batch: IEvent[], fromCache: boolean) =>
      room.addLiveEvents(batch.map((item) => new MatrixEvent(item)), { addToState: false, fromCache });
    await addReplies(roots.map((root) => reply(root.event_id, 1)), true);
    const newReply = vi.fn();
    room.getThread(rootIdAt(4))!.on(ThreadEvent.NewReply, newReply);
    await addReplies(roots.slice(0, 5).map((root) => reply(root.event_id, 2)), false);

    await vi.waitFor(() => expect(newReply).toHaveBeenCalledOnce());
    expect(f.rootFetches()).toBe(4);

    f.network.rootHeld = undefined;
    const opened = room.getThread(rootIdAt(5))!;
    await opened.initialize();
    expect(opened.rootEvent?.getId()).toBe(rootIdAt(5));
    expect(opened.initialEventsFetched).toBe(true);
    expect(f.rootFetches()).toBe(5);

    release();
    await vi.waitFor(() => expect(room.getThread(rootIdAt(4))?.rootEvent?.getId()).toBe(rootIdAt(4)));
    expect(f.rootFetches()).toBe(6);
  });

  it.each(['timeout', 503, 403, 404] as const)('retries a missing root only after a transient failure (%s)', async (failure) => {
    vi.useFakeTimers();
    const f = server();
    const room = roomFor(f.client);
    const rootId = rootIdAt(1);
    const addReply = (index: number) =>
      room.addLiveEvents([new MatrixEvent(reply(rootId, index))], {
        addToState: false,
        fromCache: false,
      });
    if (failure === 'timeout') f.network.rootHeld = new Promise(() => {});
    else f.network.rootError = failure;

    await addReply(1);
    await vi.advanceTimersByTimeAsync(failure === 'timeout' ? 15_000 : 0);
    expect(f.rootFetches()).toBe(1);
    expect(room.getThread(rootId)?.rootEvent).toBeUndefined();

    f.network.rootHeld = undefined;
    f.network.rootError = undefined;
    await addReply(2);
    await vi.advanceTimersByTimeAsync(0);
    if (failure === 403 || failure === 404) {
      expect(f.rootFetches()).toBe(1);
      expect(room.getThread(rootId)?.rootEvent).toBeUndefined();
    } else {
      await vi.waitFor(() => expect(room.getThread(rootId)?.rootEvent?.getId()).toBe(rootId));
      expect(f.rootFetches()).toBe(2);
    }
  });

  it('stops active and queued background root requests, then permits retry on restart', async () => {
    const f = server();
    const room = roomFor(f.client);
    let release!: () => void;
    f.network.rootHeld = new Promise((resolve) => {
      release = resolve;
    });
    const addReplies = (ids: string[], index: number) =>
      room.addLiveEvents(ids.map((id) => new MatrixEvent(reply(id, index))), {
        addToState: false,
        fromCache: false,
      });
    const ids = Array.from({ length: 6 }, (_, i) => rootIdAt(i));
    await addReplies(ids, 1);
    await vi.waitFor(() => expect(f.rootFetches()).toBe(4));
    const sendSignal = f.client.http.getAbortSignal();
    expect(f.rootRequestSignals.map((signal) => signal.aborted)).toEqual(Array(4).fill(false));

    f.client.stopClient();
    expect(f.rootRequestSignals.map((signal) => signal.aborted)).toEqual(Array(4).fill(true));
    expect(sendSignal.aborted).toBe(false);
    release();
    await settle();
    expect(f.rootFetches()).toBe(4);
    expect(room.getThreads().every((thread) => !thread.rootEvent)).toBe(true);

    try {
      await f.client.startClient({ threadSupport: true });
      await addReplies([rootIdAt(0)], 2);
      await vi.waitFor(() => expect(room.getThread(rootIdAt(0))?.rootEvent?.getId()).toBe(rootIdAt(0)));
      expect(f.rootFetches()).toBe(5);
    } finally {
      f.client.stopClient();
    }
  });

  it('uses listed participation unless the current user has a newer local reply', async () => {
    const f = server();
    const room = roomFor(f.client);
    const ended = rootIdAt(1);
    const continuing = rootIdAt(2);
    room.processThreadRoots([new MatrixEvent(summarizedRoot(ended, 1))], true);
    expect(room.getThread(ended)?.hasCurrentUserParticipated).toBe(true);
    await room.addLiveEvents([new MatrixEvent(reply(continuing, 2, 50))], {
      addToState: false,
      fromCache: true,
    });
    const noParticipation = (id: string) => {
      const root = summarizedRoot(id, 1);
      const summary = root.unsigned['m.relations'] as {
        'm.thread': { current_user_participated: boolean };
      };
      summary['m.thread'].current_user_participated = false;
      return new MatrixEvent(root);
    };

    room.processListedThreadRoots([noParticipation(ended), noParticipation(continuing)], true);
    expect(room.getThread(ended)?.hasCurrentUserParticipated).toBe(false);
    expect(room.getThread(continuing)?.rootEvent?.getId()).toBe(continuing);
    expect(room.getThread(continuing)?.hasCurrentUserParticipated).toBe(true);
  });

  it('adopts a listed root and its count without replacing a newer cached reply', async () => {
    const rootId = rootIdAt(0);
    const f = server({ roots: [summarizedRoot(rootId, 3)] });
    const room = roomFor(f.client);
    const shown = new MatrixEvent(reply(rootId, 4, 50));
    await room.addLiveEvents([shown], { addToState: false, fromCache: true });
    const thread = room.getThread(rootId)!;
    expect(thread.rootEvent).toBeUndefined();

    await loadRoomThreads(room);
    expect(thread.rootEvent?.getId()).toBe(rootId);
    expect(thread.rootEvent?.getThread()).toBe(thread);
    expect(thread.length).toBe(3);
    expect(thread.replyToEvent).toBe(shown);
    expect(f.rootFetches()).toBe(0);
  });

  it('defers all cached missing roots and fetches only the one with a new live reply', async () => {
    const events: IEvent[] = [];
    for (let index = 0; index < 40; index += 1) {
      events.push(message(rootIdAt(index), index * 10), reply(rootIdAt(index), 1, index * 10 + 1));
    }
    const missingRoots = ['$old-root', '$other-root', '$third-root'];
    events.push(...missingRoots.map((id) => reply(id, 7, 500)));
    const savedSync: ISavedSync = {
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
                } as IEvent,
              ],
            },
            timeline: { events, prev_batch: 'cached-history' },
            ephemeral: { events: [] },
            account_data: { events: [] },
          },
        } as unknown as ISavedSync['roomsData']['join'],
        invite: {},
        leave: {},
        knock: {},
      },
    };
    const store = new MemoryStore();
    vi.spyOn(store, 'getSavedSync').mockResolvedValue(savedSync);
    vi.spyOn(store, 'getSavedSyncToken').mockResolvedValue('cached-token');
    // The first live sync brings a new reply to every thread and edits of their cached replies.
    const catchUp = Array.from({ length: 40 }, (_, index) => [
      reply(rootIdAt(index), 2, 1000 + index),
      edit(`${rootIdAt(index)}-reply-1`, `edited ${index}`, 2000 + index).event,
    ]).flat();
    catchUp.push(reply('$old-root', 8, 3000));
    const f = server({
      roots: [summarizedRoot('$old-root', 3)],
      store,
      syncs: [
        {
          next_batch: 'live-token',
          rooms: { join: { [roomId]: { timeline: { events: catchUp, limited: false } } } },
        },
      ],
    });
    // Production starts with cached server versions (clientSyncPolicy.startClient).
    (f.client as unknown as { serverVersionsPromise: Promise<unknown> }).serverVersionsPromise =
      Promise.resolve({ versions: ['v1.4', 'v1.10'], unstable_features: {} });

    await f.client.startClient({ threadSupport: true, lazyLoadMembers: true });
    await vi.waitFor(() =>
      expect(f.requests.filter((url) => url.pathname.endsWith('/sync'))).toHaveLength(2)
    );
    await settle();
    f.client.stopClient();

    const room = f.client.getRoom(roomId)!;
    expect(room.getThreads()).toHaveLength(43);
    expect(room.getThread('$old-root')?.rootEvent?.getId()).toBe('$old-root');
    expect(room.getThread('$old-root')?.replyToEvent?.getId()).toBe('$old-root-reply-8');
    expect(room.getThread('$other-root')?.rootEvent).toBeUndefined();
    expect(room.getThread(rootIdAt(7))!.replyToEvent?.getId()).toBe(`${rootIdAt(7)}-reply-2`);
    const beforeSync = f.requests.slice(
      0,
      f.requests.findIndex((url) => url.pathname.endsWith('/sync'))
    );
    expect(beforeSync.filter((url) => /\/relations\//.test(url.pathname))).toHaveLength(0);
    expect(beforeSync.filter((url) => /\/event\//.test(url.pathname))).toHaveLength(0);
    expect(f.rootFetches()).toBe(1);
    expect(f.relationPages()).toBe(0);
  });
});
