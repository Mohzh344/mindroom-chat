import { useRoomActiveRuns } from '../../matrix/hooks/useRoomActiveRuns';
import { useRoomBackgroundJobs } from '../../matrix/hooks/useRoomBackgroundJobs';
import {
  indexThreadBackgroundJobs,
  type ThreadBackgroundState,
} from '../../matrix/protocol/threadBackgroundJobs';
import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { usePanePaused } from '../../lib/hooks/usePaneCollapsed';
import type { EventTimeline, MatrixClient, MatrixEvent, Room, Thread } from 'matrix-js-sdk';
import { buildThreadSummaryMap, type ThreadSummaryInfo } from '../../matrix/protocol/threadSummary';
import { getRoomEventThreadOpenTarget } from '../../routes/roomDeepLink';
import {
  buildRoomSurfaceEventEntries,
  getLinkedTimelineEvents,
  isRenderableEvent,
  isVisibleThreadRootEvent,
  type TimelineEventEntry,
} from '../../event-store/timeline/roomTimelineEvents';
import {
  createThreadSortControlSignature,
  collectAvailableRoomTags,
  effectiveIgnoredFilter,
  isRoomThreadOverviewActive,
  type StatusCounts,
  type ThreadFilterState,
  type ThreadSortFreezeState,
  type VisibleThreadRootData,
} from '../../event-store/threads/roomThreadOverviewModel';
import type { RoomViewMode } from '../../navigation/roomViewMode';
import {
  computeThreadRecordStatusCounts,
  countIgnoredThreadRecords,
  getThreadRecordActivityTs,
  computeThreadRecordTagCounts,
  resolveThreadRecordOverviewRootIds,
} from '../../event-store/threads/threadRecordOverview';
import {
  useThreadOverviewCacheHydration,
  useThreadOverviewRelationUpdates,
  type FetchedRelationOverviewUpdateOptions,
} from './threadOverviewCacheHydration';
import { createThreadForMeMatcher } from '../../event-store/threads/threadInvolvement';
import type { ThreadRecord } from '../../event-store/threads/types';
import type { ThreadRecordChanges } from '../../event-store/threads/threadRecord';
import type { ThreadSummaryWriter } from '../../event-store/threads/threadSummaryState';
import {
  buildVisibleThreadParticipantMap,
  buildVisibleThreadReplyCountMap,
} from '../../event-store/threads/threadUtils';
import {
  DIRECT_ROOM_TIMELINE_FILTER_STATE,
  THREAD_OVERVIEW_METADATA_CACHE_LIMIT,
} from '../../event-store/timeline/roomTimelineViewState';
import {
  buildCompactThreadRootData,
  buildCompactZeroReplyRootData,
  getCompactThreadRootPreviewInfo,
  listedThreadRoots,
  mergeCompactThreadRootData,
} from '../../event-store/threads/compactThreadRootData';
import { useScheduledTaskEvents } from '../../schedules/useScheduledTaskEvents';
import { useForceUpdate } from '../../lib/hooks/useForceUpdate';
import { useWorkflowDeadline } from '../cross-room/useWorkflowDeadline';
import { usePinnedEventIds } from '../../event-store/threads/useThreadPinning';
import { usePinnedThreadEvents } from '../usePinnedThreadEvents';
import { mergeThreadWriterIds, useThreadWriters } from '../../event-store/threads/threadWriters';
import { useRoomThreadList } from './useRoomThreadList';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { useRoomStandaloneRoots } from './useRoomStandaloneRoots';
import type { RoomOverviewReuse } from './roomOverviewReuse';
import {
  buildRoomThreadSchedules,
  type ThreadScheduledStatus,
} from '../../event-store/threads/threadScheduledStatus';
import {
  mergeCompactThreadRootBodyMaps,
  useThreadOverviewCachedMetadata,
} from './threadOverviewCacheMetadata';
import { buildThreadIndexRecordMaps, type ThreadIndexRecordMaps } from './threadIndexRecords';
import { isDeepTraceRecording, measureDeepTracePhase } from '../../diagnostics/deepTrace';
import { useThreadTimeNow } from './useThreadTimeNow';
import { useRoomTriggers } from '../../triggers/useRoomTriggers';
import { useRoomWorkflowOverlay } from '../cross-room/useRoomWorkflowOverlay';
import {
  useRoomIgnoredThreads,
  type IgnoredThreadEntry,
} from '../../preferences/roamingIgnoredThreads';

type ThreadResolutionLike = {
  isResolved: boolean;
  tags: Record<string, unknown> | null;
};

type ThreadIndexOrdering = {
  filteredIds: string[];
  liveOrderedIds: string[];
  displayOrderedIds: string[];
};

