import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { type MatrixClient, type Room } from 'matrix-js-sdk';
import { usePageResume } from '../../lib/hooks/usePageResume';
import { loadRoomThreads } from '../../event-store/threads/roomThreadList';
import { logTimelineDebug } from '../../diagnostics/timelineDebug';
import { type ThreadSummaryInfo } from '../../matrix/protocol/threadSummary';
import { fetchAndPersistThreadContent } from '../open/threadContentPrefetch';
import { resolveThreadOverviewRefreshTargets } from './threadOverviewRefreshTargets';
import type { TimelineEventEntry } from '../../event-store/timeline/roomTimelineEvents';
import type { Timeline } from '../../event-store/timeline/timelinePagination';
import type { FetchedRelationOverviewUpdateOptions } from './threadOverviewCacheHydration';
import { useSyncEngine } from '../../event-store/engine';
import { getThreadSummaryStateSnapshot } from '../../event-store/threads/threadSummaryState';

import type { PersistThreadEventCache } from '../../event-store/engine/enginePersistFacade';

const MAX_RESUME_THREAD_REFRESHES = 12;
const FOCUS_RELOAD_INTERVAL_MS = 30_000;

export const useThreadOverviewResumeController = ({
  alive,
  enabled = true,
  activeTimelineRange,
  compactViewRequested,
  debugTraceId,
  mx,
  newestFirst,
  overviewThreadRootIds,
  onStoreThreadSummary,
  onApplyThreadRelations,
  beginThreadCacheWrite,
  refreshCompactThreadList,
  room,
  sessionId,
  setOverviewRefreshCounter,
  threadFilteredEventEntries,
  threadId,
  threadIdRef,
  threadReplyCountMap,
  threadResolutionMap,
}: {
  alive: () => boolean;
  enabled?: boolean;
  activeTimelineRange: Timeline['range'];
  compactViewRequested: boolean;
  debugTraceId: string;
  mx: MatrixClient;
  newestFirst: boolean;
  overviewThreadRootIds: string[];
  onStoreThreadSummary: (threadRootId: string, info: ThreadSummaryInfo | undefined) => void;
  onApplyThreadRelations: (options: FetchedRelationOverviewUpdateOptions) => void;
  beginThreadCacheWrite: () => PersistThreadEventCache;
  refreshCompactThreadList: () => Promise<void>;
  room: Room;
  sessionId: string;
  setOverviewRefreshCounter: Dispatch<SetStateAction<number>>;
  threadFilteredEventEntries: TimelineEventEntry[] | undefined;
  threadId: string | undefined;
  threadIdRef: MutableRefObject<string | undefined>;
  threadReplyCountMap: Map<string, number>;
  threadResolutionMap: Map<string, { isResolved: boolean }>;
}): void => {
  const syncEngine = useSyncEngine();
  // ISSUE-207 P4.4: the `overviewResumeRefreshInFlightRef` and
  // `pendingOverviewResumeRefreshRef` in-flight-guards are gone —
  // per-thread fetch dedup is now the engine scheduler's job
  // (kind: 'thread-backfill'), and the resume trigger is naturally
  // rate-limited by the 1s window below plus the scheduler's dedup.
  const lastOverviewResumeRefreshTsRef = useRef(-Infinity);
  const overviewRefreshAbortControllerRef = useRef<AbortController>(undefined);
  const targetThreadIds = useMemo(
    () =>
      resolveThreadOverviewRefreshTargets({
        activeTimelineRange,
        limit: MAX_RESUME_THREAD_REFRESHES,
        newestFirst,
        overviewThreadRootIds,
        room,
        threadFilteredEventEntries,
        threadId,
        threadReplyCountMap,
        threadResolutionMap,
      }),
    [
      activeTimelineRange,
      newestFirst,
      overviewThreadRootIds,
      room,
      threadFilteredEventEntries,
      threadId,
      threadReplyCountMap,
      threadResolutionMap,
    ]
  );

  useEffect(() => {
    lastOverviewResumeRefreshTsRef.current = -Infinity;
  }, [room]);

  useEffect(() => {
    if (!enabled || threadId) {
      overviewRefreshAbortControllerRef.current = undefined;
      return undefined;
    }

    const abortController = new AbortController();
    overviewRefreshAbortControllerRef.current = abortController;
    return () => {
      abortController.abort();
      if (overviewRefreshAbortControllerRef.current === abortController) {
        overviewRefreshAbortControllerRef.current = undefined;
      }
    };
  }, [compactViewRequested, enabled, room, threadId]);

  // ISSUE-207 P4.4: route each per-thread refresh through the engine
  // scheduler as a `thread-backfill` job. AC8 dedup means a resume
  // that triggers during an in-flight overview refresh — or two
  // resume-driven refreshes for the same thread from different code
  // paths — reuses the same promise instead of firing two /relations
  // requests. The rest of the callback (parse response, persist,
  // notify onApplyThreadRelations) stays exactly the same shape it
  // had before; only the fetch is deduped.
  // ISSUE-207 P5 review (greptile P1: dedup returns void):
  // both this overview-resume producer AND `enqueueThreadBackfillJob`
  // (the thread-open path in `threadOpenCacheController.ts`) share
  // scheduler key `(roomId, threadId, 'thread-backfill')`. Before this
  // refactor they enqueued executors with DIFFERENT return types —
  // this one `Promise<void>`, the other `Promise<ThreadBackfillResult>`.
  // If the two callers hit the scheduler in the wrong order, the open
  // path would receive our void promise, resolve as `undefined`, and
  // its `!relationPageResult` guard would silently skip applying the
  // relation page fetched by us.
  //
  // Fix: both producers now enqueue through `enqueueThreadBackfillJob`
  // (single source of truth for the shared kind) so the dedup contract
  // is: the promise ALWAYS resolves to `ThreadBackfillResult`. Any
  // caller that needs to do more with the page (persist / notify /
  // seed) does it in a `.then()` on that promise, using the shared
  // result. That keeps the dedup benefit — a user-triggered thread
  // open coalescing with a background overview resume still fires a
  // single `/relations` round-trip — without the type mismatch.
  // 2026-07-06 eager-cache fix: the fetch→persist→seed pipeline moved
  // to the shared `fetchAndPersistThreadContent` so this resume path
  // and the thread-seed prewarm band (cold-start content prefetch)
  // stay one implementation. Behavior here is unchanged.
  const refreshOverviewThreadCacheFromRelations = useCallback(
    async (expectedThreadId: string, shouldApply: () => boolean): Promise<void> => {
      await fetchAndPersistThreadContent({
        mx,
        scheduler: syncEngine.scheduler,
        room,
        threadId: expectedThreadId,
        // Priority 2 = the recently-active room tails band. Overview
        // resume is user-triggered (page focus / online / visibility)
        // so it beats prewarm (band 3) but yields to the current
        // room's own gap-fill (band 0-1).
        priority: 2,
        // This scheduler job may be shared with another consumer. Let the
        // engine own its cancellation and release only this view's apply path.
        shouldApply,
        getCurrentThreadSummary: (threadRootId) =>
          getThreadSummaryStateSnapshot(sessionId, room.roomId).get(threadRootId),
        beginThreadCacheWrite,
        onApplyThreadRelations,
        onStoreThreadSummary,
      });
    },
    [
      mx,
      onApplyThreadRelations,
      onStoreThreadSummary,
      beginThreadCacheWrite,
      room,
      sessionId,
      syncEngine,
    ]
  );

  const refreshOverviewThreadsOnResume = useCallback(
    (reason: 'focus' | 'online' | 'pageshow' | 'visibility') => {
      if (!enabled || threadId) return;
      if (!compactViewRequested && targetThreadIds.length === 0) return;

      const signal = overviewRefreshAbortControllerRef.current?.signal;
      if (!signal || signal.aborted) return;
      const now = Date.now();
      // Focus often follows visibility/pageshow and can recur when switching tabs. Only focus
      // gets the longer cooldown; connectivity and visibility still use the burst guard.
      const interval = reason === 'focus' ? FOCUS_RELOAD_INTERVAL_MS : 1_000;
      if (now - lastOverviewResumeRefreshTsRef.current < interval) return;
      lastOverviewResumeRefreshTsRef.current = now;

      const runRefresh = async () => {
        const shouldContinueRefresh = () => !signal.aborted && alive() && !threadIdRef.current;
        logTimelineDebug(debugTraceId, 'overview-thread-resume-refresh-start', {
          compactViewRequested,
          reason,
          targetCount: targetThreadIds.length,
        });

        try {
          if (compactViewRequested) {
            await refreshCompactThreadList();
          } else {
            await loadRoomThreads(room, undefined, signal);
          }

          if (!shouldContinueRefresh()) return;

          for (const expectedThreadId of targetThreadIds) {
            if (!shouldContinueRefresh()) return;
            // eslint-disable-next-line no-await-in-loop
            await refreshOverviewThreadCacheFromRelations(expectedThreadId, shouldContinueRefresh);
            if (!shouldContinueRefresh()) return;
          }

          if (!shouldContinueRefresh()) return;
          setOverviewRefreshCounter((value) => value + 1);
          logTimelineDebug(debugTraceId, 'overview-thread-resume-refresh-complete', {
            compactViewRequested,
            reason,
            targetCount: targetThreadIds.length,
          });
        } catch (error) {
          logTimelineDebug(debugTraceId, 'overview-thread-resume-refresh-error', {
            compactViewRequested,
            error: error instanceof Error ? error.message : String(error),
            reason,
            targetCount: targetThreadIds.length,
          });
        }
      };

      void runRefresh();
    },
    [
      alive,
      compactViewRequested,
      debugTraceId,
      enabled,
      refreshCompactThreadList,
      refreshOverviewThreadCacheFromRelations,
      room,
      setOverviewRefreshCounter,
      targetThreadIds,
      threadId,
      threadIdRef,
    ]
  );

  usePageResume(refreshOverviewThreadsOnResume);
};
