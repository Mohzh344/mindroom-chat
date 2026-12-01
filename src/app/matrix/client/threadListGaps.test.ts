import { EventEmitter } from 'events';
import { describe, expect, it, vi } from 'vitest';
import {
  ClientEvent,
  ConnectionError,
  MatrixError,
  RoomEvent,
  SyncState,
  type IEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type SyncStateData,
} from 'matrix-js-sdk';
import { appJotaiStore } from '../../lib/state/jotaiStore';
import { relistThreadsAfterGaps, threadListGapReadyAtom } from './threadListGaps';

const ROOM = '!room:example.org';

/** A listed root whose thread's newest event is at `latestTs`. */
const listedRoot = (id: string, latestTs: number): Partial<IEvent> => ({
  event_id: id,
  type: 'm.room.message',
  origin_server_ts: latestTs - 1000,
  content: { body: id },
  unsigned: {
    'm.relations': {
      'm.thread': {
        latest_event: { event_id: `${id}-reply`, origin_server_ts: latestTs },
        count: 1,
      },
    },
  },
});

const mapped = (raw: Partial<IEvent>) => {
  const relation = (raw.unsigned as { 'm.relations': { 'm.thread': unknown } })['m.relations'][
    'm.thread'
  ];
  return {
    getId: () => raw.event_id,
    getTs: () => raw.origin_server_ts,
    getServerAggregatedRelation: () => relation,
  } as unknown as MatrixEvent;
};

type Page = { chunk: Partial<IEvent>[]; end?: string };

