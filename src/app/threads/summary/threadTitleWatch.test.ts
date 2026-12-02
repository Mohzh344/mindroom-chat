import {
  ClientEvent,
  createClient,
  EventStatus,
  MatrixEvent,
  MatrixEventEvent,
  RoomEvent,
  RoomStateEvent,
  type IEvent,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { DecryptionError } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { DecryptionFailureCode } from 'matrix-js-sdk/lib/crypto-api';
import {
  FeatureSupport,
  FILTER_RELATED_BY_REL_TYPES,
  FILTER_RELATED_BY_SENDERS,
  THREAD_RELATION_TYPE,
  Thread,
  ThreadEvent,
} from 'matrix-js-sdk/lib/models/thread';
import { MemoryStore } from 'matrix-js-sdk/lib/store/memory';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { saveCachedThreadSummaries } from '../../event-store/cache/db';
import { buildThreadRecord } from '../../event-store/threads/threadRecord';
import * as threadSummaryState from '../../event-store/threads/threadSummaryState';
import { getAppliedEdit, installEventContentGuard } from '../../matrix/protocol/untrustedContent';
import { keepThreadTitles } from './threadTitleWatch';
import { mapCachedPagesForOverview } from '../overview/threadOverviewCacheHydration';
import { defined } from '../../../test/utils/defined';

const {
  clearThreadSummarySharedState,
  ensureThreadSummaryStateLoaded,
  forgetRedactedThreadSummaries,
  getThreadSummaryStateSnapshot,
  subscribeToThreadSummaryState,
} = threadSummaryState;

// The titles' disk copy: empty, and every write succeeds.
vi.mock('../../event-store/cache/db', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  loadCachedThreadSummaries: () => Promise.resolve(new Map()),
  saveCachedThreadSummaries: vi.fn().mockResolvedValue(undefined),
  saveCachedThreadSummary: () => Promise.resolve(),
}));

const sessionId = 'session';
const roomId = '!room:example.org';
const agentId = '@agent:example.org';
const personId = '@person:example.org';
const rootId = '$root';
const TITLE = 'Release checklist for the November build';

const message = (
  eventId: string,
  ts: number,
  content: Record<string, unknown>,
  sender = agentId
): IEvent => ({
  event_id: eventId,
  room_id: roomId,
  sender,
  type: 'm.room.message',
  origin_server_ts: ts,
  unsigned: {},
  content: { msgtype: 'm.text', ...content },
});
const inThread = { 'm.relates_to': { rel_type: 'm.thread', event_id: rootId } };
const root = (): IEvent => message(rootId, 1, { body: 'What goes into the release?' }, personId);
const reply = (): IEvent =>
  message('$reply', 100, { body: 'The checklist has 4 items.', ...inThread });
const titleNotice = (id = '$title', ts = 110, text = TITLE): IEvent =>
  message(id, ts, {
    msgtype: 'm.notice',
    body: text,
    'io.mindroom.thread_summary': {
      version: 1,
      summary: text,
      message_count: 1,
      generated_at: '2026-11-05T10:00:00Z',
      model: 'default',
    },
    ...inThread,
  });
const laterQuestion = (): IEvent =>
  message('$later', 200, { body: 'And the changelog?', ...inThread }, personId);