const EMPTY_RECORD_MAPS: ThreadIndexRecordMaps = {
  normalThreadRecordMap: new Map(),
  compactThreadRecordMap: new Map(),
};
const EMPTY_ROOT_DATA = {
  ids: [] as string[],
  indexMap: new Map<string, number>(),
  bodyMap: new Map<string, string>(),
  sourceTsMap: new Map<string, number>(),
};
type WarmThreadIndexEntry = {
  room: Room;
  key: string;
  freeze: ThreadSortFreezeState | null;
  ignored: Set<string>;
  roomIgnored: Readonly<Record<string, IgnoredThreadEntry>>;
  result: Omit<
    UseThreadIndexResult,
    | 'standaloneRoots'
    | 'threadListLoading'
    | 'threadListReady'
    | 'threadListSettled'
    | 'pinnedEventIds'
    | 'triggersReady'
    | 'triggersFetching'
    | 'refreshRoomThreadList'
    | 'applyThreadOverviewRelationEvents'
  >;
};
let lastWarmThreadIndex: WarmThreadIndexEntry | null = null;
const sameSet = (a: Set<string>, b: Set<string>) =>
  a === b || (a.size === b.size && [...a].every((id) => b.has(id)));

const EMPTY_ORDERING: ThreadIndexOrdering = {
  filteredIds: [],
  liveOrderedIds: [],
  displayOrderedIds: [],
};

export type ThreadIndexSnapshot = {
  showCompactRoomView: boolean;
  normalThreadRecordMap: Map<string, ThreadRecord>;
  compactThreadRecordMap: Map<string, ThreadRecord>;
  threadRecordMap: Map<string, ThreadRecord>;
  normalOverviewOrdering: ThreadIndexOrdering;
  compactOverviewOrdering: ThreadIndexOrdering;
  focusedRoomOverviewBypass: boolean;
  effectiveThreadFilterState: ThreadFilterState;
  roomThreadFilterActive: boolean;
  roomOverviewOrderActive: boolean;
  activeLiveOverviewThreadRootIds: string[];
  overviewThreadRootIds: string[];
  statusCounts: StatusCounts;
  ignoredCount: number;
  totalThreadCount: number;
  tagCounts: Record<string, number>;
  searchQuery: string;
  threadSortControlSignature: string;
};

export type UseThreadIndexResult = ThreadIndexSnapshot & {
  roomSurfaceEventEntries: TimelineEventEntry[];
  visibleThreadRootData: VisibleThreadRootData;
  compactThreadRootData: VisibleThreadRootData;
  standaloneRoots: ReturnType<typeof useRoomStandaloneRoots>;
  threadReplyCountMap: Map<string, number>;
  threadParticipantMap: Map<string, string[]>;
  threadSummaryInfoMap: Map<string, ThreadSummaryInfo>;
  scheduledStatusMap: Map<string, ThreadScheduledStatus>;
  availableRoomTags: string[];
  roomThreadListThreads: Thread[];
  /** Cleanup's list prerequisite: no server list is used, or every page loaded successfully. */
  threadListReady: boolean;
  /**
   * The room's thread list is on, loaded, and not loading again, so its counts change by new
   * events from here on, not page by page. False while the list is off (Threads view, natural
   * order, no filter), whose counts grow as history loads, including the render that turns it off,
   * which still reads the list's last load.
   */
  threadListSettled: boolean;
  threadListLoading: boolean;
  refreshRoomThreadList: () => Promise<void>;
  applyThreadOverviewRelationEvents: (options: FetchedRelationOverviewUpdateOptions) => void;
  /** The time the list was filtered at, renewed when a snooze ends (Compact's sections use it). */
  snoozeNow: number;
  /** Each thread's live background jobs and approvals, as the jobs bar lists them. */
  threadBackgroundStates: ReadonlyMap<string, ThreadBackgroundState>;
  pinnedEventIds: readonly string[];
  /** Whether room triggers have loaded, or the room is unjoined or has no MindRoom server. */
  triggersReady: boolean;
  /** Whether the applicable trigger query is in flight, even if cached rows can still be shown. */
  triggersFetching: boolean;
};

export type ResolveThreadIndexSnapshotOptions = {
  room: Room;
  isAgentDm?: boolean;
  pinnedThreadRootIds?: string[];
  threadId: string | undefined;
  compactViewRequested: boolean;
  visibleThreadRootIds: string[];
  compactThreadRootIds: string[];
  compactThreadRootEventMap?: ReadonlyMap<string, MatrixEvent>;
  normalThreadRecordMap: Map<string, ThreadRecord>;
  compactThreadRecordMap: Map<string, ThreadRecord>;
  threadFilterState: ThreadFilterState;
  fallbackThreadFilterState: ThreadFilterState;
  threadSortFreezeState: ThreadSortFreezeState | null;
  threadSortControlSignature: string;
  focusedRoomOverviewRequested: boolean;
  focusedRoomOverviewRootId: string | undefined;
  /** The clock the snoozed filter reads. */
  now?: number;
};

