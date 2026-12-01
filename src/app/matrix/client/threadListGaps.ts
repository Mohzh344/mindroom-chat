import { atom, useAtomValue, type PrimitiveAtom } from 'jotai';
import {
  ClientEvent,
  Direction,
  RoomEvent,
  SyncState,
  THREAD_RELATION_TYPE,
  ThreadEvent,
  ThreadFilterType,
  type EventTimelineSet,
  type IThreadBundledRelationship,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type SyncStateData,
  type Thread,
} from 'matrix-js-sdk';
import { appJotaiStore } from '../../lib/state/jotaiStore';
import { watchRoomThreads } from '../watchRoomThreads';
import { threadListRetryDelay } from './threadListRetryDelay';

// A /sync answer carries at most the filter's events per room. Past that it is `limited`: the SDK
// starts the room's timeline again after the gap, and the events in the gap never arrive. The SDK
// reads the server's thread list once per room, so a thread that started in a gap had no card, and
// a thread whose newest reply, edit or title came in a gap kept its old card: an unopened thread
// its old summary, a loaded one (a card shown on screen loads its thread) its old page, still
// streaming. A page that falls behind, as a loaded phone does while many agents stream, gets gap
// after gap. After each gap in a room whose thread list was read, this reads the list again,
// newest activity first, down to the activity the room knew before the gap. The SDK adds the
// threads it lacked and refreshes the summaries of unopened ones; a loaded thread with news loads
// its latest page again.

/** Roots per thread list page. */
const PAGE_SIZE = 30;
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1; // Browsers store timeout delays as signed 32-bit integers.

const isRateLimited = (error: unknown): boolean =>
  (error as { httpStatus?: unknown } | null)?.httpStatus === 429;

const threadActivityTs = (thread: Thread): number =>
  (thread.replyToEvent ?? thread.rootEvent)?.getTs() ?? 0;

const listedActivityTs = (root: MatrixEvent): number =>
  root.getServerAggregatedRelation<IThreadBundledRelationship>(THREAD_RELATION_TYPE.name)
    ?.latest_event?.origin_server_ts ?? root.getTs();

/** The SDK patch keeps a loaded thread's gap here until an event or an open view moves past it. */
type ThreadGap = { pendingTimelineReset?: unknown };

const readiness = new WeakMap<Room, PrimitiveAtom<boolean>>();

/** Cleanup needs the post-gap activity; ordinary cards can keep showing what they know. */
export const threadListGapReadyAtom = (room: Room) => {
  const ready = readiness.get(room) ?? atom(true);
  readiness.set(room, ready);
  return ready;
};

export const useThreadListGapReady = (room: Room): boolean =>
  useAtomValue(threadListGapReadyAtom(room), { store: appJotaiStore });

/**
 * A loaded thread whose newest events came in a gap loads its latest page again, as the SDK loads
 * a thread's first page: in a new segment after the gap, the replies before the gap would stay in
 * the old one, which cards do not read. An open thread's view moves past a gap at once and
 * recovers it itself, so a thread no longer holding its gap is left alone.
 */
const catchUpLoadedThread = async (
  mx: MatrixClient,
  thread: Thread,
  unfinishedPages: WeakSet<Thread>,
  isStopped: () => boolean
): Promise<void> => {
  const reset = (thread as unknown as ThreadGap).pendingTimelineReset;
  if (!reset && !unfinishedPages.has(thread)) return;
  // The reset consumes the SDK's gap marker even if pagination fails afterward.
  unfinishedPages.add(thread);
  if (reset) await thread.resetLiveTimeline();
  if (isStopped()) return;
  await mx.paginateEventTimeline(thread.getUnfilteredTimelineSet().getLiveTimeline(), {
    backwards: true,
  });
  if (isStopped()) return;
  unfinishedPages.delete(thread);
  thread.emit(ThreadEvent.Update, thread);
};

/**
 * Reads the room's thread list from its newest activity until a root is no newer than `knownTs`
 * (the list is in order of latest activity) or the list ends, and hands each page to the SDK.
 */
