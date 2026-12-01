/* eslint-disable no-console */

import { Direction } from 'matrix-js-sdk/lib/models/event-timeline';
import { ReceiptType } from 'matrix-js-sdk/lib/@types/read_receipts';
import type { MatrixEvent } from 'matrix-js-sdk';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import { Thread, ThreadEvent } from 'matrix-js-sdk/lib/models/thread';
import { hasLoadedFirstThreadPage } from '../sdk/threadBootstrapSdk';
import { unthreadedReceiptReadTs, type RoomReceiptLookup } from '../../matrix/receiptReadTs';
import { isThreadSummaryEvent } from '../../matrix/protocol/threadSummary';
import { isVisibleThreadReplyEvent } from './threadUtils';
import { getBundledThreadPreviews } from './threadBundledPreviews';
import { getThreadEventReadUpTo } from './threadEventReadUpTo';
import { getFinishingEdit, threadReceiptNamesEvent } from './streamFinish';
import { createThreadListRetry, type ThreadListRetry } from './threadListRetry';
import { afterNextPaint } from '../../lib/nextPaint';
import { waitForScheduledWork } from '../../lib/waitForScheduledWork';
import { waitForInteractionIdle } from '../../navigation/interactionIdle';

/**
 * The newest reply of the thread that `matches`. A thread that has not loaded its latest page
 * knows its newest reply from the root's summary.
 */
const getLatestReply = (
  thread: Thread,
  matches: (event: MatrixEvent) => boolean
): MatrixEvent | undefined => {
  const loaded = (thread.events ?? []).findLast(matches);
  const summary = thread.replyToEvent;
  if (!summary || !matches(summary)) return loaded;
  return loaded && loaded.getTs() >= summary.getTs() ? loaded : summary;
};

export const getLatestVisibleReply = (thread: Thread): MatrixEvent | undefined =>
  getLatestReply(thread, isVisibleThreadReplyEvent);

/**
 * A reply that can leave its thread unread: not an agent's title notice, which never counts
 * (design decision #17), as the server never counts one in a room it can read (Tuwunel #149).
 */
const isUnreadWorthyReply = (event: MatrixEvent): boolean =>
  isVisibleThreadReplyEvent(event) && !isThreadSummaryEvent(event);

const findThreadReceiptEvent = (thread: Thread, eventId: string): MatrixEvent | undefined => {
  const timelineEvent = thread.events?.find((event) => event.getId() === eventId);
  if (timelineEvent) return timelineEvent;
  if (thread.replyToEvent?.getId?.() === eventId) return thread.replyToEvent;
  if (thread.rootEvent?.getId?.() === eventId) return thread.rootEvent;
  if (!thread.room || !thread.rootEvent) return undefined;
  const bundled = getBundledThreadPreviews(thread.room, thread.rootEvent).reply;
  return bundled?.getId() === eventId ? bundled : undefined;
};

export const getThreadReadState = (
  thread: Thread | null | undefined,
  userId: string | undefined,
  lookup?: RoomReceiptLookup
): { readEventIds: Set<string>; readUpToTs: number | undefined } | undefined => {
  if (!thread || !userId || typeof thread.getEventReadUpTo !== 'function') return undefined;

  // The SDK validates receipt targets against its timeline, which omits replies
  // known only through the bundled summary. Resolve those receipt IDs here too.
  const readUpToId = getThreadEventReadUpTo(thread, userId, lookup);
  const readEventIds = new Set([readUpToId]);
  for (const receiptType of [ReceiptType.Read, ReceiptType.ReadPrivate]) {
    // A retained local echo can mask a newer server receipt outside the timeline.
    for (const ignoreSynthesized of [false, true]) {
      const receipt = thread.getReadReceiptForUserId(userId, ignoreSynthesized, receiptType);
      if (receipt && receipt.data.thread_id === thread.id) readEventIds.add(receipt.eventId);
    }
  }
  let readUpToTs = unthreadedReceiptReadTs(thread.room, userId, thread, lookup);
  const validReadEventIds = new Set<string>();
  for (const eventId of readEventIds) {
    if (!eventId) continue;
    const event = findThreadReceiptEvent(thread, eventId);
    // Preserve the SDK's consistency check for raw receipt targets.
    if (!event || (eventId !== readUpToId && event.threadRootId !== thread.id)) continue;
    validReadEventIds.add(eventId);
    const eventTs = event.getTs();
    if (readUpToTs === undefined || eventTs > readUpToTs) {
      readUpToTs = eventTs;
    }
  }
  return { readEventIds: validReadEventIds, readUpToTs };
};