/**
 * The overview's rows (`entries`) and before them the roots of the room's listed threads they lack
 * that `isShown` takes: older than the loaded history, so first, oldest first.
 */
export const withListedThreadRoots = (
  entries: TimelineEventEntry[],
  room: Room,
  threads: Thread[],
  isShown: (rootEvent: MatrixEvent) => boolean
): TimelineEventEntry[] => {
  const known = new Set(entries.map(({ event }) => event.getId() ?? ''));
  const listed = listedThreadRoots(room, threads, known)
    .flatMap(({ rootEvent }) => (rootEvent && isShown(rootEvent) ? [rootEvent] : []))
    .sort((a, b) => a.getTs() - b.getTs());
  return [
    ...listed.map((event, index) => ({ event, absoluteIndex: index - listed.length })),
    ...entries,
  ];
};

/** New pages add older roots without renumbering the roots already shown. */
export const withStandaloneThreadRoots = (
  entries: TimelineEventEntry[],
  room: Room,
  pins: readonly MatrixEvent[],
  roots: readonly MatrixEvent[],
  isShown: (event: MatrixEvent) => boolean
): TimelineEventEntry[] => {
  const seen = new Set(entries.map(({ event }) => event.getId()));
  const detached: TimelineEventEntry[] = [];
  [...pins, ...roots].forEach((root, rank) => {
    const id = root.getId();
    if (!id || seen.has(id) || isKnownRedactedEventId(room, id)) return;
    seen.add(id);
    const event = room.findEventById(id) ?? root;
    if (isShown(event)) detached.push({ event, absoluteIndex: -(rank + 1) });
  });
  return [...detached, ...entries];
};

export const buildThreadRootEventMap = (
  roomSurfaceEventEntries: TimelineEventEntry[],
  indexMap: ReadonlyMap<string, number>
): Map<string, MatrixEvent> => {
  const eventMap = new Map<string, MatrixEvent>();
  roomSurfaceEventEntries.forEach(({ event }) => {
    const eventId = event.getId();
    if (eventId && indexMap.has(eventId)) {
      eventMap.set(eventId, event);
    }
  });
  return eventMap;
};

export const resolveFocusedRoomOverviewRootId = ({
  eventId,
  room,
  roomThreads = [],
  threadResolutionMap,
  threadReplyCountMap,
}: {
  eventId: string;
  room: Room;
  roomThreads?: Array<Pick<Thread, 'id' | 'rootEvent'>>;
  threadResolutionMap: Map<string, { isResolved: boolean }>;
  threadReplyCountMap?: Map<string, number>;
}): string | undefined => {
  const threadTarget = getRoomEventThreadOpenTarget({
    eventId,
    room,
    roomThreads,
  });
  if (threadTarget?.threadId) return threadTarget.threadId;

  const targetEvent =
    room.findEventById(eventId) ?? roomThreads.find((thread) => thread.id === eventId)?.rootEvent;
  if (
    targetEvent &&
    isVisibleThreadRootEvent(targetEvent, room, threadResolutionMap, threadReplyCountMap)
  ) {
    return eventId;
  }

  return undefined;
};

