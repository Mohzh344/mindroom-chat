import { startTransition, useLayoutEffect, useRef, useState } from 'react';
import { Direction } from 'matrix-js-sdk';
import { afterNextPaint } from '../../lib/nextPaint';
import { countCacheProbe } from '../../event-store/cache/cacheProbe';
import { logTimelineDebug } from '../../diagnostics/timelineDebug';
import { isLocalEchoEventId } from '../../event-store/threads/threadRouteUtils';
import { hydrateThreadFromCache, refreshLatestThreadSlice } from './threadOpenCacheController';
import {
  getLinkedTimelines,
  getThreadTimelineEvents,
} from '../../event-store/timeline/linkedTimelines';
import { hasThreadCacheBackwardGap } from '../../event-store/cache/threadCacheCoverage';
import { createThreadOpenSeedSession } from './threadOpenSeedController';
import { runThreadOpenCacheFirst } from './threadOpenCacheFirst';
import {
  reconcileCachedThreadBackwardToken,
  runThreadOpenSdkBootstrap,
} from './threadOpenSdkBootstrap';
import { runThreadOpenTargetEvent } from './threadOpenTargetEvent';
import { createThreadFirstPaintGate, getTailLongTextSources } from './threadOpenFirstPaint';
import type {
  PendingThreadTarget,
  ThreadOpenRuntime,
  ThreadRoute,
  ThreadSession,
  ThreadSessionSnapshot,
  ThreadTargetCommands,
  ThreadSessionCommands,
} from './threadSessionTypes';

const initialState = {
  open: {
    loadError: false,
    initialCacheHydrated: false,
    sdkReady: false,
    latestPending: false,
    firstPaintHeld: false,
    editResetEpoch: 0,
  },
  history: { hasMoreCachedBack: false, tailLoaded: false },
  timelineRevision: 0,
  targetRevision: 0,
};