export const getThreadLastActivityTs = (thread: Thread): number =>
  getLatestVisibleReply(thread)?.getTs() ?? thread.rootEvent?.getTs() ?? 0;

/**
 * Whether `reply`, from another user, is unread by `readState`: newer than the user's thread or
 * unthreaded receipt; a main-timeline receipt reads no replies. A streamed reply is as new as the
 * edit that finished it, which a receipt naming it reads.
 */
export const isReplyUnread = (
  thread: Thread,
  userId: string,
  reply: MatrixEvent,
  readState?: { readEventIds: Set<string>; readUpToTs: number | undefined },
  lookup?: RoomReceiptLookup
): boolean => {
  if (reply.getSender() === userId) return false;
  const finish = getFinishingEdit(reply, thread);
  const finishId = finish?.getId();
  if (finishId && threadReceiptNamesEvent(thread, userId, finishId)) return false;
  const resolvedReadState = readState ?? getThreadReadState(thread, userId, lookup);
  const readUpToTs = resolvedReadState?.readUpToTs;
  // The finishing edit comes after its reply, though both may carry the same timestamp.
  const readUpToReply =
    !!finish &&
    readUpToTs === reply.getTs() &&
    !!resolvedReadState?.readEventIds.has(reply.getId() ?? '');
  return readUpToTs === undefined || (finish ?? reply).getTs() > readUpToTs || readUpToReply;
};

/**
 * A thread is unread when its latest reply, not counting title notices (`isUnreadWorthyReply`), is
 * unread (`isReplyUnread`).
 */
export const getThreadUnread = (
  thread: Thread,
  userId: string,
  lookup?: RoomReceiptLookup
): boolean => {
  const latestReply = getLatestReply(thread, isUnreadWorthyReply);
  return !!latestReply && isReplyUnread(thread, userId, latestReply, undefined, lookup);
};

export const sortThreadsByActivity = (
  threads: Thread[],
  threadUnreads?: ReadonlyMap<string, boolean>
): Thread[] => {
  const activity = new Map(threads.map((thread) => [thread, getThreadLastActivityTs(thread)]));
  return [...threads].sort((threadA, threadB) => {
    // Unread threads sort first when unread data is provided
    if (threadUnreads) {
      const aUnread = threadUnreads.get(threadA.id) ?? false;
      const bUnread = threadUnreads.get(threadB.id) ?? false;
      if (aUnread !== bUnread) return aUnread ? -1 : 1;
    }
    return activity.get(threadB)! - activity.get(threadA)!;
  });
};

const getAllThreadsLiveTimeline = (room: Room) => room.threadsTimelineSets[0]?.getLiveTimeline();

type RoomThreadListLoad = {
  consumers: Map<symbol, (() => void) | undefined>;
  promise: Promise<void>;
  wake: () => void;
  pageWait?: AbortController;
  paging: boolean;
  updates: Set<() => void>;
  updateTimer?: ReturnType<typeof setTimeout>;
};

const roomThreadListLoads = new WeakMap<Room, RoomThreadListLoad>();
const listedRooms = new WeakSet<Room>();

/** Before the first page, the room knows only what sync and the cache showed. */
export const roomThreadListHasFirstPage = (room: Room): boolean => listedRooms.has(room);