export const resolveThreadIndexSnapshot = ({
  room,
  isAgentDm = false,
  pinnedThreadRootIds,
  threadId,
  compactViewRequested,
  visibleThreadRootIds,
  compactThreadRootIds,
  compactThreadRootEventMap,
  normalThreadRecordMap,
  compactThreadRecordMap,
  threadFilterState,
  fallbackThreadFilterState,
  threadSortFreezeState,
  threadSortControlSignature,
  focusedRoomOverviewRequested,
  focusedRoomOverviewRootId,
  now = Date.now(),
}: ResolveThreadIndexSnapshotOptions): ThreadIndexSnapshot => {
  const isForUser =
    !threadId && threadFilterState.forMe
      ? createThreadForMeMatcher(room, undefined, compactThreadRootEventMap)
      : undefined;
  const agentContext = { viewerUserId: room.myUserId, isAgentDm };
  const searchQuery = threadFilterState.freeText;
  const showCompactRoomView = compactViewRequested && compactThreadRootIds.length > 0;
  const threadRecordMap = showCompactRoomView ? compactThreadRecordMap : normalThreadRecordMap;
  const normalOverviewOrdering = threadId
    ? EMPTY_ORDERING
    : resolveThreadRecordOverviewRootIds({
        threadRootIds: visibleThreadRootIds,
        threadFilterState,
        searchQuery,
        recordMap: normalThreadRecordMap,
        isForUser,
        agentContext,
        threadSortFreezeState,
        threadSortControlSignature,
        now,
      });

  const focusedRoomOverviewBypass =
    focusedRoomOverviewRequested &&
    (!focusedRoomOverviewRootId ||
      !normalOverviewOrdering.filteredIds.includes(focusedRoomOverviewRootId));
  const effectiveThreadFilterState = focusedRoomOverviewBypass
    ? fallbackThreadFilterState
    : threadFilterState;
  const roomThreadFilterRequested =
    isRoomThreadOverviewActive(threadId, threadFilterState) || focusedRoomOverviewRequested;
  const roomThreadFilterActive = roomThreadFilterRequested && !focusedRoomOverviewBypass;
  const compactOverviewOrdering =
    threadId || !compactViewRequested
      ? normalOverviewOrdering
      : resolveThreadRecordOverviewRootIds({
          threadRootIds: compactThreadRootIds,
          pinnedThreadRootIds,
          threadFilterState,
          searchQuery,
          recordMap: compactThreadRecordMap,
          isForUser,
          agentContext,
          threadSortFreezeState,
          threadSortControlSignature,
          now,
        });
  const roomOverviewOrderActive = roomThreadFilterActive || showCompactRoomView;
  const activeLiveOverviewThreadRootIds = showCompactRoomView
    ? compactOverviewOrdering.liveOrderedIds
    : normalOverviewOrdering.liveOrderedIds;
  const overviewThreadRootIds = showCompactRoomView
    ? compactOverviewOrdering.displayOrderedIds
    : roomThreadFilterActive
      ? normalOverviewOrdering.displayOrderedIds
      : [];
  const rootIds = showCompactRoomView ? compactThreadRootIds : visibleThreadRootIds;
  const ignoredCount = countIgnoredThreadRecords(rootIds, threadRecordMap);
  const countThreadRootIds =
    ignoredCount > 0 && effectiveIgnoredFilter(threadFilterState) === 'exclude'
      ? rootIds.filter((id) => !threadRecordMap.get(id)?.status.isIgnored)
      : rootIds;

  return {
    showCompactRoomView,
    normalThreadRecordMap,
    compactThreadRecordMap,
    threadRecordMap,
    normalOverviewOrdering,
    compactOverviewOrdering,
    focusedRoomOverviewBypass,
    effectiveThreadFilterState,
    roomThreadFilterActive,
    roomOverviewOrderActive,
    activeLiveOverviewThreadRootIds,
    overviewThreadRootIds,
    ignoredCount,
    totalThreadCount: countThreadRootIds.length,
    statusCounts: computeThreadRecordStatusCounts(countThreadRootIds, threadRecordMap, now),
    tagCounts: computeThreadRecordTagCounts(countThreadRootIds, threadRecordMap),
    searchQuery,
    threadSortControlSignature,
  };
};

export type UseThreadIndexOptions = {
  room: Room;
  isAgentDm?: boolean;
  roomOverviewReuse?: RoomOverviewReuse;
  uncommittedBackPeek?: boolean;
  threadId: string | undefined;
  eventId: string | undefined;
  focusEventInRoom?: boolean;
  focusedRoomOverviewRequested: boolean;
  compactViewRequested: boolean;
  effectiveViewMode: RoomViewMode;
  linkedTimelines: EventTimeline[];
  renderableEventEntries: TimelineEventEntry[];
  ignoredUsersSet: Set<string>;
  readonly hideMembershipEvents: boolean;
  readonly hideNickAvatarEvents: boolean;
  readonly showHiddenEvents: boolean;
  summaryMap: ReadonlyMap<string, ThreadSummaryInfo>;
  threadResolutionMap: Map<string, ThreadResolutionLike>;
  currentUserId: string | undefined;
  requestedThreadFilterState: ThreadFilterState;
  threadSortFreezeState: ThreadSortFreezeState | null;
  overviewRefreshCounter: number;
  /** What each count of `overviewRefreshCounter` may have changed (`ThreadRecordChanges`). */
  overviewChanges: ThreadRecordChanges;
  sessionId: string;
  mx: MatrixClient;
  onStoreThreadSummary: ThreadSummaryWriter;
};