/** The root as the server lists it: its summary names the latest thread event and the count. */
const listedRoot = (latest: IEvent, count: number, title?: IEvent): IEvent => ({
  ...root(),
  unsigned: {
    'm.relations': {
      'm.thread': {
        count,
        current_user_participated: true,
        latest_event: latest,
        ...(title ? { 'io.mindroom.title': title } : {}),
      },
    },
  },
});
/** The title the room's state holds for the thread, as MindRoom would write it. */
const titleState = (summary = TITLE): IEvent => ({
  type: 'io.mindroom.thread_summary',
  event_id: '$title-state',
  room_id: roomId,
  sender: agentId,
  state_key: rootId,
  origin_server_ts: 120,
  unsigned: {},
  content: {
    version: 1,
    summary,
    message_count: 1,
    generated_at: '2026-11-05T10:00:00Z',
    model: 'default',
    event_id: '$title',
  },
});
const encryption = (): IEvent => ({
  type: 'm.room.encryption',
  event_id: '$encryption',
  room_id: roomId,
  sender: personId,
  state_key: '',
  origin_server_ts: 0,
  unsigned: {},
  content: { algorithm: 'm.megolm.v1.aes-sha2' },
});
const membership = (userId: string): IEvent =>
  ({
    type: 'm.room.member',
    event_id: `$member-${userId}`,
    room_id: roomId,
    sender: userId,
    state_key: userId,
    origin_server_ts: 0,
    content: { membership: 'join' },
  }) as IEvent;

const settle = async () => {
  for (let i = 0; i < 20; i += 1) {
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  }
};
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });

const clients: MatrixClient[] = [];
const stops: Array<() => void> = [];

/** A real SDK client against a fake homeserver; `serverThread` is the thread's latest page. */
const fixture = (serverThread: () => IEvent[]) => {
  const pendingSyncs: unknown[] = [];
  const waitingSyncs: Array<(response: Response) => void> = [];
  let batch = 0;
  const mx = createClient({
    baseUrl: 'https://example.org',
    userId: personId,
    accessToken: 'token',
    timelineSupport: true,
    store: new MemoryStore(),
    fetchFn: async (input) => {
      const path = decodeURIComponent(new URL(String(input)).pathname);
      if (path.endsWith('/versions')) return json({ versions: ['v1.4'], unstable_features: {} });
      if (path.endsWith('/pushrules/')) return json({ global: {} });
      if (path.endsWith('/filter')) return json({ filter_id: 'filter' });
      if (path.endsWith('/capabilities')) return json({ capabilities: {} });
      if (path.endsWith('/sync')) {
        const next = pendingSyncs.shift();
        if (next) return json(next);
        return new Promise<Response>((resolve) => {
          waitingSyncs.push(resolve);
        });
      }
      if (path.endsWith('/messages')) return json({ chunk: [], start: 'start', end: 'end' });
      if (path.endsWith(`/event/${rootId}`)) return json(listedRoot(titleNotice(), 2));
      if (path.includes(`/relations/${rootId}`)) return json({ chunk: serverThread() });
      throw new Error(`Unexpected request ${path}`);
    },
  });
  clients.push(mx);
  (mx as MatrixClient & { serverVersionsPromise?: Promise<unknown> }).serverVersionsPromise =
    Promise.resolve({ versions: ['v1.4'], unstable_features: {} });

  const deliver = async (events: IEvent[], state: IEvent[] = []) => {
    batch += 1;
    const response = {
      next_batch: `batch-${batch}`,
      rooms: {
        join: {
          [roomId]: {
            state: { events: [membership(agentId), membership(personId), ...state] },
            timeline: { events, prev_batch: 'before', limited: false },
            ephemeral: { events: [] },
            account_data: { events: [] },
          },
        },
      },
    };
    const waiting = waitingSyncs.shift();
    if (waiting) waiting(json(response));
    else pendingSyncs.push(response);
    await settle();
  };
  const watch = () => {
    const stop = keepThreadTitles(mx, sessionId);
    stops.push(stop);
    return stop;
  };
  const start = async (keep = true) => {
    if (keep) watch();
    void mx.startClient({ threadSupport: true, lazyLoadMembers: true });
    await vi.waitFor(() => expect(waitingSyncs.length > 0 || pendingSyncs.length > 0).toBe(true));
    await settle();
  };
  const room = (): Room => mx.getRoom(roomId)!;
  /** The title the thread's card, sidebar row and Threads page row show. */
  const title = () =>
    buildThreadRecord({
      room: room(),
      threadRootId: rootId,
      summaryInfo: getThreadSummaryStateSnapshot(sessionId, roomId).get(rootId),
    }).presentation.primarySummaryText;
  return { mx, deliver, start, room, title, watch };
};