// A short window across several fast pages, without withholding older roots on a slow load.
const LIST_UPDATE_INTERVAL_MS = 100;

const flushListUpdates = (load: RoomThreadListLoad) => {
  clearTimeout(load.updateTimer);
  load.updateTimer = undefined;
  const updates = [...load.updates];
  load.updates.clear();
  updates.forEach((notify) => notify());
};

/** /threads creates historical roots and updates unopened ones; replies and deletes are live. */
export const listenRoomThreadListChanges = (
  room: Room,
  onChange: (threadId: string | undefined, fromList: boolean) => void
): (() => void) => {
  const onNew = (thread: Thread | undefined, historical: boolean) =>
    onChange(thread?.id, historical);
  const onUpdate = (thread: Thread | undefined) =>
    onChange(thread?.id, !!thread && !hasLoadedFirstThreadPage(thread));
  const onLive = (thread: Thread | undefined) => onChange(thread?.id, false);
  room.on(ThreadEvent.New, onNew);
  room.on(ThreadEvent.Update, onUpdate);
  room.on(ThreadEvent.NewReply, onLive);
  room.on(ThreadEvent.Delete, onLive);
  return () => {
    room.removeListener(ThreadEvent.New, onNew);
    room.removeListener(ThreadEvent.Update, onUpdate);
    room.removeListener(ThreadEvent.NewReply, onLive);
    room.removeListener(ThreadEvent.Delete, onLive);
  };
};

/** Coalesce later SDK pages, including their updates emitted before progress is reported. */
export const deferRoomThreadListUpdate = (room: Room, notify: () => void): boolean => {
  const load = roomThreadListLoads.get(room);
  if (!load?.paging) return false;
  load.updates.add(notify);
  load.updateTimer ??= setTimeout(() => flushListUpdates(load), LIST_UPDATE_INTERVAL_MS);
  return true;
};

/** Drop a pending notification on cleanup or when a live update already publishes the list. */
export const cancelRoomThreadListUpdate = (room: Room, notify: () => void): boolean => {
  const load = roomThreadListLoads.get(room);
  if (!load?.updates.delete(notify)) return false;
  if (load.updates.size === 0) {
    clearTimeout(load.updateTimer);
    load.updateTimer = undefined;
  }
  return true;
};

const waitBeforePage = async (load: RoomThreadListLoad) => {
  let wait: AbortController;
  do {
    wait = new AbortController();
    load.pageWait = wait;
    // afterNextPaint intentionally yields while the tab is hidden.
    // eslint-disable-next-line no-await-in-loop
    await waitForScheduledWork(wait.signal, afterNextPaint);
    // eslint-disable-next-line no-await-in-loop
    await waitForInteractionIdle(wait.signal);
  } while (wait.signal.aborted && load.consumers.size > 0);
  load.pageWait = undefined;
};

const reportProgress = (load: RoomThreadListLoad) => {
  load.consumers.forEach((listener) => {
    if (!listener) return;
    try {
      listener();
    } catch (err) {
      console.warn('[threadList] progress listener failed:', err);
    }
  });
};

const ensureThreadTimelineSets = async (room: Room): Promise<void> => {
  if (!Thread.hasServerSideListSupport || room.threadsTimelineSets.length > 0) {
    return;
  }

  if (!room.client?.supportsThreads?.()) {
    console.warn('[threadList] SDK thread support not enabled, skipping server-side thread list');
    return;
  }

  try {
    await room.createThreadsTimelineSets();
  } catch (err) {
    console.warn('[threadList] createThreadsTimelineSets failed:', err);
  }

  if (room.threadsTimelineSets.length === 0) {
    console.warn('[threadList] Timeline sets empty after creation attempt');
  }
};

