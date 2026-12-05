import { useTimelineFind } from './find/useTimelineFind';
import { timelineFindEntries } from './find/timelineFindEntries';
import { MessageLayout } from '../preferences/settings';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import {
  anySignal,
  MatrixEventEvent,
  ThreadEvent,
  type MatrixEvent,
  type Thread,
} from 'matrix-js-sdk';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { markThreadFinishAsRead } from '../notifications/readReceipts';
import { getEditedEvent, getLatestMessageContent, getMemberDisplayName } from '../matrix/room';
import { scheduleReconcile } from '../event-store/engine';
import { ThreadTimelineHeader } from '../threads/ThreadTimelineHeader';
import { useTimelineMessageFeature } from './message-rendering/useTimelineMessageFeature';
import { useRoomLiveRenderController } from './roomLiveRenderController';
import {
  useRoomFocusScrollController,
  type RoomTimelineFocusItem,
} from './roomFocusScrollController';
import {
  useRoomEventOpenController,
  useRoomEventRouteOpenController,
} from './roomEventOpenController';
import { useTimelineLiveEnd } from './timelineLiveEnd';
import { useRoomTimelineMinimap } from './useRoomTimelineMinimap';
import { useThreadAwareTimelineRefresh } from './useThreadAwareTimelineRefresh';
import { useTimelineDebugTraceIds } from './timelineDebugController';
import { useThreadTimelineState } from './useThreadTimelineState';
import { useCachedThreadRoot } from '../event-store/sdk/cachedThreadRoots';
import { useThreadForkPrefix } from '../threads/fork/useThreadForkPrefix';
import { ThreadForkDivider } from '../threads/fork/ThreadForkDivider';
import { ForkDraftPrefixRow } from './RoomTimeline.css';
import { useThreadSession } from '../threads/open/useThreadSession';
import { useThreadPagination } from '../threads/open/useThreadPagination';
import type {
  ThreadOpenRuntime,
  ThreadRenderPort,
  ThreadRoute,
  ThreadSeedOpenPort,
} from '../threads/open/threadSessionTypes';
import { useThreadBackPaginationController } from './threadBackPaginationController';
import { useThreadPrependViewport } from './useThreadPrependViewport';
import { useThreadOpenLifecycleController } from '../threads/open/threadOpenLifecycleController';
import { useThreadGapRecovery } from '../threads/open/useThreadGapRecovery';
import { useThreadEditBackfillController } from '../threads/open/threadEditBackfillController';
import { useThreadSummaryPublishController } from '../threads/summary/threadSummaryPublishController';
import { useThreadSummaryTimeline } from '../threads/summary/useThreadSummaryTimeline';
import type { ReadConversationCost } from '../event-store/threads/useThreadConversationCost';
import {
  useThreadApprovalRowMeasurements,
  useThreadApprovalTimeline,
} from '../approvals/useThreadApprovalTimeline';
import { useInlineSecretRequestPlan } from '../messages/useInlineSecretRequestPlan';
import { useVoiceTranscriptPlan } from '../messages/voiceTranscripts';
import { usePasteAttachmentPlan } from '../messages/pasteAttachments';
import { useReplyCardPlan } from './replyCards';
import { useModelChangePlan } from '../messages/modelChanges';
import {
  inlineSecretRequestCardIds,
  useDrawnSecretRequestIds,
} from '../messages/inlineSecretRequests';
import { useToolCallsShown } from '../messages/toolCallVisibility';
import { forkPrefixThreadId, rowEditTimelineSet, rowEventRoom } from './forkPrefixTimelineSet';
import {
  isScrollNearBottom,
  isTimelineAtLiveEnd,
} from '../event-store/timeline/timelineScrollUtils';
import { isLocalEchoEventId } from '../event-store/threads/threadRouteUtils';
import { getKnownThreadReplyCount } from '../event-store/threads/threadRecord';
import { useRoomBackgroundJobs } from '../matrix/hooks/useRoomBackgroundJobs';
import { indexThreadBackgroundJobs } from '../matrix/protocol/threadBackgroundJobs';
import { useThreadOpeningReveal } from './useThreadOpeningReveal';
import { useThreadReplyAbove } from './useThreadReplyAbove';
import { useViewScopedFlag } from './roomTimelineViewScope';
import { useThreadOpenedAtLatest, useTimelineRowJumps } from './roomTimelineScroll';
import { useThreadAutoPaginateBack } from './roomTimelinePaginationWindow';
import { useMessageRowHidden } from '../plugins/messageRenderers';
import { isPluginHiddenRow } from './pluginHiddenRows';
import { useThreadTurnFolds, useTurnBreakRowMeasurements } from './useThreadTurnFolds';
import { isTimelineRowHidden, pasteFileOwnsRow, timelineRowSizing } from './roomTimelineRows';
import { columnWrapCharsForWidth } from './timelineRowEstimate';
import { useThreadLoadOlderMessages } from './roomTimelineWindowController';
import { canWriteScroll, readVirtualizerHoldOffset } from './timelineScrollLedgerController';
import {
  focusReplyAboveTarget,
  ReplyAboveAction,
  ThreadLoadOlderLine,
  ThreadLoadingLines,
  threadViewStyle,
} from './RoomTimelineOverlays';
import {
  TimelineViewport,
  roomExpectsVoiceAnswer,
  timelineFocusBase,
  timelineLiveEndBase,
  useTimelineEnvironment,
  useTimelineImageSlides,
  useTimelineListLedger,
  useTimelineNavReceipts,
  useTimelineScrollSetup,
  useTrustedRoomAccounts,
} from './TimelineViewport';
import type { RoomTimelineProps } from './RoomTimeline';

let loadedCostModule: typeof import('../threads/loadFullThreadConversationCost') | undefined;