/** State initializes before indexes and viewport consumers; opening installs separately. */
export const useThreadSession = (route: ThreadRoute): ThreadSession => {
  const [state, publish] = useState<Omit<ThreadSessionSnapshot, 'route'>>(initialState);
  const routeRef = useRef(route);
  const lifetime = useRef({ generation: 0, alive: true });
  const runtimeRef = useRef<ThreadOpenRuntime>(undefined);
  if (routeRef.current.roomId !== route.roomId || routeRef.current.threadId !== route.threadId) {
    lifetime.current.generation += 1;
    runtimeRef.current = undefined;
  }
  routeRef.current = route;
  useLayoutEffect(() => {
    const currentLifetime = lifetime.current;
    currentLifetime.alive = true;
    return () => {
      currentLifetime.alive = false;
      currentLifetime.generation += 1;
      runtimeRef.current = undefined;
    };
  }, []);

  const [operations] = useState(() => {
    let pending: PendingThreadTarget | undefined;
    let pendingCallback: ((success: boolean) => void) | undefined;
    let nextRequestId = 0;
    let editResetEpoch = 0;
    let didStartOpen = false;
    const targets: ThreadTargetCommands = {
      getPending: () => pending,
      queue: ({ onScroll, ...input }) => {
        pending = { ...input, requestId: ++nextRequestId, attempts: 0 };
        pendingCallback = onScroll;
        publish((current) => ({ ...current, targetRevision: current.targetRevision + 1 }));
      },
      complete: (requestId, success) => {
        if (pending?.requestId !== requestId) return;
        const callback = pendingCallback;
        pending = undefined;
        pendingCallback = undefined;
        callback?.(success);
      },
      discard: (requestId) => {
        if (pending?.requestId !== requestId) return;
        pending = undefined;
        pendingCallback = undefined;
      },
      advanceAttempt: (requestId) => {
        if (pending?.requestId !== requestId) return;
        pending = { ...pending, attempts: pending.attempts + 1 };
      },
      wakeRetry: (requestId) => {
        if (pending?.requestId !== requestId) return;
        publish((current) => ({ ...current, targetRevision: current.targetRevision + 1 }));
      },
    };
    const reset = (latestPending = false, firstPaintHeld = false) => {
      editResetEpoch += 1;
      pending = undefined;
      pendingCallback = undefined;
      publish({
        ...initialState,
        open: { ...initialState.open, editResetEpoch, latestPending, firstPaintHeld },
      });
    };
    const notifyEventsChanged = () => {
      publish((current) => ({ ...current, timelineRevision: current.timelineRevision + 1 }));
    };
    const refreshLatest: ThreadSessionCommands['refreshLatest'] = async (
      threadId,
      runtime,
      options
    ) => {
      const shouldAbortRefresh = () => {
        const current = routeRef.current;
        if (!lifetime.current.alive || current.roomId !== runtime.room.roomId) return true;
        return options?.allowWhenThreadClosed
          ? !!current.threadId && current.threadId !== threadId
          : current.threadId !== threadId;
      };
      const result = await refreshLatestThreadSlice(
        {
          ...runtime,
          persistThreadEventCache: runtime.beginCacheWrite(),
          shouldAbortRefresh,
        },
        threadId,
        options
      );
      if (!result || shouldAbortRefresh()) return false;
      if (result.events.length > 0) runtime.render.append(threadId, result.events);
      publish((current) => ({
        ...current,
        timelineRevision: current.timelineRevision + 1,
        history: {
          hasMoreCachedBack: result.hasMoreCachedBack ?? current.history.hasMoreCachedBack,
          tailLoaded: true,
        },
      }));
      return true;
    };
    const commands: ThreadSessionCommands = {
      captureLease: () => {
        const current = routeRef.current;
        if (!lifetime.current.alive || !runtimeRef.current || !current.threadId) return undefined;
        return {
          roomId: current.roomId,
          threadId: current.threadId,
          generation: lifetime.current.generation,
        };
      },
      isCurrent: (lease) =>
        lifetime.current.alive &&
        !!runtimeRef.current &&
        lease.roomId === routeRef.current.roomId &&
        lease.threadId === routeRef.current.threadId &&
        lease.generation === lifetime.current.generation,
      notifyEventsChanged,
      readEditResetEpoch: () => editResetEpoch,
      refreshLatest,
      beginManualHistoryRead: () => {
        publish((current) =>
          current.open.latestPending
            ? { ...current, open: { ...current.open, latestPending: false } }
            : current
        );
      },
      commitPage: (lease, page) => {
        if (!commands.isCurrent(lease)) return false;
        const runtime = runtimeRef.current!;
        if (page.kind === 'back-cache') runtime.render.append(lease.threadId, page.events);
        publish((current) => ({
          ...current,
          timelineRevision: current.timelineRevision + 1,
          history:
            page.kind === 'front-network'
              ? { ...current.history, tailLoaded: page.tailLoaded }
              : { ...current.history, hasMoreCachedBack: page.hasMoreCachedBack },
        }));
        return true;
      },
      markBackwardExhausted: (lease) => {
        if (!commands.isCurrent(lease)) return;
        publish((current) => ({
          ...current,
          history: { ...current.history, hasMoreCachedBack: false },
        }));
      },
      observeLiveTail: (threadId) => {
        if (routeRef.current.threadId !== threadId) return;
        publish((current) => ({ ...current, history: { ...current.history, tailLoaded: true } }));
      },
      leaveThread: (runtime) => {
        runtimeRef.current = undefined;
        if (!didStartOpen) return;
        didStartOpen = false;
        reset();
        runtime.viewport.resetAfterLeave();
        runtime.render.reset(undefined);
      },
      startOpen: (runtime, deferWork) => {
        const { threadId, eventId } = routeRef.current;
        if (!threadId) return () => undefined;
        runtimeRef.current = runtime;
        didStartOpen = true;
        const { room, mx, render, viewport, debugTraceId } = runtime;
        logTimelineDebug(debugTraceId, 'thread-open-start', {
          shouldScrollToLatestOnOpen: !eventId,
        });
        if (isLocalEchoEventId(threadId)) {
          const localRoot = room.findEventById(threadId);
          if (localRoot) render.append(threadId, [localRoot]);
          logTimelineDebug(debugTraceId, 'thread-open-complete', { skipNetworkBootstrap: true });
          logTimelineDebug(debugTraceId, 'thread-open-settled', { current: true });
          return () => logTimelineDebug(debugTraceId, 'thread-open-close');
        }
        countCacheProbe('threadOpens');
        viewport.resetForOpen();
        const shouldScrollToLatestOnOpen = !eventId;
        const threadOpenSeedSession = createThreadOpenSeedSession({
          debugTraceId,
          seed: runtime.seed,
          room,
          roomTimelineSet: room.getUnfilteredTimelineSet(),
          setSupplementalThreadEvents: render.append,
          shouldScrollToLatestOnOpen,
          threadId,
        });
        let mounted = true;
        const isCurrentThreadOpen = () =>
          mounted &&
          lifetime.current.alive &&
          routeRef.current.roomId === room.roomId &&
          routeRef.current.threadId === threadId;
        const pinThreadToBottomOnOpen = () => {
          if (isCurrentThreadOpen()) viewport.requestLatestPin();
        };
        // A first open that knows of replies its first rows leave out shows the loading state
        // until a view without them is in and its last long texts have loaded, not the root and
        // newest reply with the rest arriving between them a moment later. Its long texts are
        // those of the rows the timeline will show.
        const firstPaint = createThreadFirstPaintGate({
          held: shouldScrollToLatestOnOpen && threadOpenSeedSession.hasGap(),
          mx,
          readTail: () =>
            getTailLongTextSources(
              render.getEvents(threadId),
              room.getThread(threadId)?.getUnfilteredTimelineSet() ??
                room.getUnfilteredTimelineSet()
            ),
          onRelease: () => {
            if (!isCurrentThreadOpen()) return;
            publish((current) => ({
              ...current,
              open: { ...current.open, firstPaintHeld: false },
            }));
          },
        });
        const resetForOpen = () => {
          reset(shouldScrollToLatestOnOpen, firstPaint.held);
          render.reset(threadId);
        };
        // The paint hold is urgent: partial cached/SDK rows must not flash. Other opening
        // state is not part of the click and can render without blocking the slide.
        if (firstPaint.held) resetForOpen();
        else startTransition(resetForOpen);
        const persistThreadEventCache = runtime.beginCacheWrite();
        let cacheResult: Awaited<ReturnType<typeof runThreadOpenCacheFirst>> | undefined;
        let liveProgressed = false;
        let networkLoadError = false;
        let cacheComplete: boolean | undefined;
        let cachedHasMoreBack: boolean | undefined;
        let cacheChangedRows = false;
        const startCache = () =>
          runThreadOpenCacheFirst({
            debugTraceId,
            room,
            threadId,
            shouldScrollToLatestOnOpen,
            threadOpenSeedSession,
            isCurrentThreadOpen,
            pinThreadToBottomOnOpen: () => {
              if (!liveProgressed) pinThreadToBottomOnOpen();
            },
            scheduleReconcile: runtime.reconcile,
            setSupplementalThreadEvents: render.append,
            notifyEventsChanged,
            hydrateThreadFromCache: async (expectedThreadId) => {
              const page = await hydrateThreadFromCache(
                {
                  ...runtime,
                  isCurrentThread: (id) => isCurrentThreadOpen() && id === threadId,
                },
                expectedThreadId
              );
              if (!page || !isCurrentThreadOpen()) return undefined;
              cachedHasMoreBack = hasThreadCacheBackwardGap(page.cacheCoverage);
              if (page.hydratedEvents?.length) {
                render.append(expectedThreadId, page.hydratedEvents);
                cacheChangedRows = true;
              }
              return page;
            },
            onCacheHydrated: (complete) => {
              cacheComplete = complete;
              // Capture ownership before React batches this with the SDK's update.
              const cacheHasTail = complete && !liveProgressed;
              const hasMoreCachedBack = liveProgressed ? undefined : cachedHasMoreBack;
              const reviseTimeline = complete || cacheChangedRows;
              publish((current) => ({
                ...current,
                timelineRevision: current.timelineRevision + Number(reviseTimeline),
                open: {
                  ...current.open,
                  initialCacheHydrated: true,
                  loadError: networkLoadError && !complete,
                  latestPending: cacheHasTail ? false : current.open.latestPending,
                },
                history: cacheHasTail
                  ? { hasMoreCachedBack: false, tailLoaded: true }
                  : hasMoreCachedBack !== undefined
                    ? { ...current.history, hasMoreCachedBack }
                    : current.history,
              }));
            },
          }).then((result) => {
            cacheResult = result;
            if (cacheComplete) firstPaint.ready();
          });

        // Storage can stall independently of the homeserver. Start server loading now;
        // only a cache result already available at the join may guide pagination.
        const load = async () => {
          try {
            const shouldContinue = await runThreadOpenSdkBootstrap({
              debugTraceId,
              room,
              mx,
              threadId,
              shouldScrollToLatestOnOpen,
              isMounted: isCurrentThreadOpen,
              pinThreadToBottomOnOpen,
              onThreadLoadError: runtime.onThreadLoadError,
              persistThreadEventCache,
              setSupplementalThreadEvents: render.append,
              onBootstrap: (observation) => {
                if (!isCurrentThreadOpen()) return;
                if (observation.kind === 'load-error') {
                  networkLoadError = true;
                  publish((current) => ({
                    ...current,
                    open: { ...current.open, loadError: cacheComplete !== true },
                  }));
                } else if (observation.kind === 'root-ready') {
                  publish((current) => ({
                    ...current,
                    open: { ...current.open, sdkReady: true },
                    history: { ...current.history, tailLoaded: true },
                    timelineRevision: current.timelineRevision + 1,
                  }));
                } else {
                  publish((current) => ({
                    ...current,
                    history: {
                      ...current.history,
                      hasMoreCachedBack: observation.hasMoreCachedBack,
                    },
                  }));
                }
              },
            });
            firstPaint.ready();
            if (!isCurrentThreadOpen()) return;
            if (!shouldContinue) return;
            liveProgressed = true;
            const cachedPage = cacheResult?.hydratedCachedPage;
            const thread = room.getThread(threadId);
            const liveTimeline = thread?.getUnfilteredTimelineSet().getLiveTimeline();
            const firstTimeline = liveTimeline ? getLinkedTimelines(liveTimeline)[0] : undefined;
            const threadEvents = thread ? getThreadTimelineEvents(thread) : [];
            if (cacheResult?.shouldContinue === false) {
              if (cachedPage?.relationSnapshotComplete) {
                firstTimeline?.setPaginationToken(null, Direction.Backward);
              } else if (cachedPage) {
                // A complete page starts at the root. Where it reaches back past the SDK's loaded
                // replies, the SDK cursor only says older relation events may exist, and Tuwunel
                // returns one with every non-empty relations page.
                reconcileCachedThreadBackwardToken({
                  cachedPage: { ...cachedPage, beforeToken: null },
                  firstThreadTimeline: firstTimeline,
                  threadEvents,
                  threadId,
                });
              }
              const startsAtRoot =
                cachedPage?.relationSnapshotComplete ||
                firstTimeline?.getPaginationToken(Direction.Backward) === null;
              publish((current) => ({
                ...current,
                open: { ...current.open, sdkReady: true },
                history: startsAtRoot
                  ? { ...current.history, hasMoreCachedBack: false }
                  : current.history,
                timelineRevision: current.timelineRevision + 1,
              }));
              return;
            }
            reconcileCachedThreadBackwardToken({
              cachedPage,
              firstThreadTimeline: firstTimeline,
              threadEvents,
              threadId,
            });
            const hasForwardGap = !!liveTimeline?.getPaginationToken(Direction.Forward);
            // Older history can still be loading when the SDK's live tail is ready to read.
            publish((current) => ({
              ...current,
              open: {
                ...current.open,
                sdkReady: true,
                latestPending:
                  shouldScrollToLatestOnOpen && !hasForwardGap ? false : current.open.latestPending,
              },
              history: hasForwardGap ? current.history : { ...current.history, tailLoaded: true },
              timelineRevision: current.timelineRevision + 1,
            }));
            if (shouldScrollToLatestOnOpen) {
              if (!hasForwardGap) pinThreadToBottomOnOpen();
              await refreshLatest(threadId, {
                ...runtime,
                beginCacheWrite: () => persistThreadEventCache,
              });
              if (!isCurrentThreadOpen()) return;
            } else {
              logTimelineDebug(debugTraceId, 'thread-open-forward-gap-check', {
                hasForwardGap,
                threadId,
              });
            }
            logTimelineDebug(debugTraceId, 'thread-open-complete', {
              shouldScrollToLatestOnOpen,
              threadId,
            });
            if (shouldScrollToLatestOnOpen && hasForwardGap) pinThreadToBottomOnOpen();
            if (!shouldScrollToLatestOnOpen && eventId && eventId !== threadId) {
              await runThreadOpenTargetEvent({
                eventId,
                notifyEventsChanged,
                isCurrentThreadOpen,
                mx,
                room,
                targets,
                shouldScrollToLatestOnOpen,
                threadId,
              });
            }
          } finally {
            logTimelineDebug(debugTraceId, 'thread-open-settled', {
              current: isCurrentThreadOpen(),
            });
            if (isCurrentThreadOpen()) {
              commands.beginManualHistoryRead();
            }
          }
        };
        const startWork = () => {
          if (!isCurrentThreadOpen()) return;
          threadOpenSeedSession.startUntargetedSeedPrewarmWait(isCurrentThreadOpen);
          if (!shouldScrollToLatestOnOpen) threadOpenSeedSession.applyInitialRoomThreadSeed();
          void startCache().catch(() =>
            logTimelineDebug(debugTraceId, 'thread-cache-hydrate-error')
          );
          void load().catch(() => logTimelineDebug(debugTraceId, 'thread-open-error'));
        };
        // React can start the open effect inside the native click, and Chromium
        // keeps its event priority through microtasks. Start work after the slide's first frame.
        const cancelWork = deferWork ? afterNextPaint(startWork) : undefined;
        if (!cancelWork) startWork();
        return () => {
          logTimelineDebug(debugTraceId, 'thread-open-close');
          mounted = false;
          cancelWork?.();
          firstPaint.cancel();
          threadOpenSeedSession.cleanup();
        };
      },
    };
    return { commands, targets };
  });
  return { snapshot: { ...state, route }, ...operations };
};