const setup = (pages: (Page | Promise<Page>)[], knownTs: number) => {
  const unfiltered = {};
  const room = Object.assign(new EventEmitter(), {
    roomId: ROOM,
    threadsTimelineSets: [{}, {}],
    getUnfilteredTimelineSet: () => unfiltered,
    getThreads: vi.fn(() => [{ replyToEvent: { getTs: () => knownTs } }]),
    getThread: vi.fn<(id: string) => unknown>(),
    processListedThreadRoots: vi.fn<(events: MatrixEvent[], toStart: boolean) => void>(),
  });
  const requests: (string | null)[] = [];
  const mx = Object.assign(new EventEmitter(), {
    getRooms: () => [room],
    getEventMapper: () => mapped,
    paginateEventTimeline: vi.fn<() => Promise<boolean>>(),
    createThreadListMessagesRequest: vi.fn(async (_roomId: string, from: string | null) => {
      requests.push(from);
      return pages[requests.length - 1] ?? { chunk: [] };
    }),
  });
  const stop = relistThreadsAfterGaps(mx as unknown as MatrixClient);
  const gap = (timelineSet: unknown = unfiltered) =>
    room.emit(RoomEvent.TimelineReset, room, timelineSet, false);
  const listedIds = () =>
    room.processListedThreadRoots.mock.calls.flatMap(([events]) => events.map((e) => e.getId()));
  const ready = threadListGapReadyAtom(room as unknown as Room);
  const sync = (data?: SyncStateData) => mx.emit(ClientEvent.Sync, SyncState.Syncing, null, data);
  return { room, requests, gap, listedIds, ready, sync, stop, paginate: mx.paginateEventTimeline };
};

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('relistThreadsAfterGaps', () => {
  it('reads the list after a gap down to the activity the room knew before it', async () => {
    const { requests, gap, listedIds } = setup(
      [
        { chunk: [listedRoot('$a', 900), listedRoot('$b', 800)], end: 'p2' },
        { chunk: [listedRoot('$c', 700), listedRoot('$old', 500)], end: 'p3' },
        { chunk: [listedRoot('$older', 400)] },
      ],
      600
    );
    gap();
    await settle();
    expect(requests).toEqual([null, 'p2']);
    expect(listedIds()).toEqual(['$a', '$b', '$c']);
  });

  it('ignores thread timeline resets and rooms whose thread list was never read', async () => {
    const { room, requests, gap } = setup([{ chunk: [listedRoot('$a', 900)] }], 600);
    gap({});
    room.threadsTimelineSets = [];
    gap();
    await settle();
    expect(requests).toEqual([]);
  });

  it('reads again for a gap that comes while it reads', async () => {
    const { requests, gap, stop } = setup(
      [{ chunk: [listedRoot('$a', 900)] }, { chunk: [listedRoot('$b', 950)] }],
      600
    );
    gap();
    gap();
    await settle();
    await settle();
    expect(requests).toEqual([null, null]);
    stop();
  });

  it.each(['list request', 'timeline reset', 'timeline pagination'])(
    'stops in-flight repair after the %s',
    async (phase) => {
      const latest = { chunk: [listedRoot('$loaded', 900)], end: 'p2' };
      const list = deferred<Page>();
      const reset = deferred<void>();
      const page = deferred<boolean>();
      const { room, gap, stop, paginate, listedIds, requests } = setup(
        [phase === 'list request' ? list.promise : latest],
        600
      );
      const thread = {
        initialEventsFetched: true,
        pendingTimelineReset: true,
        resetLiveTimeline: () => (phase === 'timeline reset' ? reset.promise : Promise.resolve()),
        getUnfilteredTimelineSet: () => ({ getLiveTimeline: () => ({}) }),
        emit: vi.fn(),
      };
      room.getThread.mockReturnValue(thread);
      paginate.mockReturnValue(page.promise);
      gap();
      await settle();
      stop();
      list.resolve(latest);
      reset.resolve();
      page.resolve(false);
      await settle();
      expect(listedIds()).toEqual(phase === 'list request' ? [] : ['$loaded']);
      expect(paginate).toHaveBeenCalledTimes(phase === 'timeline pagination' ? 1 : 0);
      expect(thread.emit).not.toHaveBeenCalled();
      expect(requests).toEqual([null]);
    }
  );

  it('keeps cleanup off through a delayed failure and repairs from the earliest failed gap', async () => {
    vi.useFakeTimers();
    const first = deferred<Page>();
    const retry = deferred<Page>();
    const { room, requests, gap, listedIds, ready, sync, stop } = setup(
      [first.promise, retry.promise, { chunk: [listedRoot('$missed', 700)] }],
      600
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const transitions: boolean[] = [];
    const unsubscribe = appJotaiStore.sub(ready, () => transitions.push(appJotaiStore.get(ready)));
    try {
      expect(appJotaiStore.get(ready)).toBe(true);
      gap();
      room.getThreads.mockReturnValue([{ replyToEvent: { getTs: () => 850 } }]);
      gap();
      expect(appJotaiStore.get(ready)).toBe(false);
      expect(requests).toEqual([null]);

      first.reject(new ConnectionError('first gap failed'));
      await vi.advanceTimersByTimeAsync(1000);
      expect(requests).toEqual([null]);
      sync();
      expect(requests).toEqual([null, null]);
      retry.reject(new ConnectionError('first retry failed'));
      await vi.advanceTimersByTimeAsync(0);
      expect(requests).toEqual([null, null]);
      expect(appJotaiStore.get(ready)).toBe(false);

      gap();
      expect(requests).toEqual([null, null]);
      sync();
      await vi.advanceTimersByTimeAsync(0);
      expect(listedIds()).toEqual(['$missed']);
      expect(transitions).toEqual([false, true]);
    } finally {
      unsubscribe();
      stop();
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('recovers after an outage on the next live sync, without another gap', async () => {
    vi.useFakeTimers();
    const failed = deferred<Page>();
    const { requests, gap, listedIds, ready, sync, stop } = setup(
      [failed.promise, { chunk: [listedRoot('$missed', 900)] }],
      600
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      gap();
      failed.reject(new ConnectionError('offline'));
      await vi.advanceTimersByTimeAsync(1000);
      expect(requests).toEqual([null]);
      expect(appJotaiStore.get(ready)).toBe(false);

      sync({ fromCache: true });
      sync({ catchingUp: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(requests).toEqual([null]);
      sync();
      await vi.advanceTimersByTimeAsync(0);
      expect(listedIds()).toEqual(['$missed']);
      expect(appJotaiStore.get(ready)).toBe(true);
    } finally {
      stop();
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('does not retry a permanent 403 on a timer or on live sync', async () => {
    vi.useFakeTimers();
    const denied = deferred<Page>();
    const { requests, gap, ready, sync, stop } = setup([denied.promise], 600);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      gap();
      denied.reject(new MatrixError({ errcode: 'M_FORBIDDEN' }, 403));
      await vi.advanceTimersByTimeAsync(20_000);
      sync();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(requests).toEqual([null]);
      expect(appJotaiStore.get(ready)).toBe(false);
    } finally {
      stop();
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('waits through live sync and retries a thread-list 429 without another gap', async () => {
    vi.useFakeTimers();
    const limited = deferred<Page>();
    const { requests, gap, ready, sync, stop } = setup([limited.promise, { chunk: [] }], 600);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      gap();
      limited.reject(new MatrixError({ errcode: 'M_LIMIT_EXCEEDED', retry_after_ms: 1000 }, 429));
      await vi.advanceTimersByTimeAsync(0);
      sync({ fromCache: false, catchingUp: false });
      await vi.advanceTimersByTimeAsync(999);
      expect(requests).toEqual([null]);
      expect(appJotaiStore.get(ready)).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(requests).toEqual([null, null]);
      expect(appJotaiStore.get(ready)).toBe(true);
    } finally {
      stop();
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each([new ConnectionError('latest replies failed'), new MatrixError({}, 500)])(
    'retries a loaded thread after %s even though its gap marker was consumed',
    async (failure) => {
      vi.useFakeTimers();
      const latest = { chunk: [listedRoot('$loaded', 900)] };
      const { room, gap, ready, sync, stop, paginate } = setup([latest, latest], 600);
      const thread = {
        initialEventsFetched: true,
        pendingTimelineReset: true,
        resetLiveTimeline: vi.fn(async () => {
          thread.pendingTimelineReset = false;
        }),
        getUnfilteredTimelineSet: () => ({ getLiveTimeline: () => ({}) }),
        emit: vi.fn(),
      };
      room.getThread.mockReturnValue(thread);
      const page = deferred<boolean>();
      paginate.mockRejectedValueOnce(failure).mockReturnValueOnce(page.promise);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        gap();
        await vi.advanceTimersByTimeAsync(1000);
        expect(paginate).toHaveBeenCalledOnce();
        sync();
        await vi.advanceTimersByTimeAsync(0);
        expect(thread.resetLiveTimeline).toHaveBeenCalledOnce();
        expect(paginate).toHaveBeenCalledTimes(2);
        expect(appJotaiStore.get(ready)).toBe(false);

        page.resolve(false);
        await vi.advanceTimersByTimeAsync(0);
        expect(appJotaiStore.get(ready)).toBe(true);
      } finally {
        stop();
        warn.mockRestore();
        vi.useRealTimers();
      }
    }
  );
});