export const roomThreadListIsComplete = (room: Room): boolean => {
  if (!Thread.hasServerSideListSupport) return room.client?.threadSupportDiscovered !== false;
  if (!listedRooms.has(room)) return false;

  const allThreadsLiveTimeline = getAllThreadsLiveTimeline(room);
  if (!allThreadsLiveTimeline) return true;

  return allThreadsLiveTimeline.getPaginationToken(Direction.Backward) === null;
};

/** The room's whole thread list arrived this session, so its threads hold the server's summaries. */
export const roomThreadListIsListed = (room: Room): boolean =>
  listedRooms.has(room) && roomThreadListIsComplete(room);

const loadRoomThreadsOnce = async (
  room: Room,
  load: RoomThreadListLoad,
  retry: ThreadListRetry
): Promise<void> => {
  const shouldContinue = () => load.consumers.size > 0;
  try {
    await room.client?.threadSupportPending;
    if (!shouldContinue()) return;
    const provisional = !Thread.hasServerSideListSupport && room.client?.threadSupportDiscovered === false;
    await ensureThreadTimelineSets(room);
    if (!shouldContinue()) return;
    for (;;) {
      try {
        await room.fetchRoomThreads();
        break;
      } catch (err) {
        const retrying = retry.after(err, null);
        if (!retrying) {
          console.warn('[threadList] fetchRoomThreads failed:', err);
          return;
        }
        if (!(await retrying)) return;
      }
    }
    if (!provisional) listedRooms.add(room);
    reportProgress(load);

    if (provisional || !Thread.hasServerSideListSupport) return;

    const allThreadsLiveTimeline = getAllThreadsLiveTimeline(room);
    if (!allThreadsLiveTimeline) return;

    for (;;) {
      if (!shouldContinue()) return;
      const currentToken = allThreadsLiveTimeline.getPaginationToken(Direction.Backward);
      if (currentToken === null) return;

      // Page one stays immediate. Let each older page take its turn after paint and gestures.
      if (typeof window !== 'undefined') await waitBeforePage(load);
      if (!shouldContinue()) return;

      let hasMore: boolean;
      try {
        load.paging = true;
        try {
          hasMore = await room.client.paginateEventTimeline(allThreadsLiveTimeline, {
            backwards: true,
          });
          reportProgress(load);
        } finally {
          load.paging = false;
        }
      } catch (err) {
        const retrying = retry.after(err, currentToken);
        if (!retrying) throw err;
        if (!(await retrying)) return;
        continue;
      }

      const nextToken = allThreadsLiveTimeline.getPaginationToken(Direction.Backward);
      if (!hasMore || nextToken === currentToken) return;
    }
  } finally {
    if (roomThreadListLoads.get(room) === load) roomThreadListLoads.delete(room);
    flushListUpdates(load);
  }
};

export const loadRoomThreads = (
  room: Room,
  onProgress?: () => void,
  signal?: AbortSignal
): Promise<void> => {
  if (signal?.aborted) return Promise.resolve();

  let load = roomThreadListLoads.get(room);
  if (!load) {
    const consumers = new Map<symbol, (() => void) | undefined>();
    const retry = createThreadListRetry(room, () => consumers.size > 0);
    const activeLoad: RoomThreadListLoad = {
      consumers,
      promise: Promise.resolve().then(() => loadRoomThreadsOnce(room, activeLoad, retry)),
      wake: retry.wake,
      paging: false,
      updates: new Set(),
    };
    load = activeLoad;
    roomThreadListLoads.set(room, activeLoad);
  }

  const consumerId = Symbol('room-thread-list-consumer');
  load.consumers.set(consumerId, onProgress);
  load.wake();
  const removeConsumer = () => {
    load.consumers.delete(consumerId);
    if (load.consumers.size === 0) {
      load.pageWait?.abort();
      load.wake();
    }
  };
  signal?.addEventListener('abort', removeConsumer, { once: true });

  return load.promise.finally(() => {
    signal?.removeEventListener('abort', removeConsumer);
    removeConsumer();
  });
};
