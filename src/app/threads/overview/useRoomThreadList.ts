import {
  MatrixEvent,
  Room,
  RoomEvent,
  type IEvent,
  type RoomEventHandlerMap,
  type Thread,
} from 'matrix-js-sdk';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  cancelRoomThreadListUpdate,
  deferRoomThreadListUpdate,
  listenRoomThreadListChanges,
  loadRoomThreads,
  roomThreadListIsComplete,
  roomThreadListIsListed,
  sortThreadsByActivity,
} from '../../event-store/threads/roomThreadList';
import {
  buildThreadUnreadMap,
  type ThreadRecordChanges,
} from '../../event-store/threads/threadRecord';
import { usePanePaused } from '../../lib/hooks/usePaneCollapsed';
import { afterNextPaint } from '../../lib/nextPaint';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { measureDeepTracePhase } from '../../diagnostics/deepTrace';
import { useSyncEngine } from '../../event-store/engine/engineContext';
import {
  createPreferLiveEventMapper,
  loadCachedThreadRootsForRoom,
  serializeThreadCacheEvents,
} from '../../event-store/cache/eventRepository';
import { restoreCachedRoomThreads } from '../../event-store/sdk/roomTimelineSdk';
import {
  keepHeldThreadSummaries,
  readOnlyEventMapper,
} from '../../event-store/sdk/readOnlyEventMapper';
import { getSummaryLatestEvent } from '../../event-store/cache/cachedThreadSummary';
import { isVisibleThreadReplyEvent } from '../../event-store/threads/threadUtils';
import type { RoomOverviewReuse } from './roomOverviewReuse';

/**
 * Per page, not per mount: returning to a room's overview must not read every
 * cached root again or rewrite every unchanged one. In a room with hundreds of
 * threads each mount cost hundreds of IndexedDB transactions and megabytes of
 * reads, all through WebKit's networking process.
 */
const restoredRooms = new WeakSet<Room>();
const restoringRooms = new WeakMap<Room, Promise<void>>();
const ROOT_WORK_BUDGET_MS = 8;

const forEachRootSlice = async <T>(
  items: readonly T[],
  stopped: () => boolean,
  visit: (item: T) => void,
  traceSave = false
): Promise<void> => {
  let i = 0;
  while (i < items.length && !stopped()) {
    const slice = () => {
      const deadline = performance.now() + ROOT_WORK_BUDGET_MS;
      do {
        if (stopped()) return;
        visit(items[i++]!);
      } while (i < items.length && performance.now() < deadline);
    };
    if (traceSave) measureDeepTracePhase('roomOverview.saveRoots', slice);
    else slice();
    if (i < items.length && !stopped()) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
    }
  }
};
let lastWarmThreadList: {
  room: Room;
  userId: string;
  rawThreads: Thread[];
  threadUnreads: ReadonlyMap<string, boolean>;
  threads: Thread[];
} | null = null;
const EMPTY_UNREADS: ReadonlyMap<string, boolean> = new Map();
const savedRootRevisions = new WeakMap<
  Room,
  { isCurrent: () => boolean; revisions: Map<string, number> }
>();

/** Root revisions saved under the room's cache write lease; a cleared room cache starts over. */
const getSavedRootRevisions = (room: Room, isCurrent: () => boolean): Map<string, number> => {
  const saved = savedRootRevisions.get(room);
  if (saved?.isCurrent()) return saved.revisions;
  const revisions = new Map<string, number>();
  savedRootRevisions.set(room, { isCurrent, revisions });
  return revisions;
};

/** 53-bit string hash (cyrb53): the page keeps a number per root, not its JSON. */
const hashRevision = (value: string): number => {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < value.length; i += 1) {
    const char = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ char, 2654435761);
    h2 = Math.imul(h2 ^ char, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
};

const getRootRevision = (room: Room, rootEvent: MatrixEvent): number => {
  const edit = rootEvent.replacingEvent();
  return hashRevision(
    JSON.stringify([
      // Encrypted events serialize as their ciphertext; decrypting one is a new revision.
      rootEvent.getType(),
      rootEvent.isDecryptionFailure(),
      edit?.getType(),
      edit?.isDecryptionFailure(),
      serializeThreadCacheEvents(room, [], rootEvent, { clone: false }),
    ])
  );
};