const EMPTY_IDS: ReadonlySet<string> = new Set();
const NOOP_SEED_PORT: ThreadSeedOpenPort = { waitForExistingOrQueued: () => undefined };

export function ThreadTimeline(props: Omit<RoomTimelineProps, 'threadId'> & { threadId: string }) {
  const {
    room,
    eventId,
    threadId,
    summaryMap,
    onStoreThreadSummary,
    viewMode,
    forkAt,
    canCompose: canComposeDraft = true,
  } = props;
  const opensAtLatest = !eventId && !forkAt && !isLocalEchoEventId(threadId);
  const crossRoomForkTarget =
    props.forkTargetRoom?.roomId !== room.roomId ? props.forkTargetRoom : undefined;
  const env = useTimelineEnvironment();
  const { mx, alive, engine, sessionId, phone, navigateRoomThread, ignoredUsersSet, settings } =
    env;
  const viewKey = `${room.roomId}|${threadId}`;
  const threadIdRef = useLatestRef<string | undefined>(threadId);
  const [, forceLayoutRender] = useReducer((v: number) => v + 1, 0);
  const [dataRevision, forceDataRender] = useReducer((v: number) => v + 1, 0);
  const { threadDebugTraceId } = useTimelineDebugTraceIds({ eventId, room, threadId });

  const route = useMemo<ThreadRoute>(
    () => ({ roomId: room.roomId, threadId, eventId }),
    [room.roomId, threadId, eventId]
  );
  const session = useThreadSession(route);
  const { pagination: threadPagination, bindRuntime } = useThreadPagination(
    session.commands,
    route
  );
  const backController = useThreadBackPaginationController();
  const cancelThreadScrollRef = useRef<(() => void) | undefined>(undefined);
  const onPrependBegin = useCallback(() => cancelThreadScrollRef.current?.(), []);

  const [atBottom, setAtBottom] = useState(true);
  const atBottomRef = useLatestRef(atBottom);
  const [focusItem, setFocusItem] = useState<RoomTimelineFocusItem>();
  const focusEventId = focusItem?.eventId;

  const liveThreadRoot = room.getThread(threadId)?.rootEvent ?? room.findEventById(threadId);
  const cachedThreadRoot = useCachedThreadRoot(room, threadId, liveThreadRoot);
  const forkPrefix = useThreadForkPrefix(room, liveThreadRoot ?? cachedThreadRoot);
  const threadState = useThreadTimelineState({
    room,
    threadId,
    threadInitialCacheHydrated: session.snapshot.open.initialCacheHydrated,
    threadInitialSdkLoaded: session.snapshot.open.sdkReady,
    threadFirstPaintHeld: session.snapshot.open.firstPaintHeld,
    timelineRevision: session.snapshot.timelineRevision,
    debugTraceId: threadDebugTraceId,
    prefixEvents: forkPrefix.events,
    forkAt,
    ignoredUsersSet,
  });
  const threadStateRef = useLatestRef(threadState);
  const {
    threadEvents,
    silentRuns,
    ownThreadEvents,
    forkPointIndex,
    ownThreadEventIndexMapRef,
    threadEventIndexMapRef,
    threadInitialRenderMode,
  } = threadState;
  const ownThreadEventsRef = useLatestRef(ownThreadEvents);
  const forkPoint = forkPointIndex !== undefined ? threadEvents[forkPointIndex] : undefined;
  const shownForkPoint = forkPoint?.getId();
  const forkPrefixEventIds = useMemo(
    () => new Set((forkAt ? threadEvents : forkPrefix.events).flatMap((e) => e.getId() ?? [])),
    [forkAt, forkPrefix.events, threadEvents]
  );
  const readThreadEvents = useMemo(
    () =>
      forkPoint
        ? ownThreadEvents.slice(0, ownThreadEvents.indexOf(forkPoint) + 1)
        : ownThreadEvents,
    [forkPoint, ownThreadEvents]
  );
  const threadEventIndexMap = threadState.threadEventIndexMap ?? threadEventIndexMapRef.current;
  const { tailLoaded: threadTailLoaded, hasMoreCachedBack: threadHasMoreCachedBack } =
    session.snapshot.history;

  // Scroll setup installs useFooterBottomPin BEFORE useTimelineScrollLedgerController.
  const scroll = useTimelineScrollSetup();
  const { scrollRef, scrollElement, getScrollElement, scrollToBottomRef } = scroll;
  const prependViewport = useThreadPrependViewport({
    controller: backController,
    scrollRef,
    onBegin: onPrependBegin,
  });
  const showThreadLoadOlder = useThreadLoadOlderMessages({
    canPaginateThreadBack: threadState.canPaginateThreadBack,
    lastThreadBackwardPaginationToken: threadState.threadBackwardPaginationToken,
    threadEventsLength: ownThreadEvents.length,
    threadHasMoreCachedBack,
    threadTailLoaded,
  });
  const threadLeadingOffset = showThreadLoadOlder ? 1 : 0;
  const threadLeadingOffsetRef = useLatestRef(threadLeadingOffset);

  const openAtLatest = useThreadOpenedAtLatest(viewKey, session.snapshot.open.latestPending);
  const { startOpen: startOpenAtLatest, pinnedAtLatest } = openAtLatest;
  const renderPort = useMemo<ThreadRenderPort>(
    () => ({
      reset: (id) => threadStateRef.current.resetThreadRenderState(id),
      append: (id, events) => threadStateRef.current.setSupplementalThreadEvents(id, events),
      getEvents: (id) => threadStateRef.current.getThreadRenderEvents(id),
    }),
    [threadStateRef]
  );
  const beginThreadCacheWrite = useCallback(
    () => engine.persist.forRoom(room).persistThreadEventCache,
    [engine, room]
  );
  const threadDebugTraceIdRef = useLatestRef(threadDebugTraceId);
  const onThreadLoadErrorRef = useLatestRef(props.onThreadLoadError);
  const runtime = useMemo<ThreadOpenRuntime>(
    () => ({
      room,
      mx,
      sessionId,
      beginCacheWrite: beginThreadCacheWrite,
      reconcile: (args) =>
        scheduleReconcile({
          ...args,
          mx,
          sessionId,
          scheduler: engine.scheduler,
          debugTraceId: threadDebugTraceIdRef.current,
        }),
      seed: NOOP_SEED_PORT,
      render: renderPort,
      viewport: {
        resetForOpen: () => {
          backController.reset();
          startOpenAtLatest();
        },
        resetAfterLeave: () => backController.reset(),
        requestLatestPin: () => {
          if (backController.requestOpenBottomPin(scrollToBottomRef)) pinnedAtLatest();
        },
      },
      debugTraceId: threadDebugTraceId,
      onThreadLoadError: (id) => onThreadLoadErrorRef.current?.(id),
    }),
    [
      backController,
      beginThreadCacheWrite,
      engine.scheduler,
      mx,
      onThreadLoadErrorRef,
      pinnedAtLatest,
      renderPort,
      room,
      scrollToBottomRef,
      sessionId,
      startOpenAtLatest,
      threadDebugTraceId,
      threadDebugTraceIdRef,
    ]
  );
  useThreadOpenLifecycleController({ route, commands: session.commands, runtime });
  bindRuntime({
    mx,
    room,
    sessionId,
    beginThreadCacheWrite,
    thread: threadState.thread,
    threadEvents: ownThreadEvents,
    threadHasMoreCachedBack,
    viewport: prependViewport,
  });

  const readerScrolledRef = useViewScopedFlag(viewKey);
  const threadUserScrolled = readerScrolledRef.current.value;

  const feature = useTimelineMessageFeature({
    room,
    forkTargetRoom: crossRoomForkTarget,
    editor: props.editor,
    threadId,
    scrollRef,
    showThreadRepliesInRoom: false,
    messageLayout: settings.messageLayout,
    messageSpacing: settings.messageSpacing,
    hideActivity: settings.hideActivity,
  });
  const { threadTimelineSet } = threadState;
  // The row renderer watches mounted events and edits; plans also depend on offscreen ones.
  useEffect(() => {
    let queued = false;
    let current = true;
    const onDecrypted = (event: MatrixEvent) => {
      const indexes = threadEventIndexMapRef.current;
      if (
        queued ||
        (!indexes.has(event.getId() ?? '') && !indexes.has(event.getAssociatedId() ?? ''))
      )
        return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (current) forceDataRender();
      });
    };
    const onThreadUpdate = (thread: Thread) => {
      if (thread.id !== threadId && threadEventIndexMapRef.current.has(thread.id))
        forceDataRender();
    };
    mx.on(MatrixEventEvent.Decrypted, onDecrypted);
    room.on(ThreadEvent.Update, onThreadUpdate);
    return () => {
      current = false;
      mx.removeListener(MatrixEventEvent.Decrypted, onDecrypted);
      room.removeListener(ThreadEvent.Update, onThreadUpdate);
    };
  }, [mx, room, threadEventIndexMapRef, threadId]);
  const rowDataRevision = `${session.snapshot.timelineRevision}|${feature.rowRepaintRevision}|${dataRevision}`;
  const rowTimelineSet = threadTimelineSet || room.getUnfilteredTimelineSet();
  const timelineSetForRow = useCallback(
    (event: MatrixEvent) => {
      const prefix = forkPrefixThreadId(event, event.getId() ?? '', forkPrefixEventIds);
      return prefix
        ? rowEditTimelineSet(rowEventRoom(mx, room, event, prefix), prefix, rowTimelineSet)
        : rowTimelineSet;
    },
    [forkPrefixEventIds, mx, room, rowTimelineSet]
  );
  const getRowContent = useMemo(() => {
    void rowDataRevision;
    void threadEvents; // SDK replacements and timeline resets also rebuild the rows.
    const contentByEvent = new Map<MatrixEvent, Record<string, unknown>>();
    return (event: MatrixEvent) => {
      let content = contentByEvent.get(event);
      if (!content) {
        content = getLatestMessageContent(
          event,
          getEditedEvent(event.getId() ?? '', event, timelineSetForRow(event))
        );
        contentByEvent.set(event, content);
      }
      return content;
    };
  }, [rowDataRevision, threadEvents, timelineSetForRow]);
  const threadRowHidden = useMessageRowHidden(mx.getUserId() ?? undefined);
  const pluginRevealedRef = useRef<ReadonlySet<string>>(EMPTY_IDS);
  const newlyRevealed = [eventId, focusEventId].filter(
    (id): id is string => !!id && !pluginRevealedRef.current.has(id)
  );
  if (newlyRevealed.length)
    pluginRevealedRef.current = new Set([...pluginRevealedRef.current, ...newlyRevealed]);
  const revealed = pluginRevealedRef.current;
  const isHiddenByPlugin = useCallback(
    (event: MatrixEvent) => isPluginHiddenRow(event, getRowContent, threadRowHidden, revealed),
    [getRowContent, threadRowHidden, revealed]
  );
  const isHiddenByPluginId = useCallback(
    (id: string) => {
      const event = threadRowHidden ? threadState.threadEventMap?.get(id) : undefined;
      return !!event && isHiddenByPlugin(event);
    },
    [threadRowHidden, threadState.threadEventMap, isHiddenByPlugin]
  );
  const pluginHiddenThreadIds = useMemo(
    () =>
      threadRowHidden
        ? new Set(threadEvents.filter(isHiddenByPlugin).flatMap((e) => e.getId() ?? []))
        : EMPTY_IDS,
    [threadRowHidden, threadEvents, isHiddenByPlugin]
  );
  const getImageSlides = useTimelineImageSlides({
    mx,
    room,
    events: threadEvents,
    rowTimelineSet,
    forkPrefixEventIds,
    isHiddenByPlugin,
    ignoredUsersSet,
  });
  const threadHistory = {
    sdkLoaded: session.snapshot.open.sdkReady,
    canPaginateBack: threadState.canPaginateThreadBack,
    hasMoreCachedBack: threadHasMoreCachedBack,
  };
  const { trustedAccountIds, viewerId, membershipRevision } = useTrustedRoomAccounts(
    room,
    ignoredUsersSet
  );
  const costRows = useLatestRef(readThreadEvents);
  const threadConversationCost = useMemo(() => {
    const args = {
      mx,
      room,
      threadId,
      cutoffEventId: forkAt,
      scheduler: engine.scheduler,
      viewerId,
      ignoredUserIds: ignoredUsersSet,
    };
    const read: ReadConversationCost = (signal, publish, options) => {
      const { signal: lifetime, cleanup } = anySignal([signal, engine.scheduler.abortSignal()]);
      if (lifetime.aborted) return cleanup();
      lifetime.addEventListener('abort', cleanup, { once: true });
      const start = (module: NonNullable<typeof loadedCostModule>) => {
        loadedCostModule = module;
        if (!lifetime.aborted)
          module.watchConversationCost(
            { ...args, liveEvents: costRows.current },
            lifetime,
            publish,
            options
          );
      };
      const onError = () => {
        lifetime.removeEventListener('abort', cleanup);
        cleanup();
        if (!lifetime.aborted) publish({ status: 'failed' });
      };
      if (loadedCostModule) {
        try {
          start(loadedCostModule);
        } catch {
          onError();
        }
      } else {
        publish({ status: 'loading' });
        void import('../threads/loadFullThreadConversationCost').then(start).catch(onError);
      }
    };
    return { read, peek: () => loadedCostModule?.peekCachedConversationCost(args) };
  }, [costRows, engine.scheduler, forkAt, ignoredUsersSet, mx, room, threadId, viewerId]);
  const approvalTimeline = useThreadApprovalTimeline(
    ownThreadEvents,
    ignoredUsersSet,
    threadId,
    eventId,
    focusEventId
  );
  const secretRequestPlan = useInlineSecretRequestPlan({
    room,
    events: ownThreadEvents,
    getContent: getRowContent,
    ignored: ignoredUsersSet,
    viewerId,
    threadId,
    routeId: eventId,
    focusId: focusEventId,
  });
  const drawnSecretRequestIds = useDrawnSecretRequestIds(secretRequestPlan);
  const secretRequestTimeline = useMemo(
    () => ({ hiddenEventIds: drawnSecretRequestIds }),
    [drawnSecretRequestIds]
  );
  const voiceTranscripts = useVoiceTranscriptPlan(
    useMemo(
      () => ({
        events: threadEvents,
        getContent: getRowContent,
        trustedAccountIds,
        ignored: ignoredUsersSet,
        revealed,
        viewerId,
        expectsAnswer: () => roomExpectsVoiceAnswer(room, viewerId, trustedAccountIds),
        hasThreadReplies: (event: MatrixEvent) => {
          const id = event.getId();
          return (
            (getKnownThreadReplyCount(event) ?? 0) > 0 ||
            (!!id && (room.getThread(id)?.length ?? 0) > 0)
          );
        },
      }),
      [threadEvents, getRowContent, trustedAccountIds, ignoredUsersSet, revealed, viewerId, room]
    )
  );
  const { forksByPoint } = feature;
  const modelChanges = useModelChangePlan(
    useMemo(
      () => ({
        events: threadEvents,
        getContent: getRowContent,
        trustedAccountIds,
        ignored: ignoredUsersSet,
        viewerId,
        keeps: (id: string) => revealed.has(id) || isHiddenByPluginId(id) || forksByPoint.has(id),
      }),
      [
        threadEvents,
        getRowContent,
        trustedAccountIds,
        ignoredUsersSet,
        viewerId,
        revealed,
        isHiddenByPluginId,
        forksByPoint,
      ]
    )
  );
  const replyCards = useReplyCardPlan(
    room,
    useMemo(
      () => ({
        threadId,
        events: ownThreadEvents,
        viewerId,
        isHidden: (event: MatrixEvent) =>
          isHiddenByPlugin(event) || modelChanges.byMarkerId.has(event.getId() ?? ''),
        revealed,
      }),
      [threadId, ownThreadEvents, viewerId, isHiddenByPlugin, modelChanges, revealed]
    ),
    membershipRevision
  );
  const isHiddenWithoutPastes = useCallback(
    (event: MatrixEvent) =>
      isTimelineRowHidden(event, {
        messageData: { approvalTimeline, voiceTranscripts, replyCards, modelChanges },
        ignoredUsersSet,
        showHiddenEvents: settings.showHiddenEvents,
        isHiddenByPlugin,
      }),
    [
      approvalTimeline,
      voiceTranscripts,
      replyCards,
      modelChanges,
      ignoredUsersSet,
      settings.showHiddenEvents,
      isHiddenByPlugin,
    ]
  );
  const forkStartId = forkPrefix.parent ? ownThreadEvents[0]?.getId() : undefined;
  const pinnedRowIds = useMemo(() => {
    const ids = new Set(revealed);
    if (forkStartId) ids.add(forkStartId);
    if (shownForkPoint) ids.add(shownForkPoint);
    return ids;
  }, [forkStartId, revealed, shownForkPoint]);
  const { pasteAttachments, isHiddenBeforeFolding } = usePasteAttachmentPlan({
    events: threadEvents,
    getContent: getRowContent,
    isHidden: isHiddenWithoutPastes,
    keepFile: pasteFileOwnsRow({
      pinnedIds: pinnedRowIds,
      forksByPoint,
      timelineSetFor: timelineSetForRow,
    }),
  });

  const isTitleRowHidden = useMemo(() => {
    const inlineCardIds = inlineSecretRequestCardIds(secretRequestPlan.byReply);
    return (event: MatrixEvent) =>
      isHiddenBeforeFolding(event) || inlineCardIds.has(event.getId() ?? '');
  }, [isHiddenBeforeFolding, secretRequestPlan.byReply]);
  const threadSummaryTimeline = useThreadSummaryTimeline(threadEvents, {
    history: threadHistory,
    getContent: getRowContent,
    isHidden: isTitleRowHidden,
    routeId: eventId,
    focusId: focusEventId,
  });
  const { isQuietMarkerRow } = feature;
  const isTurnQuietMarker = useCallback(
    (event: MatrixEvent) =>
      isQuietMarkerRow(
        event,
        { threadSummaryTimeline, modelChanges, forkPrefixEventIds },
        rowTimelineSet
      ),
    [forkPrefixEventIds, isQuietMarkerRow, modelChanges, rowTimelineSet, threadSummaryTimeline]
  );
  const isTurnRowSkipped = useCallback(
    (event: MatrixEvent) =>
      !!silentRuns?.breaks.has(event.getId() ?? '') ||
      threadSummaryTimeline.hiddenEventIds.has(event.getId() ?? '') ||
      isHiddenBeforeFolding(event),
    [isHiddenBeforeFolding, silentRuns, threadSummaryTimeline]
  );
  const { jobs: backgroundJobs } = useRoomBackgroundJobs(room);
  const backgroundState = useMemo(
    () => indexThreadBackgroundJobs(backgroundJobs).get(threadId),
    [backgroundJobs, threadId]
  );
  const turnFolds = useThreadTurnFolds({
    room,
    threadId,
    events: threadEvents,
    viewerId,
    getContent: getRowContent,
    timelineSet: rowTimelineSet,
    isSkipped: isTurnRowSkipped,
    isQuietMarker: isTurnQuietMarker,
    pinnedIds: pinnedRowIds,
    backgroundState,
  });
  const timelineAtLiveEnd = isTimelineAtLiveEnd({
    threadId,
    liveTimelineLinked: true,
    rangeAtEnd: true,
    canPaginateThreadFront: threadState.canPaginateThreadFront,
    threadTailLoaded,
  });
  const atLiveEndRef = useLatestRef(timelineAtLiveEnd);
  const itemCount = threadEvents.length + threadLeadingOffset;
  const threadHiddenIds = useMemo(() => {
    const extra = [
      voiceTranscripts.hiddenEventIds,
      pasteAttachments.hiddenEventIds,
      replyCards.hiddenEventIds,
      modelChanges.hiddenEventIds,
      pluginHiddenThreadIds,
      turnFolds.view.hiddenIds,
    ];
    if (secretRequestTimeline.hiddenEventIds.size === 0 && extra.every((s) => s.size === 0)) {
      return approvalTimeline.hiddenEventIds;
    }
    const ids = new Set(approvalTimeline.hiddenEventIds);
    secretRequestTimeline.hiddenEventIds.forEach((id) => {
      if (!turnFolds.view.breaks.has(id)) ids.add(id);
    });
    extra.forEach((set) => set.forEach((id) => ids.add(id)));
    return ids;
  }, [
    approvalTimeline.hiddenEventIds,
    secretRequestTimeline.hiddenEventIds,
    voiceTranscripts.hiddenEventIds,
    pasteAttachments.hiddenEventIds,
    replyCards.hiddenEventIds,
    modelChanges.hiddenEventIds,
    pluginHiddenThreadIds,
    turnFolds.view,
  ]);
  useLayoutEffect(() => {
    if (secretRequestPlan.byReply.size === 0 || drawnSecretRequestIds.size === 0) return;
    const staleCardIds: string[] = [];
    for (const [replyId, calls] of secretRequestPlan.byReply) {
      if (threadHiddenIds.has(replyId) || turnFolds.view.breaks.get(replyId)?.open === false) {
        calls.forEach(({ eventId: id }) => staleCardIds.push(id));
      }
    }
    secretRequestPlan.drawn.reconcile(staleCardIds);
  }, [secretRequestPlan, drawnSecretRequestIds, threadHiddenIds, turnFolds.view.breaks]);

  const [showToolCalls] = useToolCallsShown(room.roomId, threadId);
  const coarsePointer =
    phone || (typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)')?.matches);
  const wrapChars = columnWrapCharsForWidth(scrollElement?.clientWidth || (phone ? 390 : 960));
  const { estimateSize, getItemKey } = useMemo(() => {
    void rowDataRevision; // SDK events and relations can change in place.
    return timelineRowSizing({
      inlinePastesByCaption: pasteAttachments.byCaption,
      threadId,
      compactLayout: env.compactLayout,
      threadEvents,
      hasThreadLoadOlder: showThreadLoadOlder,
      turnFolds: turnFolds.view,
      silentRuns,
      hiddenIds: threadHiddenIds,
      wrapChars,
      coarsePointer,
      getRowTimelineSet: timelineSetForRow,
      showToolCalls,
      longTextCacheOwner: mx,
      urlPreviewCacheOwner: feature.showUrlPreview ? mx : undefined,
      matchMessageLink: feature.matchMessageLink,
    });
  }, [
    coarsePointer,
    env.compactLayout,
    feature.matchMessageLink,
    feature.showUrlPreview,
    mx,
    pasteAttachments.byCaption,
    rowDataRevision,
    timelineSetForRow,
    showThreadLoadOlder,
    showToolCalls,
    silentRuns,
    threadEvents,
    threadHiddenIds,
    threadId,
    turnFolds.view,
    wrapChars,
  ]);
  const list = useTimelineListLedger(scroll, {
    estimateSize,
    getItemKey,
    itemCount,
    latestAtTop: false,
    roomId: room.roomId,
    threadId,
    opensAtLatest,
    pinThreadLeadingItem: showThreadLoadOlder,
    anchorSkipLeading: threadLeadingOffset + (threadEvents[0]?.getId() === threadId ? 1 : 0),
    canLoadOlder: showThreadLoadOlder,
    startAligned: true,
    forceRender: forceLayoutRender,
    readerScrolledRef,
    backController,
    onThreadTakeover: onPrependBegin,
  });
  const { ledger, virtualizer, virtualizerRef, heldLayout, clearHoldOffset, gesturePins } = list;
  cancelThreadScrollRef.current = () => virtualizerRef.current.cancelScroll();
  useThreadApprovalRowMeasurements(
    virtualizer,
    threadEvents,
    threadHiddenIds,
    estimateSize,
    threadLeadingOffset
  );
  useTurnBreakRowMeasurements(
    virtualizer,
    threadEvents,
    turnFolds.view,
    estimateSize,
    threadLeadingOffset
  );

  const { scrollToElement, scrollThreadEventIntoView } = useTimelineRowJumps({
    getScrollElement,
    virtualizerRef,
    threadEventIndexMapRef,
    threadLeadingOffsetRef,
  });
  const cancelThreadBottomSettle = useCallback(
    () => backController.suppressOpenBottomPin(),
    [backController]
  );
  const requestThreadOpenBottomPin = useCallback(
    () => backController.requestOpenBottomPin(scrollToBottomRef),
    [backController, scrollToBottomRef]
  );
  const requestBottomPinAfterEdit = useCallback(() => {
    const element = scrollRef.current;
    if (!atLiveEndRef.current || !element) return;
    // Use fresh DOM geometry (ISSUE-031). Opening pins can still be canceled before commit.
    if (!backController.isOpenBottomPinSuppressed()) {
      if (isScrollNearBottom(element)) requestThreadOpenBottomPin();
    } else if (
      element.scrollHeight - element.scrollTop - element.clientHeight <= 1 &&
      readVirtualizerHoldOffset(virtualizerRef.current) === 0 &&
      canWriteScroll(virtualizerRef.current)
    ) {
      scrollToBottomRef.current.count += 1;
      scrollToBottomRef.current.smooth = false;
    }
  }, [
    atLiveEndRef,
    backController,
    requestThreadOpenBottomPin,
    scrollRef,
    scrollToBottomRef,
    virtualizerRef,
  ]);
  const scrollThreadToEnd = useCallback(
    (smooth = false) => {
      clearHoldOffset();
      virtualizerRef.current.scrollToEnd({ behavior: smooth ? 'smooth' : 'auto' });
    },
    [clearHoldOffset, virtualizerRef]
  );

  const { handleOpenEvent, openRoomEventRoute } = useRoomEventOpenController({
    ...env.filters,
    alive,
    cancelThreadBottomSettle,
    effectiveViewMode: viewMode,
    focusEventInRoom: props.focusEventInRoom,
    mx,
    navigateRoomThread,
    threadTargets: session.targets,
    room,
    scrollRef,
    scrollThreadEventIntoView,
    scrollToBottomRef,
    scrollToElement,
    setFocusItem,
    notifyThreadEventsChanged: session.commands.notifyEventsChanged,
    setTimeline: forceDataRender,
    threadEventIndexMapRef,
    threadId,
  });
  useRoomEventRouteOpenController({
    effectiveViewMode: viewMode,
    entryReturned: props.entryReturned,
    eventId,
    focusEventInRoom: props.focusEventInRoom,
    openRoomEventRoute,
    roomId: room.roomId,
    roomOverviewOrderActive: false,
    threadId,
  });
  useRoomFocusScrollController({
    ...timelineFocusBase(env, room, scroll, list, feature),
    cancelThreadBottomSettle,
    focusItem,
    threadTargets: session.targets,
    pendingThreadOpenTick: session.snapshot.targetRevision,
    scrollThreadToEnd,
    scrollThreadEventIntoView,
    scrollToElement,
    setAtBottom,
    setFocusItem,
    isThreadOpenBottomPinSuppressed: backController.isOpenBottomPinSuppressed,
    requestThreadOpenBottomPin,
    cancelThreadOpenBottomPin: gesturePins.onThreadGesture,
    threadEventIndexMapRef,
    threadEventsLength: threadEvents.length,
    threadId,
    threadInitialRenderMode,
    threadLatestOpenPending: openAtLatest.latestOpenPending,
    threadOpenedAtLatest: openAtLatest.openedAtLatest,
    threadUserScrolled,
    threadTimelineTick: session.snapshot.timelineRevision,
    timelineAtLiveEnd,
  });
  const readerTookOver = useCallback(
    () => readerScrolledRef.current.value || backController.isOpenBottomPinSuppressed(),
    [readerScrolledRef, backController]
  );
  const hideOpeningThreadRows = useThreadOpeningReveal({
    viewKey,
    opensAtLatest: !eventId && !isLocalEchoEventId(threadId),
    rows: threadEvents,
    indexOffset: threadLeadingOffset,
    scrollRef,
    readerTookOver,
    readerScrolled: threadUserScrolled,
    scrollOffset: virtualizer.scrollOffset,
    contentSize: heldLayout.listHeight + heldLayout.heldEndSpacer,
    viewportSize: virtualizer.scrollRect?.height,
    rangeEnd: heldLayout.virtualItems.at(-1)?.index,
  });
  const isReplyAboveRowHidden = useCallback(
    (event: MatrixEvent) =>
      isTurnRowSkipped(event) || secretRequestTimeline.hiddenEventIds.has(event.getId() ?? ''),
    [isTurnRowSkipped, secretRequestTimeline.hiddenEventIds]
  );
  const replyAbove = useThreadReplyAbove({
    viewKey,
    enabled: !hideOpeningThreadRows && !forkAt,
    viewerId,
    scrollElement,
    list,
    events: threadEvents,
    threadId,
    thread: threadState.thread ?? undefined,
    timelineSet: rowTimelineSet,
    indexOffset: threadLeadingOffset,
    isHidden: isReplyAboveRowHidden,
    folds: turnFolds.view,
    onVisibleFinish: (finish) => {
      const { thread } = threadState;
      if (thread) {
        void markThreadFinishAsRead(
          mx,
          thread,
          finish,
          settings.hideActivity,
          threadTailLoaded ? ownThreadEventsRef.current : undefined
        );
      }
    },
  });

  const { handleJumpToLatestTap, handleOpenReply, isViewportAtBottomNow } = useTimelineNavReceipts(
    env,
    room,
    scroll,
    setFocusItem,
    {
      clearHoldOffset,
      eventId: forkAt ? undefined : eventId,
      atBottom,
      atBottomRef,
      atLiveEndRef,
      handleOpenEvent,
      readsMainTimeline: true,
      setAtBottom,
      threadId,
      threadInitialRenderMode,
      threadEvents: readThreadEvents,
      threadTailLoaded,
      timelineAtLiveEnd,
    }
  );

  const { refreshLatest, notifyEventsChanged, readEditResetEpoch, observeLiveTail } =
    session.commands;
  const refreshLatestThreadSlice = useCallback(
    (id: string) => refreshLatest(id, runtime),
    [refreshLatest, runtime]
  );
  useThreadAwareTimelineRefresh({ room, threadId, refreshLatestThreadSlice });
  const getLoadedThreadEvents = useCallback(() => ownThreadEventsRef.current, [ownThreadEventsRef]);
  useThreadGapRecovery({
    engine,
    room,
    threadId,
    append: renderPort.append,
    getLoadedEvents: getLoadedThreadEvents,
    debugTraceId: threadDebugTraceId,
  });
  useThreadEditBackfillController({
    eventId,
    forceTimelineUpdate: forceDataRender,
    mx,
    beginThreadCacheWrite,
    room,
    requestBottomPinAfterEdit,
    notifyThreadEventsChanged: notifyEventsChanged,
    editResetEpoch: session.snapshot.open.editResetEpoch,
    readEditResetEpoch,
    threadEvents: ownThreadEvents,
    threadId,
    threadIdRef,
    threadTailLoaded,
  });
  useThreadSummaryPublishController({
    onStoreThreadSummary,
    room,
    sessionId,
    thread: threadState.thread,
    threadEvents: ownThreadEvents,
    threadId,
  });
  // Live rows. Local-echo transitions can mutate an already mounted event.
  useRoomLiveRenderController({
    ...env.filters,
    atBottomRef,
    atLiveEndRef,
    hideActivity: settings.hideActivity,
    readsMainTimeline: true,
    markLiveExpansionCandidate: feature.markLiveExpansionCandidate,
    mx,
    onStoreThreadSummary,
    room,
    scrollRef,
    scrollToBottomRef,
    setSupplementalThreadEvents: renderPort.append,
    observeLiveTail,
    notifyThreadEventsChanged: notifyEventsChanged,
    setTimeline: forceDataRender,
    threadEventIndexMapRef: ownThreadEventIndexMapRef,
    threadId,
    timelineAtLiveEnd,
  });

  const threadPaginatingBack = threadPagination.isPending('backward');
  const makeFindEntries = useCallback(() => {
    void rowDataRevision;
    void membershipRevision;
    return timelineFindEntries({
      events: threadEvents,
      isSkipped: (event) =>
        isTurnRowSkipped(event) || secretRequestTimeline.hiddenEventIds.has(event.getId() ?? ''),
      isFoldBreak: (event) => silentRuns?.breaks.has(event.getId() ?? '') === true,
      isQuietMarker: isTurnQuietMarker,
      roomFor: (event) =>
        rowEventRoom(
          mx,
          room,
          event,
          forkPrefixThreadId(event, event.getId() ?? '', forkPrefixEventIds)
        ),
      timelineSetFor: timelineSetForRow,
      voiceEchoes: voiceTranscripts.byVoiceId,
      alwaysShowSender: settings.messageLayout === MessageLayout.Compact,
      groupStartIndex: forkPrefix.parent ? threadEventIndexMap.get(forkStartId ?? '') : undefined,
    });
  }, [
    timelineSetForRow,
    forkPrefix.parent,
    forkPrefixEventIds,
    forkStartId,
    isTurnQuietMarker,
    isTurnRowSkipped,
    membershipRevision,
    mx,
    room,
    rowDataRevision,
    secretRequestTimeline,
    silentRuns,
    threadEventIndexMap,
    threadEvents,
    settings.messageLayout,
    voiceTranscripts.byVoiceId,
  ]);
  const find = useTimelineFind({
    scopeKey: `${viewKey}|${forkAt ?? ''}`,
    findEnabled: props.findEnabled,
    paneRef: props.findPaneRef,
    priority: props.findPanePriority ?? 1,
    scrollRef,
    makeEntries: makeFindEntries,
    events: threadEvents,
    timelineSetFor: timelineSetForRow,
    mx,
    encrypted: !!(
      room.hasEncryptionStateEvent?.() ||
      (forkPrefix.parent?.roomId &&
        mx.getRoom(forkPrefix.parent.roomId)?.hasEncryptionStateEvent?.())
    ),
    onDecrypted: forceDataRender,
    onRevealEvent: turnFolds.openForEvent,
    scrollToEvent: (id) => {
      cancelThreadBottomSettle();
      return scrollThreadEventIntoView(id);
    },
    older: {
      auto: !forkAt,
      hasMore: !forkAt && showThreadLoadOlder,
      pending: threadPaginatingBack,
      count: ownThreadEvents.length,
      cursor: threadState.threadBackwardPaginationToken,
      load: threadPagination.paginateBackForFind,
    },
  });
  useThreadAutoPaginateBack({
    scrollElement,
    virtualizerRef,
    threadId,
    paginatingBack: threadPaginatingBack,
    showLoadOlder: showThreadLoadOlder,
    hasUserScrollIntent: threadUserScrolled && !find.open,
    leadingOffset: threadLeadingOffset,
    paginateBack: threadPagination.paginateBack,
  });
  const minimap = useRoomTimelineMinimap({ threadEvents, scrollRef, handleOpenEvent });
  const { paginateBack: paginateThreadBack } = threadPagination;
  const handleLoadOlderThread = useCallback(() => void paginateThreadBack(), [paginateThreadBack]);

  useTimelineLiveEnd({
    ...timelineLiveEndBase(mx, scroll, list),
    roomId: room.roomId,
    surface: threadUserScrolled ? 'thread' : undefined,
    itemCount,
    opensAtLatest: !eventId,
    latestAtTop: false,
    committedView: `${viewKey}|${viewMode}`,
    focusItem,
    isViewportAtBottomNow,
    atLiveEndRef,
  });

  const { parent: forkParent } = forkPrefix;
  const ownStartIndex = threadEventIndexMap.get(forkStartId ?? '');
  const isCrossRoomFork = Boolean(forkParent?.roomId && forkParent.roomId !== room.roomId);
  const forkParentRoomId = forkParent?.roomId ?? room.roomId;
  const forkDivider =
    forkParent && ownStartIndex !== undefined && (ownStartIndex > 0 || isCrossRoomFork)
      ? {
          index: ownStartIndex,
          node: (
            <ThreadForkDivider
              room={room}
              parent={forkParent}
              root={forkPrefix.events.find(
                (e) =>
                  e.getId() === forkParent.threadId &&
                  (e.getRoomId() ?? room.roomId) === forkParentRoomId
              )}
              summaryInfo={isCrossRoomFork ? undefined : summaryMap.get(forkParent.threadId)}
            />
          ),
        }
      : undefined;
  const forkingDivider =
    canComposeDraft && shownForkPoint && forkPointIndex !== undefined
      ? {
          index: forkPointIndex,
          node: (
            <ThreadForkDivider
              room={room}
              parent={{ threadId, eventId: shownForkPoint }}
              summaryInfo={summaryMap.get(threadId)}
              variant="forking"
              targetRoomName={crossRoomForkTarget?.name || crossRoomForkTarget?.roomId}
            />
          ),
        }
      : undefined;

  const messageData = useMemo(
    () => ({
      approvalTimeline,
      threadSummaryTimeline,
      secretRequestTimeline,
      voiceTranscripts,
      pasteAttachments,
      replyCards,
      modelChanges,
      handleOpenReply,
      forkPrefixEventIds,
    }),
    [
      approvalTimeline,
      threadSummaryTimeline,
      secretRequestTimeline,
      voiceTranscripts,
      pasteAttachments,
      replyCards,
      modelChanges,
      handleOpenReply,
      forkPrefixEventIds,
    ]
  );

  return (
    <TimelineViewport
      find={find}
      env={env}
      containerStyle={threadViewStyle}
      justifyContent="Start"
      contentTop={
        <>
          {props.threadHeader && (
            <ThreadTimelineHeader
              gapAbove={props.threadHeaderGapAbove ?? false}
              onResize={ledger.holdThreadBannerResize}
              scrollRef={scrollRef}
            >
              {props.threadHeader}
            </ThreadTimelineHeader>
          )}
          <ThreadLoadingLines
            loadError={session.snapshot.open.loadError}
            loading={threadEvents.length === 0 && threadInitialRenderMode === 'loading'}
          />
        </>
      }
      scroll={scroll}
      list={list}
      hideRows={hideOpeningThreadRows}
      threadCount={threadEvents.length}
      threadConversationCost={threadConversationCost}
      getImageSlides={getImageSlides}
      feature={feature}
      secretRequestPlan={secretRequestPlan}
      minimap={minimap}
      atBottom={atBottom}
      replyAbove={
        replyAbove.shown && (
          <ReplyAboveAction
            kind={replyAbove.shown.kind}
            agent={
              getMemberDisplayName(room, replyAbove.shown.senderId) ?? replyAbove.shown.senderId
            }
            focusFallback={scrollElement}
            onView={() => {
              const replyId = replyAbove.shown?.replyId;
              if (!replyId) return;
              replyAbove.clear();
              void handleOpenEvent(replyId, true, (scrolled) => {
                if (scrolled) focusReplyAboveTarget(scrollElement, replyId);
              });
            }}
            onDismiss={replyAbove.clear}
          />
        )
      }
      onJumpToLatest={handleJumpToLatestTap}
      tiles={{
        threadId,
        threadEvents,
        threadLoadOlderNode: showThreadLoadOlder ? (
          <ThreadLoadOlderLine
            paginatingBack={threadPaginatingBack}
            onLoadOlder={handleLoadOlderThread}
          />
        ) : undefined,
        timelineSet: rowTimelineSet,
        focusItem,
        messageData,
        rowDataRevision,
        isHiddenByPlugin,
        isHiddenByPluginId,
        forkDivider,
        forkingDivider,
        forkDraftPrefixClassName: forkAt ? ForkDraftPrefixRow : undefined,
        turnFolds,
        silentRuns,
      }}
    />
  );
}
