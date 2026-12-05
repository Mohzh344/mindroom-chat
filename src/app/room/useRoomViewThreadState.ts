import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { UNSAFE_LocationContext } from 'react-router-dom';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useRoomNavigate } from '../navigation/useRoomNavigate';
import { createSessionId, getActiveSession } from '../matrix/session/sessions';
import type { ThreadSummaryInfo } from '../matrix/protocol/threadSummary';
import { isIOSStandaloneWebApp, isMobileTouchPlatform, isNativeIOS } from '../native/nativeSso';
import { isInteractiveSwipeActive, SWIPE_PRIORITY } from '../navigation/interactiveSwipe';
import {
  canPlayLiveSlide,
  createLiveBackSwipeScene,
  createLiveForwardSwipeScene,
  getActiveLiveSlideDirection,
  isLiveHandoffActive,
  playLiveSlide,
  registerLiveHistoryBackSlide,
  skipActiveLiveSlide,
  type LiveSlideHandle,
  type LiveThreadBackUnder,
} from '../navigation/phonePageSlide';
import { useSpaceUnderLayer } from '../spaces/spaceUnderLayerContext';
import { useAllThreadsUnderLayer } from '../threads/all/allThreadsUnderLayerContext';
import { useEdgeSwipeBack } from '../navigation/useEdgeSwipeBack';
import { useEdgeSwipeForward } from '../navigation/useEdgeSwipeForward';
import { conversationBehindPanelAtom } from '../navigation/conversationCover';
import { bumpRecentThread } from '../event-store/threads/recentThreads';
import { resolveRecentThreadSummaryText } from '../event-store/threads/recentThreadSummaryUtils';
import { lastExitedThreadAtom } from '../threads/lastExitedThread';
import {
  getRoomThreadExitTargetFromHistoryState,
  withRoomThreadExitTargetState,
} from '../routes/roomNavigateState';
import {
  currentHistoryLocation,
  historyPageOf,
  isSpaceThreadsPage,
  isThreadOverviewPage,
  previousHistoryOrigin,
  RETURN_TO_ROOM_STATE,
  roomFocusEventOf,
  showsRoom,
} from '../routes/historyStack';
import { getCanonicalAliasOrRoomId } from '../matrix/matrix';
import {
  addTagFilter,
  createDefaultRoomThreadFilterState,
  cycleSortMode,
  projectThreadFilterState,
  removeTagFilter,
  type ThreadFilterState,
  type ThreadSortFreezeState,
} from '../event-store/threads/roomThreadOverviewModel';
import { stripCrossRoomFilters } from '../event-store/threads/savedThreadViews';
import type { SavedViewsControls } from '../threads/overview/useSavedViewsFacet';
import { roomThreadFilterAtomFamily } from '../threads/overview/roomThreadFilterState';
import {
  getCompactRoomSectionsAtom,
  type CompactThreadLayout,
} from '../threads/overview/compactRoomSections';
import type { UpdateThreadFilters } from '../threads/overview/threadFilterFacets';
import { useDebouncedThreadSearch } from '../threads/overview/useDebouncedThreadSearch';
import type { RoomViewMode } from '../navigation/roomViewMode';
import { useRoomThreadSummaryState } from '../event-store/threads/useRoomThreadSummaryState';
import { toggleThreadPerson } from '../event-store/threads/threadPeopleFilter';
import { useThreadRootEvent } from '../threads/useThreadRootEvent';
import {
  findThreadRoom,
  isConfirmedMatrixEventId,
  isLocalEchoEventId,
} from '../event-store/threads/threadRouteUtils';
import { loadLatestCachedThreadEvents } from '../event-store/cache/eventRepository';
import { useViewScopedState } from '../timeline/roomTimelineViewScope';
import { useRoomViewMode } from '../navigation/useRoomViewMode';

export type LiveRoomPeekFocus = {
  eventId: string;
  onlyIfUnsaved?: boolean;
};