const loadedThread = async (replyCount = 0) => {
  const f = fixture(() => []);
  await f.start(false);
  await f.deliver([listedRoot(laterQuestion(), replyCount + 2)]);
  const room = f.room();
  const thread = defined(room.getThread(rootId), 'the listed thread');
  const timelineSet = thread.getUnfilteredTimelineSet();
  const map = (raw: IEvent) => f.mx.getEventMapper({ decrypt: false })(raw);
  const insert = (event: MatrixEvent) =>
    timelineSet.insertEventIntoTimeline(
      event,
      timelineSet.getLiveTimeline(),
      room.currentState,
      false
    );
  thread.events.push(
    ...Array.from({ length: replyCount }, (_, i) => map(message(`$reply-${i}`, 300 + i, inThread)))
  );
  const redaction = (id: string): IEvent => ({
    ...message('$redaction', 800, {}),
    type: 'm.room.redaction',
    redacts: id,
  });
  const redact = (id: string) => {
    room.tryApplyRedaction(map(redaction(id)));
    // Model the cache write-through, including its Timeline path for unknown targets.
    forgetRedactedThreadSummaries(sessionId, roomId, new Set([id]));
  };
  return {
    ...f,
    thread,
    timelineSet,
    map,
    insert,
    redact,
    redaction,
    update: () => room.emit(ThreadEvent.Update, thread),
  };
};

const stored = () => getThreadSummaryStateSnapshot(sessionId, roomId).get(rootId);
const editedNotice = () =>
  message('$edit', 700, {
    ...titleNotice().content,
    'm.relates_to': { rel_type: 'm.replace', event_id: '$title' },
    'm.new_content': titleNotice('$edit', 700, 'Edited title').content,
  });
const encrypted = (raw: IEvent): IEvent => ({
  ...raw,
  type: 'm.room.encrypted',
  content: { 'm.relates_to': raw.content['m.relates_to'] },
});
const decrypt = (event: MatrixEvent, raw: IEvent) =>
  event.attemptDecryption({ decryptEvent: async () => ({ clearEvent: raw }) } as never);

const threadNamespaces = [
  FILTER_RELATED_BY_REL_TYPES,
  FILTER_RELATED_BY_SENDERS,
  THREAD_RELATION_TYPE,
];