export const useThreadIndex = ({
  room,
  isAgentDm = false,
  roomOverviewReuse,
  uncommittedBackPeek = false,
  threadId,
  eventId,
  focusEventInRoom,
  focusedRoomOverviewRequested,
  compactViewRequested,
  effectiveViewMode,
  linkedTimelines,
  renderableEventEntries,
  ignoredUsersSet,
  showHiddenEvents,
  hideMembershipEvents,
  hideNickAvatarEvents,
  summaryMap,
  threadResolutionMap,
  currentUserId,
  requestedThreadFilterState,
  threadSortFreezeState,
  overviewRefreshCounter,
  overviewChanges,
  sessionId,
  mx,
  onStoreThreadSummary,
}: UseThreadIndexOptions): UseThreadIndexResult => {
  const paused = usePanePaused() || uncommittedBackPeek;
  const roomIgnored = useRoomIgnoredThreads(room.roomId);
  const threadSortControlSignature = useMemo(
    () =>
      createThreadSortControlSignature({
        state: requestedThreadFilterState,
        viewMode: effectiveViewMode,
      }),
    [requestedThreadFilterState, effectiveViewMode]
  );
  const warmKey = `${sessionId}\0${
    currentUserId ?? ''
  }\0${compactViewRequested}\0${isAgentDm}\0${threadSortControlSignature}\0${
    requestedThreadFilterState.unsupportedQuery
  }\0${showHiddenEvents}\0${hideMembershipEvents}\0${hideNickAvatarEvents}`;
  const bypassWarmPeek = focusedRoomOverviewRequested || Boolean(focusEventInRoom && eventId);
  const cachedWarm =
    paused && !threadId && !bypassWarmPeek && lastWarmThreadIndex?.room === room
      ? lastWarmThreadIndex
      : undefined;
  const warmPeek =
    cachedWarm &&
    cachedWarm.key === warmKey &&
    cachedWarm.freeze === threadSortFreezeState &&
    cachedWarm.roomIgnored === roomIgnored &&
    sameSet(cachedWarm.ignored, ignoredUsersSet)
      ? cachedWarm.result
      : undefined;
  const skipBuild = Boolean(threadId || warmPeek);
  const loadedTimelineEvents = useMemo(() => {
    if (skipBuild) return [] as MatrixEvent[];
    return getLinkedTimelineEvents(linkedTimelines);
  }, [skipBuild, linkedTimelines]);
  const threadReplyCountMap = useMemo(
    () =>
      skipBuild ? new Map<string, number>() : buildVisibleThreadReplyCountMap(loadedTimelineEvents),
    [skipBuild, loadedTimelineEvents]
  );
  const threadWriters = useThreadWriters(room);
  const threadParticipantMap = useMemo(
    () =>
      skipBuild
        ? new Map<string, string[]>()
        : mergeThreadWriterIds(
            buildVisibleThreadParticipantMap(loadedTimelineEvents, Infinity),
            threadWriters
          ),
    [skipBuild, loadedTimelineEvents, threadWriters]
  );
  const threadSummaryInfoMap = useMemo(
    () =>
      skipBuild
        ? new Map<string, ThreadSummaryInfo>()
        : buildThreadSummaryMap(loadedTimelineEvents),
    [skipBuild, loadedTimelineEvents]
  );
  const scheduledTaskEvents = useScheduledTaskEvents(room);
  const [scheduleVersion, wakeScheduleExpiry] = useForceUpdate();
  const { statusMap: scheduledStatusMap, nextExpiryTs } = useMemo(() => {
    void scheduleVersion;
    return skipBuild
      ? { statusMap: new Map<string, ThreadScheduledStatus>(), nextExpiryTs: undefined }
      : buildRoomThreadSchedules(scheduledTaskEvents);
  }, [skipBuild, scheduledTaskEvents, scheduleVersion]);
  useWorkflowDeadline(wakeScheduleExpiry, nextExpiryTs);
  const availableRoomTags = useMemo(
    () => (warmPeek ? warmPeek.availableRoomTags : collectAvailableRoomTags(threadResolutionMap)),
    [warmPeek, threadResolutionMap]
  );
  // The Threads view lists the room's threads as Compact does: those of the room's thread list
  // too, not only those whose roots the loaded history holds, which pages of history full of
  // replies and edits brought in a few at a time.
  const threadsViewListed =
    !compactViewRequested && isRoomThreadOverviewActive(threadId, requestedThreadFilterState);
  const listEnabled = compactViewRequested || threadsViewListed;
  const {
    threads: roomThreadListThreads,
    loading: roomThreadListLoading,
    loadedSuccessfully: roomThreadListLoadedSuccessfully,
    fullyLoaded: roomThreadListFullyLoaded,
    retry: refreshRoomThreadList,
  } = useRoomThreadList(
    room,
    listEnabled,
    overviewChanges,
    overviewRefreshCounter,
    paused,
    Boolean(warmPeek),
    threadId ? undefined : roomOverviewReuse?.reuseCacheRef
  );
  const threadListLoadedSuccessfully = listEnabled && roomThreadListLoadedSuccessfully;
  const isRenderableRoot = useCallback(
    (rootEvent: MatrixEvent) =>
      isRenderableEvent(
        rootEvent,
        room,
        undefined,
        ignoredUsersSet,
        showHiddenEvents,
        hideMembershipEvents,
        hideNickAvatarEvents
      ),
    [room, ignoredUsersSet, showHiddenEvents, hideMembershipEvents, hideNickAvatarEvents]
  );
  const roomSurfaceEventEntries = useMemo(() => {
    if (warmPeek) return [] as TimelineEventEntry[];
    // Mutable SDK/event metadata can change without changing the timeline array identity.
    void overviewRefreshCounter;
    if (threadId) return renderableEventEntries;
    const entries = buildRoomSurfaceEventEntries({
      renderableEventEntries,
      linkedTimelines,
      room,
      ignoredUsersSet,
      showHiddenEvents,
      hideMembershipEvents,
      hideNickAvatarEvents,
      threadReplyCountMap,
      threadResolutionMap,
    });
    if (!threadsViewListed) return entries;
    return withListedThreadRoots(entries, room, roomThreadListThreads, isRenderableRoot);
  }, [
    warmPeek,
    threadId,
    renderableEventEntries,
    linkedTimelines,
    room,
    ignoredUsersSet,
    showHiddenEvents,
    hideMembershipEvents,
    hideNickAvatarEvents,
    threadReplyCountMap,
    threadResolutionMap,
    overviewRefreshCounter,
    threadsViewListed,
    roomThreadListThreads,
    isRenderableRoot,
  ]);
  const visibleThreadRootData = useMemo(() => {
    if (warmPeek) return EMPTY_ROOT_DATA;
    const ids: string[] = [];
    const indexMap = new Map<string, number>();
    const bodyMap = new Map<string, string>();
    const sourceTsMap = new Map<string, number>();
    roomSurfaceEventEntries.forEach(({ event, absoluteIndex }) => {
      const evtId = event.getId();
      if (!evtId) return;
      if (isVisibleThreadRootEvent(event, room, threadResolutionMap, threadReplyCountMap)) {
        ids.push(evtId);
        indexMap.set(evtId, absoluteIndex);
        const previewInfo = getCompactThreadRootPreviewInfo(event, {
          eventId: evtId,
          room,
        });
        if (previewInfo) {
          bodyMap.set(evtId, previewInfo.previewText);
          sourceTsMap.set(evtId, previewInfo.sourceTs);
        }
      }
    });
    return { ids, indexMap, bodyMap, sourceTsMap };
  }, [warmPeek, roomSurfaceEventEntries, room, threadResolutionMap, threadReplyCountMap]);
  const pinnedEventIds = usePinnedEventIds(room);
  const compactDiscovery = compactViewRequested && !threadId && !paused;
  const pinnedThreadEvents = usePinnedThreadEvents(room, compactDiscovery);
  const standalone = useRoomStandaloneRoots(room, compactDiscovery);
  const compactRoomSurfaceEntries = useMemo(
    () =>
      !compactViewRequested
        ? roomSurfaceEventEntries
        : warmPeek
          ? []
          : withStandaloneThreadRoots(
              roomSurfaceEventEntries,
              room,
              pinnedThreadEvents,
              standalone.standaloneRoots,
              isRenderableRoot
            ),
    [
      compactViewRequested,
      warmPeek,
      pinnedThreadEvents,
      standalone.standaloneRoots,
      room,
      roomSurfaceEventEntries,
      isRenderableRoot,
    ]
  );
  const compactThreadRootData = useMemo(() => {
    if (skipBuild || !compactViewRequested) return visibleThreadRootData;

    const baseCompactThreadRootData = buildCompactThreadRootData({
      room,
      visibleIds: visibleThreadRootData.ids,
      visibleIndexMap: visibleThreadRootData.indexMap,
      visibleBodyMap: visibleThreadRootData.bodyMap,
      visibleSourceTsMap: visibleThreadRootData.sourceTsMap,
      threads: roomThreadListThreads,
    });
    // Opening a detached root can create an empty SDK Thread. Keep the standalone card
    // until the real-thread builder can supply it instead.
    const knownRealThreadRootIds = new Set(
      baseCompactThreadRootData.ids.filter((id) => !visibleThreadRootData.indexMap.has(id))
    );
    visibleThreadRootData.ids.forEach((rootId) => {
      if (room.getThread(rootId) || (threadReplyCountMap.get(rootId) ?? 0) > 0) {
        knownRealThreadRootIds.add(rootId);
      }
    });
    const compactZeroReplyRootData = buildCompactZeroReplyRootData({
      room,
      roomSurfaceEntries: compactRoomSurfaceEntries,
      knownThreadRootIds: knownRealThreadRootIds,
    });

    return mergeCompactThreadRootData(baseCompactThreadRootData, compactZeroReplyRootData);
  }, [
    skipBuild,
    compactViewRequested,
    room,
    compactRoomSurfaceEntries,
    visibleThreadRootData,
    roomThreadListThreads,
    threadReplyCountMap,
  ]);
  const cachedMetadata = useThreadOverviewCachedMetadata(room);

  const compactThreadRootBodyMap = useMemo(() => {
    if (warmPeek) return compactThreadRootData.bodyMap;
    return mergeCompactThreadRootBodyMaps(
      compactThreadRootData.bodyMap,
      cachedMetadata.compactRootBodyMap,
      compactThreadRootData.sourceTsMap,
      cachedMetadata.compactRootSourceTsMap
    );
  }, [
    warmPeek,
    compactThreadRootData.bodyMap,
    compactThreadRootData.sourceTsMap,
    cachedMetadata.compactRootBodyMap,
    cachedMetadata.compactRootSourceTsMap,
  ]);

  const visibleThreadRootEventMap = useMemo(
    () => buildThreadRootEventMap(roomSurfaceEventEntries, visibleThreadRootData.indexMap),
    [roomSurfaceEventEntries, visibleThreadRootData.indexMap]
  );
  const compactThreadRootEventMap = useMemo(
    () => buildThreadRootEventMap(compactRoomSurfaceEntries, compactThreadRootData.indexMap),
    [compactRoomSurfaceEntries, compactThreadRootData.indexMap]
  );
  const { jobs } = useRoomBackgroundJobs(room);
  const { triggers: roomTriggers, triggersReady, triggersFetching } = useRoomTriggers(room);
  const jobStates = useMemo(
    () => (warmPeek ? warmPeek.threadBackgroundStates : indexThreadBackgroundJobs(jobs)),
    [warmPeek, jobs]
  );
  const { threads: activeRunThreads } = useRoomActiveRuns(room);
  // Keep base records only: live overlays never become reuse inputs.
  const reuseCacheRef = roomOverviewReuse?.reuseCacheRef;
  const builtRecordMapsRef = useRef(threadId ? undefined : reuseCacheRef?.current.baseRecordMaps);
  const baseRecordMaps = useMemo(() => {
    if (warmPeek) return EMPTY_RECORD_MAPS;
    // External hydration can refresh mutable SDK/cache-backed sources without changing map identity.
    void overviewRefreshCounter;
    const stats = isDeepTraceRecording()
      ? {
          root_count: 0,
          receipt_ms: 0,
          presentation_ms: 0,
          receipt_lookups: 0,
          receipt_cache_hits: 0,
        }
      : undefined;
    const build = () =>
      buildThreadIndexRecordMaps({
        threadId,
        compactViewRequested,
        room,
        visibleThreadRootData,
        compactThreadRootData,
        visibleThreadRootEventMap,
        compactThreadRootEventMap,
        compactThreadRootBodyMap,
        summaryMap,
        fallbackSummaryMap: threadSummaryInfoMap,
        fallbackReplyCountMap: threadReplyCountMap,
        cachedMetadata,
        fallbackParticipantMap: threadParticipantMap,
        threadResolutionMap,
        currentUserId,
        scheduledStatusMap,
        previous: builtRecordMapsRef.current,
        changes: overviewChanges,
        stats,
      });
    const built = measureDeepTracePhase('roomOverview.threadIndex', build, stats);
    // An open thread has no records, so nothing is kept from before it.
    builtRecordMapsRef.current = built;
    return built;
  }, [
    warmPeek,
    threadId,
    compactViewRequested,
    room,
    visibleThreadRootData,
    compactThreadRootData,
    visibleThreadRootEventMap,
    compactThreadRootEventMap,
    compactThreadRootBodyMap,
    summaryMap,
    threadSummaryInfoMap,
    threadReplyCountMap,
    cachedMetadata,
    threadParticipantMap,
    threadResolutionMap,
    currentUserId,
    scheduledStatusMap,
    overviewRefreshCounter,
    overviewChanges,
  ]);
  useLayoutEffect(() => {
    if (reuseCacheRef && !paused && !threadId)
      reuseCacheRef.current.baseRecordMaps = baseRecordMaps;
  }, [reuseCacheRef, paused, threadId, baseRecordMaps]);
  const { records, compactRecords, snoozeNow } = useRoomWorkflowOverlay({
    room,
    mx,
    userId: currentUserId,
    records: baseRecordMaps.normalThreadRecordMap,
    compactRecords: baseRecordMaps.compactThreadRecordMap,
    triggers: roomTriggers,
    roomIgnored,
    activeRunThreads,
    jobStates,
    refreshVersion: overviewRefreshCounter,
    disabled: Boolean(warmPeek),
  });
  const normalThreadRecordMap = warmPeek?.normalThreadRecordMap ?? records;
  const compactThreadRecordMap = warmPeek?.compactThreadRecordMap ?? compactRecords;
  const focusedRoomOverviewRootId = useMemo(
    () =>
      focusedRoomOverviewRequested && eventId
        ? resolveFocusedRoomOverviewRootId({
            eventId,
            room,
            roomThreads: roomThreadListThreads,
            threadResolutionMap,
            threadReplyCountMap,
          })
        : undefined,
    [
      eventId,
      threadReplyCountMap,
      focusedRoomOverviewRequested,
      room,
      roomThreadListThreads,
      threadResolutionMap,
    ]
  );

  const time = requestedThreadFilterState.time;
  const hasTime = time !== undefined;
  const timeRecordMap =
    compactViewRequested && compactThreadRootData.ids.length > 0
      ? compactThreadRecordMap
      : normalThreadRecordMap;
  const timeActivity = useMemo(
    () => (hasTime && !paused ? Array.from(timeRecordMap.values(), getThreadRecordActivityTs) : []),
    [hasTime, paused, timeRecordMap]
  );
  const timeNow = useThreadTimeNow(time, timeActivity, paused);

  const snapshot = useMemo<ThreadIndexSnapshot>(
    () =>
      warmPeek ??
      resolveThreadIndexSnapshot({
        room,
        isAgentDm,
        pinnedThreadRootIds: [...pinnedEventIds].reverse(),
        threadId,
        compactViewRequested,
        visibleThreadRootIds: visibleThreadRootData.ids,
        compactThreadRootIds: compactThreadRootData.ids,
        compactThreadRootEventMap,
        normalThreadRecordMap,
        compactThreadRecordMap,
        threadFilterState: requestedThreadFilterState,
        fallbackThreadFilterState: DIRECT_ROOM_TIMELINE_FILTER_STATE,
        threadSortFreezeState,
        threadSortControlSignature,
        focusedRoomOverviewRequested,
        focusedRoomOverviewRootId,
        now: Math.max(snoozeNow, timeNow),
      }),
    [
      warmPeek,
      room,
      isAgentDm,
      pinnedEventIds,
      threadId,
      compactViewRequested,
      visibleThreadRootData.ids,
      compactThreadRootData.ids,
      compactThreadRootEventMap,
      normalThreadRecordMap,
      compactThreadRecordMap,
      requestedThreadFilterState,
      threadSortFreezeState,
      threadSortControlSignature,
      focusedRoomOverviewRequested,
      focusedRoomOverviewRootId,
      snoozeNow,
      timeNow,
    ]
  );

  const data: WarmThreadIndexEntry['result'] = warmPeek ?? {
    ...snapshot,
    roomSurfaceEventEntries,
    visibleThreadRootData,
    compactThreadRootData,
    threadReplyCountMap,
    threadParticipantMap,
    threadSummaryInfoMap,
    scheduledStatusMap,
    availableRoomTags,
    roomThreadListThreads,
    snoozeNow,
    threadBackgroundStates: jobStates,
  };

  useThreadOverviewCacheHydration({
    paused,
    threadId,
    overviewThreadRootIds: data.overviewThreadRootIds,
    overviewThreadMetadataCacheLimit: THREAD_OVERVIEW_METADATA_CACHE_LIMIT,
    room,
    roomThreadListThreads,
    sessionId,
    mx,
    showCompactRoomView: data.showCompactRoomView,
    compactThreadRootBodyMap: data.compactThreadRootData.bodyMap,
    compactThreadRecordMap: data.compactThreadRecordMap,
    threadRecordMap: data.normalThreadRecordMap,
    cachedMetadata,
    onStoreThreadSummary,
  });

  const applyThreadOverviewRelationEvents = useThreadOverviewRelationUpdates({
    threadId,
    showCompactRoomView: data.showCompactRoomView,
    compactThreadRecordMap,
    normalThreadRecordMap,
    cachedMetadata,
    room,
    roomThreadListThreads,
    onStoreThreadSummary,
  });
  useLayoutEffect(() => {
    if (paused || threadId || focusedRoomOverviewRequested) return;
    lastWarmThreadIndex = {
      room,
      key: warmKey,
      freeze: threadSortFreezeState,
      ignored: ignoredUsersSet,
      roomIgnored,
      result: data,
    };
  });

  return {
    ...data,
    // A frozen index does not prove the server list finished paging.
    threadListLoading: roomThreadListLoading,
    threadListReady:
      !listEnabled || (roomThreadListLoadedSuccessfully && roomThreadListFullyLoaded),
    threadListSettled: threadListLoadedSuccessfully && !roomThreadListLoading,
    pinnedEventIds,
    triggersReady,
    triggersFetching,
    refreshRoomThreadList,
    applyThreadOverviewRelationEvents,
    standaloneRoots: standalone,
  };
};