const relistSince = async (
  mx: MatrixClient,
  room: Room,
  knownTs: number,
  unfinishedPages: WeakSet<Thread>,
  isStopped: () => boolean
): Promise<void> => {
  const mapper = mx.getEventMapper();
  let from: string | null = null;
  while (!isStopped()) {
    // eslint-disable-next-line no-await-in-loop
    const page = await mx.createThreadListMessagesRequest(
      room.roomId,
      from,
      PAGE_SIZE,
      Direction.Backward,
      ThreadFilterType.All
    );
    if (isStopped()) return;
    const roots = page.chunk.map((event) => mapper({ ...event, room_id: room.roomId }));
    const news = roots.filter((root) => listedActivityTs(root) > knownTs);
    const loaded = news
      .map((root) => room.getThread(root.getId() ?? ''))
      .filter((thread): thread is Thread => !!thread?.initialEventsFetched);
    room.processListedThreadRoots(news, false);
    // Let every page finish before a chained relist can start.
    // eslint-disable-next-line no-await-in-loop
    const results = await Promise.allSettled(
      loaded.map((thread) => catchUpLoadedThread(mx, thread, unfinishedPages, isStopped))
    );
    const failures = results.filter((result) => result.status === 'rejected');
    // A loaded thread's 429 must hold off the relist even if another thread also failed.
    const failure = failures.find(({ reason }) => isRateLimited(reason)) ?? failures[0];
    if (failure) throw failure.reason;
    if (news.length < roots.length || !page.end || page.end === from) return;
    from = page.end;
  }
};

/**
 * Reads a room's thread list again after each limited sync, for the client's whole life, in the
 * rooms whose list the app read (a room's thread list view creates its thread list timelines);
 * call it before the client starts. Returns a function that stops it.
 */
export const relistThreadsAfterGaps = (mx: MatrixClient): (() => void) =>
  watchRoomThreads(mx, {
    onThread: () => undefined,
    onRoom: (room) => {
      const unfinishedPages = new WeakSet<Thread>();
      // Preserve any queued or failed portion of the gap until a read covers it.
      let pendingTs: number | undefined;
      let reading = false;
      let stopped = false;
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      const read = async () => {
        if (stopped || reading || retryTimer !== undefined || pendingTs === undefined) return;
        mx.removeListener(ClientEvent.Sync, onSync);
        reading = true;
        const ready = threadListGapReadyAtom(room);
        appJotaiStore.set(ready, false);
        while (!stopped && pendingTs !== undefined) {
          const since = pendingTs;
          pendingTs = undefined;
          try {
            // eslint-disable-next-line no-await-in-loop
            await relistSince(mx, room, since, unfinishedPages, () => stopped);
          } catch (error) {
            if (stopped) break;
            // eslint-disable-next-line no-console
            console.warn('[threadList] reading the thread list after a sync gap failed:', error);
            pendingTs = Math.min(pendingTs ?? since, since);
            const delay = threadListRetryDelay(error, 0);
            if (delay === undefined) break;
            if (isRateLimited(error)) {
              retryTimer = setTimeout(
                () => {
                  retryTimer = undefined;
                  void read();
                },
                Math.min(Math.max(0, delay), MAX_TIMER_DELAY_MS)
              );
            } else if (delay >= 0) {
              mx.on(ClientEvent.Sync, onSync);
            }
            break;
          }
        }
        reading = false;
        if (!stopped && pendingTs === undefined) appJotaiStore.set(ready, true);
      };
      const onSync = (state: SyncState, _previous: SyncState | null, data?: SyncStateData) => {
        if (state === SyncState.Syncing && data?.fromCache !== true && data?.catchingUp !== true) {
          void read();
        }
      };
      const onReset = (_room: Room | undefined, timelineSet: EventTimelineSet | undefined) => {
        // Only the room's own timeline resets at a gap; a thread's timeline resets for other reasons.
        if (timelineSet !== room.getUnfilteredTimelineSet()) return;
        if (room.threadsTimelineSets.length === 0) return;
        // The reset comes before the events after the gap, so the threads still show what the
        // room knew before it.
        const knownTs = Math.max(0, ...room.getThreads().map(threadActivityTs));
        pendingTs = Math.min(pendingTs ?? knownTs, knownTs);
        if (!mx.listeners(ClientEvent.Sync).includes(onSync)) void read();
      };
      room.on(RoomEvent.TimelineReset, onReset);
      return () => {
        stopped = true;
        clearTimeout(retryTimer);
        mx.removeListener(ClientEvent.Sync, onSync);
        room.removeListener(RoomEvent.TimelineReset, onReset);
      };
    },
  });
