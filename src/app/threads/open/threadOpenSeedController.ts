import type { EventTimelineSet, MatrixEvent, Room } from 'matrix-js-sdk';
import type { ThreadSeedOpenPort } from './threadSessionTypes';
import { hydrateCachedEvents } from '../../event-store/cache/eventCacheEditUtils';
import { logTimelineDebug } from '../../diagnostics/timelineDebug';
import { reactionOrEditEvent } from '../../matrix/room';
import {
  getLoadedRoomThreadEvents,
  getLoadedRoomThreadSeedEvents,
  getLoadedThreadModelSeedEvents,
  THREAD_OPEN_PREWARM_WAIT_MS,
} from './threadBootstrap';
import { mergeThreadBackfillEvents } from '../../event-store/cache/threadCacheSnapshot';
import { getThreadOpenSeedSnapshot } from '../../event-store/cache/threadOpenSeedCache';
import { threadSeedHasGap } from './threadOpenFirstPaint';

type ThreadOpenSeedSource = 'initial' | 'room-prewarm';

type CreateThreadOpenSeedSessionOptions = {
  debugTraceId: string | undefined;
  seed: ThreadSeedOpenPort;
  room: Room;
  roomTimelineSet: EventTimelineSet;
  setSupplementalThreadEvents: (threadId: string, events: MatrixEvent[]) => void;
  shouldScrollToLatestOnOpen: boolean;
  threadId: string;
};

export type ThreadOpenSeedSession = {
  applyInitialRoomThreadSeed: () => boolean;
  applyInitialUntargetedThreadSeed: (
    memorySeedEvents?: MatrixEvent[],
    source?: ThreadOpenSeedSource
  ) => boolean;
  cleanup: () => void;
  /** Whether the rows the open has now leave out replies the thread is known to have. */
  hasGap: () => boolean;
  startUntargetedSeedPrewarmWait: (isCurrentThreadOpen: () => boolean) => void;
};