type UseRoomViewThreadStateOptions = {
  columnsAvailable?: boolean;
  enterLiveForwardPeek?: (threadId: string) => LiveThreadBackUnder | null;
  enterLiveRoomPeek?: (peekFocus?: LiveRoomPeekFocus) => LiveThreadBackUnder | null;
  eventId?: string;
  hasMindroomAgents?: boolean;
  room: Room;
  threadBodySwipeWithin?: RefObject<Element | null>;
  threadId?: string;
};

export type RoomViewThreadState = {
  effectiveThreadId?: string;
  handleAddTag: (tag: string) => void;
  handleShowSnoozed: () => void;
  handleShowIgnored: () => void;
  handleExitThread: () => void;
  handleOpenThread: (threadId: string) => void;
  handleThreadRootDeleted: () => void;
  /** The open thread failed to load in this room (`ThreadView`'s `onThreadLoadError`). */
  handleThreadLoadError: (threadId: string) => void;
  handleRemoveTag: (tag: string) => void;
  handleReset: () => void;
  handleSearchQueryChange: (query: string) => void;
  flushSearch: (query: string, clearFreeText?: boolean) => void;
  handleSortDirectionChange: () => void;
  handleToggleThreadSortFreeze: () => void;
  handleSelectLayout: (layout: CompactThreadLayout) => void;
  handleUpdateFilters: UpdateThreadFilters;
  handleToggleForMe: () => void;
  handleTogglePerson: (userId: string) => void;
  handleRoomMessageSent: (eventId: string) => boolean;
  savedViewsControls: SavedViewsControls;
  searchResetKey: number;
  setThreadSortFreezeState: Dispatch<SetStateAction<ThreadSortFreezeState | null>>;
  storeThreadSummary: ReturnType<typeof useRoomThreadSummaryState>['storeThreadSummary'];
  summaryMap: Map<string, ThreadSummaryInfo>;
  threadFilterState: ThreadFilterState;
  threadSortFreezeState: ThreadSortFreezeState | null;
  /** Compact shows its cards in sections: Needs you, Working, Later and Done. */
  threadSections: boolean;
  /** Wide Compact views transpose workflow sections into collapsible side-by-side columns. */
  threadColumns: boolean;
  /** The open thread is not in this room, and no joined room the client knows holds it. */
  threadNotFound: boolean;
  viewMode: RoomViewMode;
};

// Room filters are shared, but the persisted sort belongs to Compact.
const withCompactSort = (next: ThreadFilterState, stored: ThreadFilterState | null) => ({
  ...next,
  sortBy: stored?.sortBy ?? 'lastReply',
  sortDirection: stored?.sortDirection ?? 'desc',
});

type ThreadSortPair = Pick<ThreadFilterState, 'sortBy' | 'sortDirection'>;