/**
 * The room's threads, unread first and then by activity, and their unread marks.
 * `overviewChanges` and `overviewRefreshCounter` are the room's (`useThreadOverviewRefreshCounter`):
 * each count checks the marks of the threads it may have changed (`buildThreadUnreadMap`).
 * `allowWarmCache` controls snapshot reuse, not whether automatic work resumes.
 */
export const useRoomThreadList = (
  room: Room,
  enabled: boolean,
  overviewChanges: ThreadRecordChanges,
  overviewRefreshCounter: number,
  uncommittedBackPeek = false,
  allowWarmCache = true,
  reuseCacheRef?: RoomOverviewReuse['reuseCacheRef']
) => {
  const mx = useMatrixClient();
  const engine = useSyncEngine();
  const paused = usePanePaused() || uncommittedBackPeek;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const dirtyVersionRef = useRef(false);
  const renderedThreadsRef = useRef<Thread[]>([]);
  // A list can look complete before server support is known. Use the first SDK load as proof.
  const alreadyListed = enabled && roomThreadListIsListed(room);
  // A cold peek is pending even though it defers automatic work.
  const [loading, setLoading] = useState(enabled && !alreadyListed);
  const [loadedSuccessfully, setLoadedSuccessfully] = useState(alreadyListed);
  const [peekRetried, setPeekRetried] = useState(false);
  const [error, setError] = useState<Error>();
  const [version, setVersion] = useState(0);
  const lifecycleAbortControllerRef = useRef<AbortController>(undefined);

  useEffect(() => {
    // The SDK keeps the threads restored by the first mount; later ones come from the server list.
    if (!enabled || paused || restoredRooms.has(room)) return undefined;
    let cancelled = false;
    const applyCachedRoots = async () => {
      const roots = await loadCachedThreadRootsForRoom(engine.sessionId, room.roomId);
      if (cancelled) return;
      const mapper = keepHeldThreadSummaries(
        room,
        createPreferLiveEventMapper(room, mx.getEventMapper())
      );
      const saved = getSavedRootRevisions(room, engine.persist.forRoom(room).isCurrent);
      await forEachRootSlice(
        roots,
        () => cancelled,
        ({ rootEvent: cached, latestReply }) => {
          const rootEvent = mapper(cached);
          restoreCachedRoomThreads(room, [
            { rootEvent, latestReply: latestReply && mapper(latestReply) },
          ]);
          // Record the revision in the same task as adoption. A server page or thread open may
          // edit this very SDK object while the next slice is waiting, and that edit is not saved.
          const id = rootEvent.getId();
          if (id && rootEvent.event === cached && room.getThread(id)?.rootEvent === rootEvent) {
            saved.set(id, getRootRevision(room, rootEvent));
          }
        }
      );
      if (!cancelled) restoredRooms.add(room);
    };
    const restore = async () => {
      let previous = restoringRooms.get(room);
      while (previous && !cancelled) {
        // eslint-disable-next-line no-await-in-loop
        await previous;
        previous = restoringRooms.get(room);
      }
      if (cancelled) return;
      if (!restoredRooms.has(room)) {
        const running = applyCachedRoots()
          .catch(() => {
            // A cache miss/failure must not interrupt the independent server load.
          })
          .finally(() => restoringRooms.delete(room));
        restoringRooms.set(room, running);
        await running;
      }
      if (!cancelled && restoredRooms.has(room)) setVersion((current) => current + 1);
    };
    const cancelRestore = roomThreadListIsListed(room)
      ? afterNextPaint(() => {
          void restore();
        })
      : undefined;
    if (!cancelRestore) void restore();
    return () => {
      cancelled = true;
      cancelRestore?.();
    };
  }, [enabled, engine.persist, engine.sessionId, mx, paused, room]);

  const publishVersion = useCallback(() => {
    cancelRoomThreadListUpdate(room, publishVersion);
    setVersion((current) => current + 1);
  }, [room]);

  const loadThreads = useCallback(
    (signal: AbortSignal, checkRootsOnly = false) => {
      const persist = engine.persist.forRoom(room);
      const saved = getSavedRootRevisions(room, persist.isCurrent);
      const mapper = readOnlyEventMapper(
        room,
        createPreferLiveEventMapper(room, mx.getEventMapper())
      );
      const saveRoot = (threadId: string, rootEvent: MatrixEvent) => {
        // Later pages can update the same SDK object, including its edits.
        const revision = getRootRevision(room, rootEvent);
        if (saved.get(threadId) === revision) return;
        saved.set(threadId, revision);
        // Keep the listed reply as an edit target when sync did not include its original event.
        // One bundled reply does not prove the thread's history or tail was downloaded.
        const latest = getSummaryLatestEvent(rootEvent.event);
        const reply =
          latest && (!latest.room_id || latest.room_id === room.roomId)
            ? mapper({ ...latest, room_id: room.roomId } as IEvent)
            : undefined;
        const replies =
          reply && isVisibleThreadReplyEvent(reply) && reply.threadRootId === threadId
            ? [reply]
            : [];
        persist.persistThreadEventCache(threadId, replies, rootEvent);
      };
      // A page checks the roots this load has not checked yet, not every listed root again; once a
      // list of several pages ends, every root is checked once more for changes made
      // meanwhile, such as a root a later page listed again.
      const checked = new Set<string>();
      let pages = 0;
      const saveRoots = () =>
        forEachRootSlice(
          room.getThreads(),
          () => signal.aborted,
          ({ id, rootEvent }) => {
            if (!rootEvent || checked.has(id)) return;
            checked.add(id);
            // Save a root that is being decrypted with its clear content and attachments.
            const decryption = rootEvent.isBeingDecrypted() && rootEvent.getDecryptionPromise();
            // Once handed to decryption, finish this root even if the overview goes away.
            // The cache write lease still protects it from a cleared room or signed-out session.
            const save = () => saveRoot(id, rootEvent);
            if (!decryption) {
              save();
              return;
            }
            decryption.then(save, save).catch((err: unknown) => {
              // eslint-disable-next-line no-console
              console.warn('[threadList] saving a decrypted root failed:', err);
            });
          },
          true
        );
      let running = false;
      let finished = checkRootsOnly;
      const scheduleSave = () => {
        if (signal.aborted || running) return;
        running = true;
        setTimeout(() => {
          if (signal.aborted) return;
          const pagesAtStart = pages;
          const finishedAtStart = finished;
          // The final scan doubles as the last page's check if its timer is still queued.
          if (finishedAtStart && pages > 1) checked.clear();
          void Promise.resolve()
            .then(saveRoots)
            .catch((err: unknown) => {
              // A root that cannot be saved must not turn the loaded list into an error.
              // eslint-disable-next-line no-console
              console.warn('[threadList] checking listed roots failed:', err);
            })
            .finally(() => {
              running = false;
              // A page can land, or the load finish, while a slice is waiting for its task.
              if (pages > pagesAtStart || (!finishedAtStart && finished && pages > 1))
                scheduleSave();
            });
        }, 0);
      };
      if (checkRootsOnly) {
        scheduleSave();
        return Promise.resolve();
      }
      return loadRoomThreads(
        room,
        () => {
          if (signal.aborted) return;
          pages += 1;
          setLoadedSuccessfully(true);
          if (!deferRoomThreadListUpdate(room, publishVersion)) publishVersion();
          scheduleSave();
        },
        signal
      ).finally(() => {
        finished = true;
        if (pages > 1) scheduleSave();
      });
    },
    [engine.persist, mx, publishVersion, room]
  );

  const refresh = useCallback(async () => {
    if (!enabled) {
      setLoading(false);
      setLoadedSuccessfully(false);
      return;
    }
    const signal = lifecycleAbortControllerRef.current?.signal;
    if (!signal || signal.aborted) return;

    // An explicit retry shows fresh results even if the peek had a warm snapshot.
    if (paused) setPeekRetried(true);
    setLoading(true);
    setLoadedSuccessfully(false);
    setError(undefined);

    try {
      await loadThreads(signal);
    } catch (err) {
      if (signal.aborted) return;
      setError(err as Error);
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [enabled, loadThreads, paused]);

  useEffect(() => {
    setPeekRetried(false);
    if (!enabled) {
      setLoading(false);
      setLoadedSuccessfully(false);
      setError(undefined);
      return undefined;
    }

    const abortController = new AbortController();
    lifecycleAbortControllerRef.current = abortController;

    const listed = roomThreadListIsListed(room);
    setLoading(!listed);
    setLoadedSuccessfully(listed);
    setError(undefined);

    // A peek can be abandoned without loading anything; Retry still has a live signal.
    const signal = abortController.signal;
    const cancelRootCheck =
      !paused && listed
        ? afterNextPaint(() => {
            void loadThreads(signal, true);
          })
        : undefined;
    if (!paused && !listed) {
      loadThreads(signal)
        .catch((err: unknown) => {
          if (signal.aborted) return;
          setError(err as Error);
        })
        .finally(() => {
          if (!signal.aborted) setLoading(false);
        });
    }

    return () => {
      cancelRootCheck?.();
      abortController.abort();
      cancelRoomThreadListUpdate(room, publishVersion);
      if (lifecycleAbortControllerRef.current === abortController) {
        lifecycleAbortControllerRef.current = undefined;
      }
    };
  }, [enabled, loadThreads, paused, publishVersion, room]);

  useEffect(() => {
    if (!enabled) return undefined;

    const handleThreadUpdate = (_threadId?: string, fromList = false) => {
      if (pausedRef.current) {
        dirtyVersionRef.current = true;
        return;
      }
      if (!fromList || !deferRoomThreadListUpdate(room, publishVersion)) publishVersion();
    };
    const handleTimeline: RoomEventHandlerMap[RoomEvent.Timeline] = (
      _event,
      _room,
      _start,
      _removed,
      data
    ) => {
      if (data?.liveEvent && cancelRoomThreadListUpdate(room, publishVersion)) handleThreadUpdate();
    };

    const stopThreadListChanges = listenRoomThreadListChanges(room, handleThreadUpdate);
    room.on(RoomEvent.Timeline, handleTimeline);
    // An Activity can reconnect without a new list version or a warm peek cache.
    const previous = renderedThreadsRef.current;
    const current = room.getThreads();
    if (current.length !== previous.length || current.some((thread, i) => thread !== previous[i]))
      handleThreadUpdate();

    return () => {
      stopThreadListChanges();
      room.removeListener(RoomEvent.Timeline, handleTimeline);
    };
  }, [enabled, publishVersion, room]);

  useLayoutEffect(() => {
    if (!paused && dirtyVersionRef.current) {
      dirtyVersionRef.current = false;
      setVersion((current) => current + 1);
    }
  }, [paused]);

  const userId = mx.getUserId() ?? '';
  const warmList =
    enabled &&
    paused &&
    allowWarmCache &&
    !peekRetried &&
    lastWarmThreadList?.room === room &&
    lastWarmThreadList.userId === userId
      ? lastWarmThreadList
      : undefined;
  const rawThreads = useMemo(() => {
    if (warmList) return warmList.rawThreads;
    // The SDK can gain threads while our listeners are detached.
    void enabled;
    void version;
    return room.getThreads();
  }, [enabled, room, version, warmList]);
  renderedThreadsRef.current = rawThreads;
  // The marks of the last build. A count checks the threads it marked (a reply, the reader's
  // receipt in a thread), not every thread of the room, and keeps the map while no mark changed.
  const builtUnreadsRef = useRef(reuseCacheRef?.current.threadUnreads);
  const threadUnreads = useMemo(() => {
    // A receipt raises the count and leaves the list as it was.
    void overviewRefreshCounter;
    if (warmList) return warmList.threadUnreads;
    if (!enabled) return EMPTY_UNREADS;
    const built = buildThreadUnreadMap(room, rawThreads, userId, {
      previous: builtUnreadsRef.current,
      changes: overviewChanges,
    });
    builtUnreadsRef.current = built;
    return built;
  }, [enabled, room, rawThreads, userId, overviewRefreshCounter, overviewChanges, warmList]);
  const threads = useMemo(
    // Non-compact surfaces still use known roots for deep links, but not this ordering.
    () =>
      warmList?.threads ??
      (enabled ? sortThreadsByActivity(rawThreads, threadUnreads) : rawThreads),
    [enabled, rawThreads, threadUnreads, warmList]
  );
  useLayoutEffect(() => {
    if (enabled && !paused) {
      lastWarmThreadList = { room, userId, rawThreads, threadUnreads, threads };
      if (reuseCacheRef) reuseCacheRef.current.threadUnreads = threadUnreads;
    }
  }, [enabled, paused, rawThreads, reuseCacheRef, room, threadUnreads, threads, userId]);
  const fullyLoaded = roomThreadListIsComplete(room);

  return {
    threads,
    threadUnreads,
    loading,
    loadedSuccessfully,
    fullyLoaded,
    error,
    retry: refresh,
  };
};