describe('thread titles a device did not see arrive', () => {
  let support: [FeatureSupport, FeatureSupport, FeatureSupport];
  let namespaces: boolean[];
  beforeAll(installEventContentGuard);
  beforeEach(() => {
    clearThreadSummarySharedState();
    vi.mocked(saveCachedThreadSummaries).mockClear();
    namespaces = threadNamespaces.map((value) => value.name === value.unstable);
    support = [
      Thread.hasServerSideSupport,
      Thread.hasServerSideListSupport,
      Thread.hasServerSideFwdPaginationSupport,
    ];
  });
  afterEach(() => {
    stops.splice(0).forEach((stop) => stop());
    clients.splice(0).forEach((mx) => mx.stopClient());
    [
      Thread.hasServerSideSupport,
      Thread.hasServerSideListSupport,
      Thread.hasServerSideFwdPaginationSupport,
    ] = support;
    threadNamespaces.forEach((value, index) =>
      value.setPreferUnstable(defined(namespaces[index], 'a saved namespace preference'))
    );
    vi.restoreAllMocks();
  });

  it('publishes titles from initial room state and known SDK threads together', async () => {
    const f = fixture(() => [titleNotice(), reply()]);
    await f.start(false);
    const state = titleState('State title');
    await f.deliver(
      [listedRoot(titleNotice(), 2)],
      [
        {
          ...state,
          state_key: '$state-root',
          content: { ...state.content, event_id: '$state-title' },
        },
      ]
    );
    await ensureThreadSummaryStateLoaded(sessionId, roomId);
    const notified = vi.fn(() => [...getThreadSummaryStateSnapshot(sessionId, roomId).keys()]);
    const unsubscribe = subscribeToThreadSummaryState(sessionId, roomId, notified);
    const stop = keepThreadTitles(f.mx, sessionId);
    try {
      expect(notified.mock.results.map(({ value }) => value)).toEqual([['$state-root', rootId]]);
      const summaries = getThreadSummaryStateSnapshot(sessionId, roomId);
      expect(summaries.get('$state-root')?.summaryText).toBe('State title');
      expect(summaries.get(rootId)?.summaryText).toBe(TITLE);
      expect(saveCachedThreadSummaries).toHaveBeenCalledExactlyOnceWith(
        sessionId,
        roomId,
        summaries
      );
    } finally {
      stop();
      unsubscribe();
    }
  });

  it("keeps a title known from the root's server summary after a later reply", async () => {
    const f = fixture(() => [titleNotice(), reply()]);
    await f.start();
    // The thread arrives listed: the server's summary names the title notice as its latest event.
    await f.deliver([listedRoot(titleNotice(), 2)]);
    expect(f.title()).toBe(TITLE);

    await f.deliver([laterQuestion()]);
    expect(f.room().getThread(rootId)?.replyToEvent?.getId()).toBe('$later');
    expect(f.title()).toBe(TITLE);
  });

  it('learns the bundled title from a background thread list with a newer ordinary reply', async () => {
    const f = fixture(() => []);
    await f.start();
    await f.deliver([]);
    const room = f.room();
    const map = f.mx.getEventMapper({ decrypt: false });
    room.processListedThreadRoots([map(listedRoot(laterQuestion(), 3, titleNotice()))], true);
    await settle();
    const thread = defined(room.getThread(rootId), 'the listed thread');
    expect(thread.replyToEvent?.getId()).toBe('$later');
    expect(room.findEventById('$title')).toBeUndefined();
    expect(stored()?.summaryText).toBe(TITLE);
  });

  it('keeps the title a loaded page held', async () => {
    const f = fixture(() => [laterQuestion(), titleNotice(), reply()]);
    await f.start();
    await f.deliver([listedRoot(laterQuestion(), 3)]);
    expect(f.title()).toBe('What goes into the release?');

    // A card on screen loads the thread's latest page, which holds the title notice.
    await f.room().getThread(rootId)?.initialize();
    await settle();
    expect(getThreadSummaryStateSnapshot(sessionId, roomId).get(rootId)?.summaryText).toBe(TITLE);
  });

  it.each(['initial', 'prepend', 'middle'] as const)(
    'finds a title in 250 replies (%s) and checks only the append and latest afterward',
    async (placement) => {
      const f = await loadedThread(250);
      const eventReads = vi.fn();
      const events = new Proxy(f.thread.events, {
        get(target, key, receiver) {
          if (typeof key === 'string' && /^\d+$/.test(key)) eventReads();
          return Reflect.get(target, key, receiver) as unknown;
        },
      });
      vi.spyOn(f.thread, 'events', 'get').mockReturnValue(events);
      const notice = f.map(titleNotice());
      if (placement === 'initial') f.thread.events.unshift(notice);
      f.watch();
      if (placement !== 'initial') {
        expect(stored()).toBeUndefined();
        f.thread.events.splice(placement === 'middle' ? 125 : 0, 0, notice);
        f.update();
      }
      expect(stored()?.summaryText).toBe(TITLE);
      const appended = f.map(message('~append', 600, inThread));
      appended.setStatus(EventStatus.SENDING);
      f.thread.events.push(appended);
      eventReads.mockClear();
      const lookup = vi.spyOn(f.room(), 'findEventById');
      f.update();
      expect(eventReads.mock.calls.length).toBeLessThanOrEqual(4);
      expect(lookup.mock.calls.length).toBeLessThanOrEqual(1);
    }
  );

  it('finds a notice in a same-length replacement timeline between seen replies', async () => {
    const f = await loadedThread();
    const a = f.map(reply());
    const c = f.map(laterQuestion());
    const { events } = f.thread;
    events.splice(0, events.length, f.map(message('$old', 50, inThread)), a, c);
    f.watch();
    expect(stored()).toBeUndefined();

    f.timelineSet.resetLiveTimeline();
    f.thread.events.push(a, f.map(titleNotice()), c);
    expect(f.thread.events).not.toBe(events);
    expect(f.thread.events).toHaveLength(events.length);
    f.update();
    expect(stored()?.summaryText).toBe(TITLE);
  });

  it('does not reread or look up a held latest title when older pages arrive', async () => {
    const f = await loadedThread();
    const latest = f.map(titleNotice());
    f.insert(latest);
    expect(f.room().findEventById('$title')).toBe(latest);
    vi.spyOn(f.thread, 'replyToEvent', 'get').mockReturnValue(latest);
    const lookup = vi.spyOn(f.room(), 'findEventById');
    f.watch();
    expect(stored()?.summaryText).toBe(TITLE);
    const readContent = vi.spyOn(latest, 'getContent');
    for (let page = 0; page < 4; page += 1) {
      const older = Array.from({ length: 25 }, (_, i) => {
        const ts = 109 - page * 25 - i;
        return new MatrixEvent(message(`$older-${ts}`, ts, inThread));
      });
      f.thread.events.unshift(...older.reverse());
      f.update();
    }
    expect(f.thread.events.at(-1)).toBe(latest);
    expect(lookup).not.toHaveBeenCalled();
    expect(readContent).not.toHaveBeenCalled();
  });

  it('does not look up targets of decrypted ordinary edits in a room with many threads', async () => {
    const f = fixture(() => []);
    await f.start(false);
    const ids = Array.from({ length: 12 }, (_, i) => `$thread-${i}`);
    await f.deliver(
      ids.map((id) => ({
        ...listedRoot(
          message(`${id}-reply`, 100, { 'm.relates_to': { rel_type: 'm.thread', event_id: id } }),
          2
        ),
        event_id: id,
      })),
      [encryption()]
    );
    const room = f.room();
    expect(room.getThreads()).toHaveLength(ids.length);
    // Isolate the title watcher from the SDK's own decrypted-event bookkeeping.
    f.mx.removeAllListeners(MatrixEventEvent.Decrypted);
    f.watch();
    const threads = vi.spyOn(room, 'getThreads');
    const lookup = vi.spyOn(room, 'findEventById');
    for (const id of ids) {
      for (let i = 0; i < 4; i += 1) {
        const raw = message(`${id}-edit-${i}`, 200 + i, {
          'm.relates_to': { rel_type: 'm.replace', event_id: `${id}-reply` },
          'm.new_content': { msgtype: 'm.text', body: `Streamed reply ${i}` },
        });
        const edit = new MatrixEvent(encrypted(raw));
        edit.setThreadId(id);
        await decrypt(edit, raw);
        f.mx.emit(MatrixEventEvent.Decrypted, edit);
      }
    }
    expect(threads).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('publishes a non-latest encrypted notice through the client and cleans up listeners', async () => {
    const f = await loadedThread();
    const event = f.map(encrypted(titleNotice()));
    f.thread.events.unshift(event);
    const notify = vi.fn<() => void>();
    vi.spyOn(threadSummaryState, 'subscribeToThreadSummaryState').mockImplementationOnce(
      (session, room, listener) =>
        subscribeToThreadSummaryState(session, room, notify.mockImplementation(listener))
    );
    const count = () => [
      f.mx.listenerCount(MatrixEventEvent.Decrypted),
      f.mx.listenerCount(MatrixEventEvent.Replaced),
      f.mx.listenerCount(ClientEvent.Room),
      f.mx.listenerCount(ClientEvent.DeleteRoom),
      f.room().listenerCount(RoomEvent.LocalEchoUpdated),
      f.room().listenerCount(RoomStateEvent.Events),
      f.room().listenerCount(ThreadEvent.New),
      f.room().listenerCount(ThreadEvent.Update),
    ];
    const before = count();
    const stop = f.watch();
    expect(stored()).toBeUndefined();
    expect(f.thread.replyToEvent).not.toBe(event);
    await decrypt(event, titleNotice());
    expect(stored()?.summaryText).toBe(TITLE);
    event.makeReplaced(f.map(editedNotice()));
    expect(stored()?.summaryText).toBe('Edited title');
    expect(notify).toHaveBeenCalled();
    stop();
    expect(count()).toEqual(before);
    notify.mockClear();
    forgetRedactedThreadSummaries(sessionId, roomId, new Set(['$edit']));
    expect(stored()).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();
  });

  it('reads a detached latest that does not re-emit decryption and removes its listener', async () => {
    const f = await loadedThread();
    const detached = new MatrixEvent(encrypted(titleNotice()));
    const latest = vi.spyOn(f.thread, 'replyToEvent', 'get').mockReturnValue(detached);
    f.watch();
    await decrypt(detached, titleNotice());
    expect(stored()?.summaryText).toBe(TITLE);
    expect(detached.listenerCount(MatrixEventEvent.Decrypted)).toBe(0);
    const pending = new MatrixEvent(encrypted(titleNotice('$pending')));
    latest.mockReturnValue(pending);
    f.update();
    expect(pending.listenerCount(MatrixEventEvent.Decrypted)).toBe(1);
    f.mx.emit(ClientEvent.DeleteRoom, roomId);
    expect(pending.listenerCount(MatrixEventEvent.Decrypted)).toBe(0);
  });

  it('does not republish a redacted title from its detached overview copy', async () => {
    const f = await loadedThread();
    await f.deliver([], [encryption()]);
    const wire = encrypted(titleNotice());
    vi.spyOn(f.mx, 'decryptEventIfNeeded').mockImplementation((event) =>
      decrypt(event, titleNotice())
    );
    f.watch();
    const mapper = await mapCachedPagesForOverview(f.mx, f.room(), [
      { events: [wire], hasMoreBefore: false },
    ]);
    const detached = mapper(wire);
    expect(detached.getThread()).toBeUndefined();
    expect(stored()?.summaryText).toBe(TITLE);
    const canonical = new MatrixEvent(structuredClone(wire));
    canonical.setThread(f.thread);
    f.insert(canonical);
    f.redact('$title');
    expect(canonical.isRedacted()).toBe(true);
    expect(detached.isRedacted()).toBe(false);
    f.mx.emit(MatrixEventEvent.Decrypted, detached);
    f.update();
    expect(stored()).toBeUndefined();
  });

  it('does not recover a detached latest whose canonical copy was redacted', async () => {
    const f = await loadedThread();
    const canonical = f.map(titleNotice());
    const detached = new MatrixEvent(titleNotice());
    f.insert(f.map(titleNotice('$older-title', 90, 'Surviving title')));
    f.insert(canonical);
    vi.spyOn(f.thread, 'replyToEvent', 'get').mockReturnValue(detached);
    f.watch();
    await ensureThreadSummaryStateLoaded(sessionId, roomId);
    expect(stored()?.summaryText).toBe(TITLE);

    f.redact('$title');
    expect(canonical.isRedacted()).toBe(true);
    expect(detached.isRedacted()).toBe(false);
    await Promise.resolve();
    expect(stored()?.summaryText).toBe('Surviving title');
  });

  it.each([
    { redacted: '$title', surviving: undefined },
    { redacted: '$title', surviving: 'Surviving title' },
    { redacted: '$edit', surviving: TITLE },
  ])(
    'does not recover a redacted unindexed listed title ($redacted; fallback: $surviving)',
    async ({ redacted, surviving }) => {
      const f = fixture(() => []);
      await f.start(false);
      const edited = redacted === '$edit';
      await f.deliver([listedRoot(titleNotice(), surviving && !edited ? 2 : 1)]);
      const room = f.room();
      const thread = defined(room.getThread(rootId), 'the listed thread');
      const latest = defined(thread.replyToEvent ?? undefined, 'the bundled latest event');
      expect(latest.getId()).toBe('$title');
      expect(room.findEventById('$title')).toBeUndefined();
      if (edited) {
        latest.makeReplaced(new MatrixEvent(editedNotice()));
        thread.events.push(new MatrixEvent(titleNotice()));
      } else if (surviving) {
        thread.events.push(new MatrixEvent(titleNotice('$older', 90, surviving)));
      }
      f.watch();
      await ensureThreadSummaryStateLoaded(sessionId, roomId);
      expect(stored()?.summaryText).toBe(edited ? 'Edited title' : TITLE);

      forgetRedactedThreadSummaries(sessionId, roomId, new Set([redacted]));
      await Promise.resolve();
      expect(stored()?.summaryText).toBe(surviving);
      room.emit(ThreadEvent.Update, thread);
      expect(stored()?.summaryText).toBe(surviving);
    }
  );

  it('recovers a seen title when the redacted winner was discarded by a timeline reset', async () => {
    const f = await loadedThread();
    const discarded = f.map(titleNotice());
    const older = f.map(titleNotice('$older-title', 90, 'Surviving title'));
    f.insert(older);
    f.insert(discarded);
    f.watch();
    await ensureThreadSummaryStateLoaded(sessionId, roomId);
    expect(stored()?.summaryText).toBe(TITLE);

    f.timelineSet.resetLiveTimeline();
    f.insert(older);
    f.update();
    expect(f.room().findEventById('$title')).toBeUndefined();
    const redacted = vi.fn();
    f.room().on(RoomEvent.Redaction, redacted);
    discarded.on(MatrixEventEvent.BeforeRedaction, redacted);
    f.redact('$title');
    expect(redacted).not.toHaveBeenCalled();
    expect(stored()).toBeUndefined();
    await Promise.resolve();
    expect(stored()?.summaryText).toBe('Surviving title');
  });

  it.each(['target', 'edit'] as const)(
    'publishes the applied bundled edit when %s decrypts first, never a standalone edit',
    async (first) => {
      const f = await loadedThread();
      f.watch();
      const raw = titleNotice();
      const replacement = editedNotice();
      const target = f.map({
        ...encrypted(raw),
        unsigned: { 'm.relations': { 'm.replace': encrypted(replacement) } },
      });
      const edit = defined(target.replacingEvent() ?? undefined, 'the bundled edit');
      const standalone = f.map(encrypted({ ...replacement, event_id: '$standalone' }));
      standalone.setThreadId(rootId);
      await decrypt(standalone, replacement);
      f.thread.events.push(standalone);
      f.update();
      expect(stored()).toBeUndefined();
      // Like an SDK latest_event wrapper, this reply isn't indexed in a room timeline.
      vi.spyOn(f.thread, 'replyToEvent', 'get').mockReturnValue(target);
      const [one, two] =
        first === 'target'
          ? [() => decrypt(target, raw), () => decrypt(edit, replacement)]
          : [() => decrypt(edit, replacement), () => decrypt(target, raw)];
      await one();
      expect(stored()).toBeUndefined();
      await two();
      expect(stored()).toMatchObject({
        summaryText: 'Edited title',
        eventId: '$title',
        replacingEventId: '$edit',
      });
    }
  );

  it('keeps the newer title while a bundled edit fails decryption', async () => {
    const f = await loadedThread();
    const raw = titleNotice('$title', 100, 'Title A');
    const replacement = message('$edit', 300, {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$title' },
      'm.new_content': titleNotice('$edit', 300, 'Title C').content,
    });
    const target = f.map({
      ...raw,
      unsigned: { 'm.relations': { 'm.replace': encrypted(replacement) } },
    });
    const edit = defined(getAppliedEdit(target), 'the bundled edit');
    edit.setThreadId(rootId);
    await edit.attemptDecryption({
      decryptEvent: () =>
        Promise.reject(
          new DecryptionError(DecryptionFailureCode.MEGOLM_UNKNOWN_INBOUND_SESSION_ID, 'withheld')
        ),
    } as never);
    expect(edit.isDecryptionFailure()).toBe(true);
    expect(target.replacingEvent()).toBeNull();
    expect(target.getContent().body).toBe('Title A');
    expect(target.replacingEventDate()?.getTime()).toBe(300);
    f.insert(f.map(titleNotice('$newer-title', 200, 'Title B')));
    f.watch();
    expect(stored()).toMatchObject({ summaryText: 'Title B', eventTs: 200 });

    vi.spyOn(f.thread, 'replyToEvent', 'get').mockReturnValue(target);
    f.update();
    expect(stored()).toMatchObject({ summaryText: 'Title B', eventTs: 200 });
    const threads = vi.spyOn(f.room(), 'getThreads');
    await decrypt(edit, replacement);
    expect(threads).not.toHaveBeenCalled();
    expect(stored()).toMatchObject({ summaryText: 'Title C', eventTs: 300 });
  });

  it('waits for in-place confirmation of a local title echo', async () => {
    const f = await loadedThread();
    const echo = f.map(titleNotice('~local'));
    echo.setStatus(EventStatus.SENT);
    f.thread.events.push(echo);
    f.watch();
    expect(stored()).toBeUndefined();
    echo.handleRemoteEcho(titleNotice());
    f.room().emit(RoomEvent.LocalEchoUpdated, echo, f.room(), '~local', EventStatus.SENT);
    expect(stored()).toMatchObject({ summaryText: TITLE, eventId: '$title', eventTs: 110 });
  });

  it.each(['notice', 'edit', 'unstamped edit', 'bundled edit', 'stop', 'clear'] as const)(
    'recovers an older surviving live notice after redaction (%s)',
    async (kind) => {
      const f = await loadedThread();
      const editWins = kind.endsWith('edit');
      const raw = titleNotice('$title', editWins ? 110 : 400);
      const target = f.map(
        kind === 'bundled edit'
          ? {
              ...raw,
              unsigned: { 'm.relations': { 'm.replace': editedNotice() } },
            }
          : raw
      );
      f.insert(target);
      f.insert(f.map(titleNotice('$older-title', 300, 'Surviving title')));
      if (editWins && kind !== 'bundled edit') {
        const edit = f.map(editedNotice());
        f.insert(edit);
        await vi.waitFor(() => expect(target.replacingEvent()).toBe(edit));
        if (kind === 'unstamped edit') edit.setThread(undefined);
      }
      const stop = f.watch();
      await ensureThreadSummaryStateLoaded(sessionId, roomId);
      expect(stored()?.summaryText).toBe(editWins ? 'Edited title' : TITLE);
      if (kind === 'bundled edit') {
        await f.deliver([f.redaction('$edit')]);
      } else {
        f.redact(editWins ? '$edit' : '$title');
        expect(stored()).toBeUndefined();
      }
      if (kind === 'stop') stop();
      if (kind === 'clear') clearThreadSummarySharedState(sessionId);
      await settle();
      expect(stored()?.summaryText).toBe(
        kind === 'stop' || kind === 'clear' ? undefined : 'Surviving title'
      );
    }
  );

  it("knows a title from the room's state, in a thread it never loaded", async () => {
    const f = fixture(() => []);
    await f.start();
    // The title notice is history; the server's summary names a later question.
    await f.deliver([listedRoot(laterQuestion(), 3)], [titleState()]);
    expect(f.title()).toBe(TITLE);

    await f.deliver([], [titleState('Release checklist and changelog')]);
    expect(f.title()).toBe('Release checklist and changelog');
  });

  it("ignores titles in an encrypted room's state", async () => {
    const f = fixture(() => []);
    await f.start();
    await f.deliver([listedRoot(laterQuestion(), 3)], [encryption(), titleState()]);
    expect(f.title()).toBe('What goes into the release?');
  });
});