export const useRoomViewThreadState = ({
  columnsAvailable = false,
  enterLiveForwardPeek,
  enterLiveRoomPeek,
  eventId,
  hasMindroomAgents = true,
  room,
  threadBodySwipeWithin,
  threadId,
}: UseRoomViewThreadStateOptions): RoomViewThreadState => {
  const { roomId } = room;
  const t = useTranslation().t;
  const mx = useMatrixClient();
  const userId = mx.getSafeUserId();
  const sessionId = useMemo(() => createSessionId(mx.getHomeserverUrl(), userId), [mx, userId]);
  const {
    navigatePath,
    navigateRoom,
    navigateRoomFocusEvent,
    navigateRoomThread,
    navigateRoomThreadDirect,
  } = useRoomNavigate();

  const { viewMode: effectiveViewMode } = useRoomViewMode(roomId, hasMindroomAgents);
  const threadFilterAtom = useMemo(
    () => roomThreadFilterAtomFamily(userId, roomId),
    [roomId, userId]
  );
  const [storedThreadFilterState, setThreadFilterState] = useAtom(threadFilterAtom);
  const defaultFilters = useMemo(
    () =>
      createDefaultRoomThreadFilterState(effectiveViewMode === 'compact' ? 'compact' : 'threads'),
    [effectiveViewMode]
  );
  const [threadsSortOverride, setThreadsSortOverride] = useViewScopedState<ThreadSortPair | null>(
    `${roomId}||${effectiveViewMode}`,
    () => null
  );
  const baseThreadFilterState = storedThreadFilterState ?? defaultFilters;
  const effectiveThreadFilterState = useMemo(() => {
    const { sortBy, sortDirection } = threadsSortOverride ?? defaultFilters;
    const state =
      effectiveViewMode === 'threaded'
        ? { ...baseThreadFilterState, sortBy, sortDirection }
        : baseThreadFilterState;
    return stripCrossRoomFilters(
      projectThreadFilterState(state, hasMindroomAgents),
      hasMindroomAgents
    );
  }, [
    baseThreadFilterState,
    defaultFilters,
    effectiveViewMode,
    hasMindroomAgents,
    threadsSortOverride,
  ]);
  const [compactSections, updateCompactSections] = useAtom(
    useMemo(() => getCompactRoomSectionsAtom(userId), [userId])
  );
  // Only agent rooms have the workflow buckets; a room without agents keeps its cards' sort.
  const threadSections = effectiveViewMode === 'compact' && hasMindroomAgents && compactSections.on;
  const threadColumns = threadSections && columnsAvailable && compactSections.columns;
  const lastExitedThread = useAtomValue(lastExitedThreadAtom);
  const setLastExitedThread = useSetAtom(lastExitedThreadAtom);
  const [threadSortFreezeState, setThreadSortFreezeState] = useState<ThreadSortFreezeState | null>(
    null
  );
  const effectiveThreadSortFreezeState = !threadSections ? threadSortFreezeState : null;
  const { summaryMap, storeThreadSummary } = useRoomThreadSummaryState({
    roomId,
    sessionId,
  });
  const threadRootId = useThreadRootEvent(room, threadId);
  const effectiveThreadId = threadRootId ?? threadId;
  const resolvedThreadRootEvent = effectiveThreadId
    ? (room.getThread(effectiveThreadId)?.rootEvent ?? room.findEventById(effectiveThreadId))
    : undefined;
  const threadSummaryInfo = effectiveThreadId ? summaryMap.get(effectiveThreadId) : undefined;
  const recentThreadSummaryText = useMemo(
    () =>
      effectiveThreadId
        ? resolveRecentThreadSummaryText({
            room,
            threadRootId: effectiveThreadId,
            rootEvent: resolvedThreadRootEvent,
            summaryInfo: threadSummaryInfo,
            t,
          })
        : undefined,
    [effectiveThreadId, resolvedThreadRootEvent, room, t, threadSummaryInfo]
  );

  // Leaving a thread leads to its room, except when opened from an All Threads overview, where it
  // returns with the overview's selection intact. Opened from the room or an overview, it steps
  // back to that entry (on native iOS and in the iOS home screen app, the origin
  // path replaces the thread instead); from anywhere else (Activity, search, another room's link),
  // `toRoom` puts the room in the thread's place, so the browser's back still returns to where the
  // thread was opened from.
  const location = useContext(UNSAFE_LocationContext)?.location;
  const locationKey = location?.key;
  const locationState: unknown = location?.state;

  const resolveThreadExit = useCallback(() => {
    if (!effectiveThreadId) return { returnsToRoom: false, returnsToSpaceThreads: false };
    const browserHistoryState: unknown =
      typeof window !== 'undefined' ? (window as Partial<Window>).history?.state : undefined;
    const historyExitTarget =
      (locationKey !== undefined || locationState !== undefined
        ? getRoomThreadExitTargetFromHistoryState({ key: locationKey, usr: locationState })
        : undefined) ?? getRoomThreadExitTargetFromHistoryState(browserHistoryState);
    // Another account's way back, reached by a browser back step after a switch, leads to its
    // own pages.
    const recordedBy = historyExitTarget?.sessionId;
    const activeSessionId = getActiveSession()?.sessionId ?? sessionId;
    const exitTarget =
      historyExitTarget?.roomId === roomId &&
      (historyExitTarget.threadId === effectiveThreadId ||
        historyExitTarget.threadId === threadId) &&
      (recordedBy === undefined || recordedBy === activeSessionId)
        ? historyExitTarget
        : undefined;
    const addresses = [roomId, getCanonicalAliasOrRoomId(mx, roomId)];
    const threadIds = [threadId, effectiveThreadId].filter((id): id is string => !!id);
    // The page the thread was opened from, when the app has shown it; a redirect to the thread
    // may have replaced the entry that recorded it. Before the history recorder's passive effect
    // records a newly mounted thread, fall back to the exit target recorded on the location.
    const currentEntry = currentHistoryLocation();
    const origin =
      currentEntry && showsRoom(currentEntry, addresses, threadIds)
        ? previousHistoryOrigin((page) => !showsRoom(page, addresses, threadIds))
        : undefined;
    const originPath = origin?.path ?? exitTarget?.exitPath;
    if (!originPath) {
      return {
        exitTarget,
        origin,
        returnsToRoom: false,
        returnsToOverview: false,
        returnsToSpaceThreads: false,
      };
    }
    const originPage = historyPageOf(originPath);
    const returnsToRoom = showsRoom(originPage, addresses, ['']);
    const originFocusEventId = returnsToRoom ? roomFocusEventOf(originPage) : undefined;
    const openedForOrigin = origin
      ? origin.returnToOrigin === true
      : exitTarget?.returnToOrigin === true;
    const returnsToOverview = openedForOrigin && isThreadOverviewPage(originPage);
    const returnsToSpaceThreads = returnsToOverview && isSpaceThreadsPage(originPage);
    return {
      exitTarget,
      origin,
      originFocusEventId,
      originPath,
      returnsToRoom,
      returnsToOverview,
      returnsToSpaceThreads,
    };
  }, [effectiveThreadId, locationKey, locationState, mx, roomId, sessionId, threadId]);

  const leaveThread = useCallback(
    (toRoom: () => void) => {
      const { exitTarget, origin, originPath, returnsToRoom, returnsToOverview } =
        resolveThreadExit();
      // The room itself (with no thread open in it) or the All Threads overview that opened it.
      if (!originPath || (!returnsToRoom && !returnsToOverview)) {
        toRoom();
        return;
      }
      const historyBack =
        (exitTarget?.useHistoryBack ?? !isNativeIOS()) && !isIOSStandaloneWebApp();
      if (!historyBack) {
        navigatePath(originPath, {
          replace: true,
          ...(returnsToRoom ? { state: RETURN_TO_ROOM_STATE } : {}),
        });
      } else if (!origin || origin.steps === 1) window.history.back();
      else window.history.go(-origin.steps);
    },
    [navigatePath, resolveThreadExit]
  );

  const spaceUnderLayer = useSpaceUnderLayer();
  const spaceUnderLayerRef = useLatestRef(spaceUnderLayer);
  const allThreadsUnderLayerRef = useLatestRef(useAllThreadsUnderLayer());
  const enterLiveRoomPeekRef = useLatestRef(enterLiveRoomPeek);
  const enterLiveForwardPeekRef = useLatestRef(enterLiveForwardPeek);
  const activeBackSlideRef = useRef<LiveSlideHandle | null>(null);

  const commitExitThread = useCallback(() => {
    if (!effectiveThreadId) return;
    setLastExitedThread({ roomId, threadId: effectiveThreadId });
    leaveThread(() => navigateRoomFocusEvent(roomId, effectiveThreadId, { replace: true }));
  }, [effectiveThreadId, leaveThread, navigateRoomFocusEvent, roomId, setLastExitedThread]);

  // Cancel any in-flight Back slide if the route/thread changes externally before commit.
  useEffect(
    () => () => {
      const pending = activeBackSlideRef.current;
      if (!pending) return;
      activeBackSlideRef.current = null;
      pending.skip(false);
    },
    [effectiveThreadId, locationKey, roomId]
  );

  const resolveBackUnder = useCallback((): LiveThreadBackUnder | null => {
    if (!effectiveThreadId) return null;
    const { originFocusEventId, returnsToRoom, returnsToOverview, returnsToSpaceThreads } =
      resolveThreadExit();
    if (returnsToSpaceThreads) {
      return spaceUnderLayerRef.current?.enterLiveSpaceThreadsPeek() ?? null;
    }
    if (returnsToOverview) {
      return allThreadsUnderLayerRef.current?.enterLiveAllThreadsPeek() ?? null;
    }
    const peekFocus: LiveRoomPeekFocus | undefined = !returnsToRoom
      ? { eventId: effectiveThreadId }
      : originFocusEventId
        ? { eventId: originFocusEventId, onlyIfUnsaved: true }
        : undefined;
    return enterLiveRoomPeekRef.current?.(peekFocus) ?? null;
  }, [
    allThreadsUnderLayerRef,
    effectiveThreadId,
    enterLiveRoomPeekRef,
    resolveThreadExit,
    spaceUnderLayerRef,
  ]);

  const startAnimatedBack = useCallback(
    (onCommit: () => void): boolean => {
      if (!effectiveThreadId) return false;
      // Ignore duplicate Back taps while a swipe, Back slide or commit handoff is in progress.
      if (
        isInteractiveSwipeActive(true) ||
        getActiveLiveSlideDirection() === 'back' ||
        isLiveHandoffActive()
      ) {
        return true;
      }
      // Do not silently drop Back when a forward push slide is mid-flight: finish it and proceed.
      if (getActiveLiveSlideDirection() === 'forward') skipActiveLiveSlide();
      if (!canPlayLiveSlide()) return false;
      const live = resolveBackUnder();
      if (!live) return false;
      const handle = playLiveSlide({
        direction: 'back',
        ...live,
        onCommit: () => {
          activeBackSlideRef.current = null;
          onCommit();
        },
      });
      activeBackSlideRef.current = handle;
      void handle.finished.finally(() => {
        if (activeBackSlideRef.current === handle) activeBackSlideRef.current = null;
      });
      return true;
    },
    [effectiveThreadId, resolveBackUnder]
  );

  const handleExitThread = useCallback(() => {
    if (!effectiveThreadId) return;
    if (startAnimatedBack(commitExitThread)) return;
    commitExitThread();
  }, [commitExitThread, effectiveThreadId, startAnimatedBack]);

  // A deleted unsent root no longer exists, so swipe-forward must not reopen it and the
  // room must not try to focus it.
  const handleThreadRootDeleted = useCallback(
    () => leaveThread(() => navigateRoom(roomId, undefined, { replace: true })),
    [leaveThread, navigateRoom, roomId]
  );

  // An event is its room's, so a thread whose event another joined room holds is that room's:
  // a thread that does not load here opens there, in place of this address. A thread no joined
  // room holds and of which this room's event cache holds nothing either shows as not found until
  // it is left; one the cache holds rows of stays, as its rows still show.
  const [missingThreadId, setMissingThreadId] = useViewScopedState<string | undefined>(
    `${roomId}|${effectiveThreadId ?? ''}`,
    () => undefined
  );
  const threadNotFound = !!effectiveThreadId && missingThreadId === effectiveThreadId;
  const handleThreadLoadError = useCallback(
    (failedThreadId: string) => {
      const threadRoom = findThreadRoom(mx.getRooms(), failedThreadId);
      if (threadRoom) {
        navigateRoomThreadDirect(threadRoom.roomId, failedThreadId, eventId, { replace: true });
        return;
      }
      loadLatestCachedThreadEvents(sessionId, roomId, failedThreadId, 1)
        .then((page) => {
          if (!page.rootEvent && page.events.length === 0) setMissingThreadId(failedThreadId);
        })
        .catch(() => setMissingThreadId(failedThreadId));
    },
    [eventId, mx, navigateRoomThreadDirect, roomId, sessionId, setMissingThreadId]
  );

  const handleOpenThread = useCallback(
    (openedThreadId: string) => navigateRoomThread(roomId, openedThreadId),
    [navigateRoomThread, roomId]
  );

  const handleSwipeForwardToThread = useCallback(() => {
    if (effectiveViewMode === 'classic') return;
    if (threadId) return;
    if (!lastExitedThread || lastExitedThread.roomId !== roomId) return;

    const targetThreadId = lastExitedThread.threadId;
    navigateRoomThread(roomId, targetThreadId);
    setLastExitedThread(null);
  }, [
    effectiveViewMode,
    lastExitedThread,
    navigateRoomThread,
    roomId,
    setLastExitedThread,
    threadId,
  ]);

  const beginThreadBackSwipe = useCallback(
    ({ dirSign }: { dirSign: 1 | -1 }) => {
      if (!effectiveThreadId) return null;
      return createLiveBackSwipeScene({
        dirSign,
        onCommit: commitExitThread,
        enterLiveUnder: resolveBackUnder,
      });
    },
    [commitExitThread, effectiveThreadId, resolveBackUnder]
  );

  const beginThreadForwardSwipe = useCallback(
    ({ dirSign }: { dirSign: 1 | -1 }) => {
      if (!lastExitedThread || lastExitedThread.roomId !== roomId) return null;
      const targetThreadId = lastExitedThread.threadId;
      return createLiveForwardSwipeScene({
        dirSign,
        onCommit: handleSwipeForwardToThread,
        enterLiveOver: () => enterLiveForwardPeekRef.current?.(targetThreadId) ?? null,
      });
    },
    [enterLiveForwardPeekRef, handleSwipeForwardToThread, lastExitedThread, roomId]
  );

  // A side panel in the conversation's place leaves the swipes to the page.
  const behindPanel = useAtomValue(conversationBehindPanelAtom);
  const swipes = effectiveViewMode !== 'classic' && !behindPanel;
  useEdgeSwipeBack(handleExitThread, swipes && !!threadId, {
    allowBodyStart: !!threadBodySwipeWithin && isMobileTouchPlatform(),
    bodyWithin: threadBodySwipeWithin,
    priority: SWIPE_PRIORITY.PAGE,
    begin: beginThreadBackSwipe,
  });
  useEdgeSwipeForward(
    handleSwipeForwardToThread,
    swipes && !threadId && lastExitedThread?.roomId === roomId,
    {
      priority: SWIPE_PRIORITY.PAGE,
      begin: beginThreadForwardSwipe,
    }
  );

  // Android hardware Back: when a single `window.history.back()` exits this filling phone thread
  // to its live room or overview under-layer, slide out first and preserve exact
  // `window.history.back()` (never substituting `leaveThread()`).
  useEffect(() => {
    if (!swipes || !effectiveThreadId) return undefined;
    return registerLiveHistoryBackSlide(() => {
      const { origin, returnsToRoom, returnsToOverview } = resolveThreadExit();
      if ((!returnsToRoom && !returnsToOverview) || (origin && origin.steps !== 1)) {
        return false;
      }
      return startAnimatedBack(() => window.history.back());
    });
  }, [effectiveThreadId, resolveThreadExit, startAnimatedBack, swipes]);

  const searchContext = useLatestRef({ defaultFilters, effectiveViewMode, hasMindroomAgents });
  const commitFilter = useCallback<UpdateThreadFilters>(
    (update) =>
      setThreadFilterState((stored) => {
        const context = searchContext.current;
        const next = update(stored ?? context.defaultFilters);
        return context.effectiveViewMode === 'compact' ? next : withCompactSort(next, stored);
      }),
    [searchContext, setThreadFilterState]
  );
  // Agent controls can become available while a query is pending.
  const readAgentAvailability = useCallback(
    () => searchContext.current.hasMindroomAgents,
    [searchContext]
  );
  const {
    update: handleUpdateFilters,
    search: handleSearchQueryChange,
    flush: flushSearch,
    clear: clearPendingSearch,
    read: readPendingSearch,
  } = useDebouncedThreadSearch(commitFilter, readAgentAvailability, {
    crossRoom: false,
    delayMs: 300,
  });

  const handleToggleForMe = useCallback(() => {
    handleUpdateFilters((base) => ({ ...base, forMe: !base.forMe }));
  }, [handleUpdateFilters]);

  // The People filter: checks or unchecks one person.
  const handleTogglePerson = useCallback(
    (userId: string) => {
      handleUpdateFilters((base) => ({ ...base, people: toggleThreadPerson(base.people, userId) }));
    },
    [handleUpdateFilters]
  );

  const handleSortDirectionChange = useCallback(() => {
    if (effectiveViewMode === 'threaded') {
      setThreadsSortOverride((override) => cycleSortMode(override ?? defaultFilters));
      return;
    }
    handleUpdateFilters((base) => ({ ...base, ...cycleSortMode(base) }));
  }, [defaultFilters, effectiveViewMode, handleUpdateFilters, setThreadsSortOverride]);

  const handleToggleThreadSortFreeze = useCallback(() => {
    setThreadSortFreezeState((currentState) =>
      currentState
        ? null
        : {
            controlSignature: null,
            orderedRootIds: [],
          }
    );
  }, []);

  const handleSelectLayout = useCallback(
    (layout: CompactThreadLayout) => {
      updateCompactSections({ type: 'SET_LAYOUT', layout });
    },
    [updateCompactSections]
  );

  const [searchResetKey, setSearchResetKey] = useState(0);
  const replaceFilters = useCallback(
    (state: ThreadFilterState, { keepUnset = false } = {}) => {
      clearPendingSearch();
      // An identical committed state still replaces whatever was typed into the draft.
      setSearchResetKey((key) => key + 1);
      setThreadFilterState((stored) => {
        if (effectiveViewMode === 'compact') return state;
        return keepUnset && stored === null ? null : withCompactSort(state, stored);
      });
    },
    [clearPendingSearch, effectiveViewMode, setThreadFilterState]
  );
  const handleReset = useCallback(() => {
    if (effectiveViewMode !== 'compact') setThreadsSortOverride(null);
    replaceFilters(defaultFilters, { keepUnset: true });
  }, [defaultFilters, effectiveViewMode, replaceFilters, setThreadsSortOverride]);

  const handleAddTag = useCallback(
    (tag: string) => {
      handleUpdateFilters((base) => addTagFilter(base, tag));
    },
    [handleUpdateFilters]
  );

  const handleRemoveTag = useCallback(
    (tag: string) => {
      handleUpdateFilters((base) => removeTagFilter(base, tag));
    },
    [handleUpdateFilters]
  );

  const handleShowSnoozed = useCallback(() => {
    handleUpdateFilters((base) => ({ ...base, snoozed: 'any' }));
  }, [handleUpdateFilters]);

  const handleShowIgnored = useCallback(() => {
    handleUpdateFilters((base) => ({ ...base, ignored: 'any' }));
  }, [handleUpdateFilters]);

  const handleRoomMessageSent = useCallback(
    (sentEventId: string): boolean => {
      if (effectiveViewMode !== 'compact' || threadId || effectiveThreadId) return false;
      if (!isConfirmedMatrixEventId(sentEventId) && !isLocalEchoEventId(sentEventId)) return false;

      navigateRoomThread(roomId, sentEventId);
      return true;
    },
    [effectiveThreadId, effectiveViewMode, navigateRoomThread, roomId, threadId]
  );

  useEffect(() => {
    setThreadSortFreezeState(null);
  }, [effectiveViewMode, roomId]);

  // A thread that opens ends the record of the one left before it. Only as it opens: leaving
  // records the thread while its address still names it, until the browser has stepped back.
  useEffect(() => {
    if (threadId) setLastExitedThread(null);
  }, [setLastExitedThread, threadId]);
  useEffect(() => {
    if (lastExitedThread && lastExitedThread.roomId !== roomId) {
      setLastExitedThread(null);
    }
  }, [lastExitedThread, roomId, setLastExitedThread]);

  useEffect(() => () => setLastExitedThread(null), [setLastExitedThread]);

  useEffect(() => {
    if (effectiveThreadFilterState.sortBy === 'natural') {
      setThreadSortFreezeState(null);
    }
  }, [effectiveThreadFilterState.sortBy]);

  useEffect(() => {
    if (!threadId || !effectiveThreadId || threadId === effectiveThreadId) return;

    const historyState: unknown = window.history.state;
    const locationExitTarget = getRoomThreadExitTargetFromHistoryState({
      key: locationKey,
      usr: locationState,
    });
    const historyExitTarget =
      locationExitTarget ?? getRoomThreadExitTargetFromHistoryState(historyState);
    let replacementState: Record<string, unknown> | undefined;
    if (historyExitTarget?.roomId === roomId && historyExitTarget.threadId === threadId) {
      const historyUserState =
        typeof historyState === 'object' && historyState !== null && 'usr' in historyState
          ? historyState.usr
          : undefined;
      replacementState = withRoomThreadExitTargetState(locationState ?? historyUserState, {
        ...historyExitTarget,
        threadId: effectiveThreadId,
      });
    }

    navigateRoomThread(roomId, effectiveThreadId, eventId, {
      replace: true,
      ...(replacementState !== undefined ? { state: replacementState } : {}),
    });
  }, [
    effectiveThreadId,
    eventId,
    locationKey,
    locationState,
    navigateRoomThread,
    roomId,
    threadId,
  ]);

  useEffect(() => {
    if (effectiveViewMode === 'classic' || !isConfirmedMatrixEventId(effectiveThreadId)) return;
    // An address that pairs the room with another room's thread leaves no entry.
    const threadRoom = findThreadRoom(mx.getRooms(), effectiveThreadId);
    if (threadRoom && threadRoom.roomId !== roomId) return;

    bumpRecentThread(roomId, effectiveThreadId, undefined, recentThreadSummaryText);
  }, [effectiveThreadId, effectiveViewMode, mx, recentThreadSummaryText, roomId]);

  return {
    effectiveThreadId,
    handleAddTag,
    handleShowSnoozed,
    handleShowIgnored,
    handleExitThread,
    handleOpenThread,
    handleThreadRootDeleted,
    handleThreadLoadError,
    handleRemoveTag,
    handleReset,
    handleSearchQueryChange,
    flushSearch,
    handleSortDirectionChange,
    handleToggleThreadSortFreeze,
    handleSelectLayout,
    handleUpdateFilters,
    handleToggleForMe,
    handleTogglePerson,
    handleRoomMessageSent,
    savedViewsControls: {
      onApplyView: (state) => {
        setThreadSortFreezeState(null);
        if (effectiveViewMode === 'threaded') {
          const { sortBy, sortDirection } = state;
          setThreadsSortOverride(
            sortBy === 'natural' && sortDirection === 'desc' ? null : { sortBy, sortDirection }
          );
        }
        replaceFilters(state);
      },
      getCurrentViewState: () => readPendingSearch(effectiveThreadFilterState),
    },
    searchResetKey,
    setThreadSortFreezeState,
    storeThreadSummary,
    summaryMap,
    threadFilterState: effectiveThreadFilterState,
    threadSortFreezeState: effectiveThreadSortFreezeState,
    threadSections,
    threadColumns,
    threadNotFound,
    viewMode: effectiveViewMode,
  };
};