export const createThreadOpenSeedSession = ({
  debugTraceId,
  seed,
  room,
  roomTimelineSet,
  setSupplementalThreadEvents,
  shouldScrollToLatestOnOpen,
  threadId,
}: CreateThreadOpenSeedSessionOptions): ThreadOpenSeedSession => {
  const initialRoomThreadEvents = getLoadedRoomThreadEvents(room, threadId);
  const hasInitialRoomThreadVisibleEvents = initialRoomThreadEvents.length > 0;
  const initialThreadMemorySeedEvents = shouldScrollToLatestOnOpen
    ? getThreadOpenSeedSnapshot(room, threadId)
    : [];
  const initialThreadModelSeedEvents = shouldScrollToLatestOnOpen
    ? getLoadedThreadModelSeedEvents(room, threadId)
    : [];
  const initialRoomThreadSeedEvents = hasInitialRoomThreadVisibleEvents
    ? getLoadedRoomThreadSeedEvents(room, initialRoomThreadEvents)
    : [];

  const buildUntargetedThreadSeedEvents = (memorySeedEvents: MatrixEvent[]) =>
    shouldScrollToLatestOnOpen
      ? mergeThreadBackfillEvents(
          memorySeedEvents,
          mergeThreadBackfillEvents(initialThreadModelSeedEvents, initialRoomThreadSeedEvents)
        )
      : [];

  const initialUntargetedThreadSeedEvents = buildUntargetedThreadSeedEvents(
    initialThreadMemorySeedEvents
  );

  logTimelineDebug(debugTraceId, 'thread-open-seed-scan', {
    localThreadMemorySeedCount: initialThreadMemorySeedEvents.length,
    localThreadModelSeedCount: initialThreadModelSeedEvents.length,
    mergedSeedVisibleCount: initialUntargetedThreadSeedEvents.filter(
      (mEvent) => !reactionOrEditEvent(mEvent) && !mEvent.isRedaction()
    ).length,
    mergedSeedCount: initialUntargetedThreadSeedEvents.length,
    seedRelationCount: Math.max(
      0,
      initialRoomThreadSeedEvents.length - initialRoomThreadEvents.length
    ),
    seedVisibleCount: initialRoomThreadEvents.length,
    threadId,
  });

  let untargetedThreadSeedApplied = false;
  let untargetedThreadSeedFallbackTimeout: ReturnType<typeof setTimeout> | undefined;

  const hydrateInitialRoomThreadSeedEvents = () => {
    if (!hasInitialRoomThreadVisibleEvents) return;
    hydrateCachedEvents({
      room,
      events: initialRoomThreadSeedEvents,
      timelineSets: [roomTimelineSet],
    });
  };

  const applyInitialUntargetedThreadSeed = (
    memorySeedEvents: MatrixEvent[] = initialThreadMemorySeedEvents,
    source: ThreadOpenSeedSource = 'initial'
  ): boolean => {
    if (untargetedThreadSeedApplied) return true;

    hydrateInitialRoomThreadSeedEvents();
    const nextUntargetedThreadSeedEvents = buildUntargetedThreadSeedEvents(memorySeedEvents);
    if (nextUntargetedThreadSeedEvents.length === 0) return false;

    untargetedThreadSeedApplied = true;
    setSupplementalThreadEvents(threadId, nextUntargetedThreadSeedEvents);
    logTimelineDebug(debugTraceId, 'thread-open-live-seed-applied', {
      memorySeedCount: memorySeedEvents.length,
      modelSeedVisibleCount: initialThreadModelSeedEvents.length,
      roomSeedVisibleCount: initialRoomThreadEvents.length,
      seedCount: nextUntargetedThreadSeedEvents.length,
      source,
      threadId,
    });
    return true;
  };

  const applyInitialRoomThreadSeed = (): boolean => {
    if (!hasInitialRoomThreadVisibleEvents) return false;

    hydrateInitialRoomThreadSeedEvents();
    setSupplementalThreadEvents(threadId, initialRoomThreadEvents);
    logTimelineDebug(debugTraceId, 'thread-open-seed-applied', {
      seedRelationCount: Math.max(
        0,
        initialRoomThreadSeedEvents.length - initialRoomThreadEvents.length
      ),
      seedVisibleCount: initialRoomThreadEvents.length,
      threadId,
    });
    return true;
  };

  const maybeApplyPrewarmedUntargetedThreadSeed = (): boolean => {
    const prewarmedMemorySeedEvents = getThreadOpenSeedSnapshot(room, threadId);
    if (prewarmedMemorySeedEvents.length > initialThreadMemorySeedEvents.length) {
      return applyInitialUntargetedThreadSeed(prewarmedMemorySeedEvents, 'room-prewarm');
    }
    return false;
  };

  const startUntargetedSeedPrewarmWait = (isCurrentThreadOpen: () => boolean): void => {
    if (!shouldScrollToLatestOnOpen) return;

    const threadSeedPrewarmPromise = seed.waitForExistingOrQueued(threadId, {
      traceId: debugTraceId,
    });

    if (threadSeedPrewarmPromise) {
      logTimelineDebug(debugTraceId, 'thread-open-awaiting-room-prewarm', {
        threadId,
      });
      untargetedThreadSeedFallbackTimeout = setTimeout(() => {
        if (!isCurrentThreadOpen()) return;
        if (maybeApplyPrewarmedUntargetedThreadSeed()) return;
        applyInitialUntargetedThreadSeed(initialThreadMemorySeedEvents, 'initial');
      }, THREAD_OPEN_PREWARM_WAIT_MS);
      // ISSUE-207 P7.2 audit finding #2: `void p.finally(cb)` returns a
      // NEW promise that re-rejects with the original reason. When the
      // 'thread-seed' scheduler job is aborted at engine teardown the
      // prewarm promise rejects — the `.finally` shape re-raised that
      // unhandled. `.then(cb, cb)` runs cleanup on both fulfil and
      // reject without producing another rejection.
      const applyFallbackSeedNow = () => {
        if (untargetedThreadSeedFallbackTimeout !== undefined) {
          clearTimeout(untargetedThreadSeedFallbackTimeout);
          untargetedThreadSeedFallbackTimeout = undefined;
        }
        if (!isCurrentThreadOpen()) return;
        if (maybeApplyPrewarmedUntargetedThreadSeed()) return;
        applyInitialUntargetedThreadSeed(initialThreadMemorySeedEvents, 'initial');
      };
      void threadSeedPrewarmPromise.then(applyFallbackSeedNow, applyFallbackSeedNow);
      return;
    }

    if (!maybeApplyPrewarmedUntargetedThreadSeed()) {
      applyInitialUntargetedThreadSeed(initialThreadMemorySeedEvents, 'initial');
    }
  };

  return {
    applyInitialRoomThreadSeed,
    applyInitialUntargetedThreadSeed,
    cleanup: () => {
      if (untargetedThreadSeedFallbackTimeout !== undefined) {
        clearTimeout(untargetedThreadSeedFallbackTimeout);
        untargetedThreadSeedFallbackTimeout = undefined;
      }
    },
    hasGap: () => threadSeedHasGap(room, threadId, initialUntargetedThreadSeedEvents),
    startUntargetedSeedPrewarmWait,
  };
};
