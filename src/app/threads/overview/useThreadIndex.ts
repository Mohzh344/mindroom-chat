import { useRoomActiveRuns } from '../../matrix/hooks/useRoomActiveRuns';
import { useRoomBackgroundJobs } from '../../matrix/hooks/useRoomBackgroundJobs';
import {
  indexThreadBackgroundJobs,
  type ThreadBackgroundState,
} from '../../matrix/protocol/threadBackgroundJobs';
import { classifyThreadWorkflow } from '../../event-store/threads/threadWorkflow';
import { isSnoozedAt } from '../../event-store/threads/threadSnooze';
import { useLayoutEffect, useMemo, useRef } from 'react';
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
import { usePinnedEventIds } from '../../event-store/threads/useThreadPinning';
import { usePinnedThreadEvents } from '../usePinnedThreadEvents';
import { mergeThreadWriterIds, useThreadWriters } from '../../event-store/threads/threadWriters';
import { useRoomThreadList } from './useRoomThreadList';
import type { RoomOverviewReuse } from './roomOverviewReuse';
import {
  buildRoomThreadScheduledStatusMap,
  type ThreadScheduledStatus,
} from '../../event-store/threads/threadScheduledStatus';
import {
  mergeCompactThreadRootBodyMaps,
  useThreadOverviewCachedMetadata,
} from './threadOverviewCacheMetadata';
import { buildThreadIndexRecordMaps, type ThreadIndexRecordMaps } from './threadIndexRecords';
import { isDeepTraceRecording, measureDeepTracePhase } from '../../diagnostics/deepTrace';
import { useSnoozeNow } from '../tags/useSnoozeNow';
import { useThreadTimeNow } from './useThreadTimeNow';
import { useRoomTriggers } from '../../triggers/useRoomTriggers';
import {
  activeThreadTriggerExpiryTimes,
  indexThreadTriggers,
  sameThreadTriggerState,
  type ThreadTriggerState,
} from '../../triggers/threadTriggerIndex';
import { useRoomWaitingSignals } from '../cross-room/useRoomWaitingSignals';
import {
  useRoomIgnoredThreads,
  type IgnoredThreadEntry,
} from '../../preferences/roamingIgnoredThreads';
import { getCurrentThreadIgnoreEntry } from '../../event-store/threads/threadIgnoreLookup';

type ThreadResolutionLike = {
  isResolved: boolean;
  tags: Record<string, unknown> | null;
};

type ThreadIndexOrdering = {
  filteredIds: string[];
  liveOrderedIds: string[];
  displayOrderedIds: string[];
};

const NO_WAITING_CANDIDATES: readonly string[] = [];
const EMPTY_TRIGGER_STATES = new Map<string, ThreadTriggerState>();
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
    | 'threadListLoading'
    | 'threadListSettled'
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
  filteredThreadRootIds: string[];
  compactFilteredThreadRootIds: string[];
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
  hasZeroReplyRootCoverage: boolean;
  threadReplyCountMap: Map<string, number>;
  threadParticipantMap: Map<string, string[]>;
  threadSummaryInfoMap: Map<string, ThreadSummaryInfo>;
  scheduledStatusMap: Map<string, ThreadScheduledStatus>;
  availableRoomTags: string[];
  roomThreadListThreads: Thread[];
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
};

export type ResolveThreadIndexSnapshotOptions = {
  room: Room;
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
          threadSortFreezeState,
          threadSortControlSignature,
          now,
        });
  const filteredThreadRootIds = threadId
    ? visibleThreadRootIds
    : normalOverviewOrdering.filteredIds;
  const compactFilteredThreadRootIds = threadId
    ? compactThreadRootIds
    : compactOverviewOrdering.filteredIds;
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
    filteredThreadRootIds,
    compactFilteredThreadRootIds,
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
  onStoreThreadSummary: (threadRootId: string, info: ThreadSummaryInfo | undefined) => void;
};

export const useThreadIndex = ({
  room,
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
  const warmKey = `${sessionId}\0${currentUserId ?? ''}\0${compactViewRequested}\0${threadSortControlSignature}\0${requestedThreadFilterState.unsupportedQuery}\0${showHiddenEvents}\0${hideMembershipEvents}\0${hideNickAvatarEvents}`;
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
  const scheduledStatusMap = useMemo(
    () =>
      skipBuild
        ? new Map<string, ThreadScheduledStatus>()
        : buildRoomThreadScheduledStatusMap(scheduledTaskEvents),
    [skipBuild, scheduledTaskEvents]
  );
  const availableRoomTags = useMemo(
    () => (warmPeek ? warmPeek.availableRoomTags : collectAvailableRoomTags(threadResolutionMap)),
    [warmPeek, threadResolutionMap]
  );
  // The Threads view lists the room's threads as Compact does: those of the room's thread list
  // too, not only those whose roots the loaded history holds, which pages of history full of
  // replies and edits brought in a few at a time.
  const threadsViewListed =
    !compactViewRequested && isRoomThreadOverviewActive(threadId, requestedThreadFilterState);
  const {
    threads: roomThreadListThreads,
    loading: roomThreadListLoading,
    loadedSuccessfully: roomThreadListLoadedSuccessfully,
    fullyLoaded: roomThreadListFullyLoaded,
    retry: refreshRoomThreadList,
  } = useRoomThreadList(
    room,
    compactViewRequested || threadsViewListed,
    overviewChanges,
    overviewRefreshCounter,
    paused,
    Boolean(warmPeek),
    threadId ? undefined : roomOverviewReuse?.reuseCacheRef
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
    return withListedThreadRoots(entries, room, roomThreadListThreads, (rootEvent) =>
      isRenderableEvent(
        rootEvent,
        room,
        undefined,
        ignoredUsersSet,
        showHiddenEvents,
        hideMembershipEvents,
        hideNickAvatarEvents
      )
    );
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
  const pinnedThreadEvents = usePinnedThreadEvents(
    room,
    compactViewRequested && !threadId && !paused,
    overviewRefreshCounter
  );
  const compactRoomSurfaceEntries = useMemo(() => {
    if (warmPeek) return [] as TimelineEventEntry[];
    const entries = pinnedThreadEvents.map((event, index) => ({
      event: room.findEventById(event.getId()!) ?? event,
      absoluteIndex: -(index + 1),
    }));
    return [...entries, ...roomSurfaceEventEntries];
  }, [warmPeek, pinnedThreadEvents, room, roomSurfaceEventEntries]);
  const { compactThreadRootData, zeroReplyRootCount } = useMemo(() => {
    if (skipBuild || !compactViewRequested) {
      return { compactThreadRootData: visibleThreadRootData, zeroReplyRootCount: 0 };
    }

    const baseCompactThreadRootData = buildCompactThreadRootData({
      room,
      visibleIds: visibleThreadRootData.ids,
      visibleIndexMap: visibleThreadRootData.indexMap,
      visibleBodyMap: visibleThreadRootData.bodyMap,
      visibleSourceTsMap: visibleThreadRootData.sourceTsMap,
      threads: roomThreadListThreads,
    });
    const knownRealThreadRootIds = new Set(
      roomThreadListThreads
        .map((thread) => thread.id)
        .filter((threadId): threadId is string => !!threadId)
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

    return {
      compactThreadRootData: mergeCompactThreadRootData(
        baseCompactThreadRootData,
        compactZeroReplyRootData
      ),
      zeroReplyRootCount: compactZeroReplyRootData.ids.length,
    };
  }, [
    skipBuild,
    compactViewRequested,
    room,
    compactRoomSurfaceEntries,
    visibleThreadRootData,
    roomThreadListThreads,
    threadReplyCountMap,
  ]);
  // Apart from the roots: the thread list's loading state alone rebuilds no thread record.
  const hasZeroReplyRootCoverage =
    roomThreadListLoadedSuccessfully &&
    !!room.threadsTimelineSets[0]?.getLiveTimeline() &&
    roomThreadListFullyLoaded &&
    !roomThreadListLoading &&
    zeroReplyRootCount > 0;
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
  const { triggers: roomTriggers } = useRoomTriggers(room);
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
  const snoozeNow = useSnoozeNow(
    useMemo(
      () =>
        warmPeek
          ? []
          : [
              ...[
                ...baseRecordMaps.normalThreadRecordMap.values(),
                ...baseRecordMaps.compactThreadRecordMap.values(),
              ].map((record) => record.status.snoozedUntilTs),
              ...activeThreadTriggerExpiryTimes(roomTriggers, room.roomId),
            ],
      [warmPeek, baseRecordMaps, roomTriggers, room.roomId]
    )
  );
  const triggerStates = useMemo(
    () =>
      warmPeek ? EMPTY_TRIGGER_STATES : indexThreadTriggers(roomTriggers, room.roomId, snoozeNow),
    [warmPeek, roomTriggers, room.roomId, snoozeNow]
  );
  const waitingCandidates = useMemo(() => {
    if (warmPeek || threadId || (!scheduledStatusMap.size && !triggerStates.size))
      return NO_WAITING_CANDIDATES;
    const otherwiseLater = (record: ThreadRecord | undefined, id: string) =>
      record &&
      !isSnoozedAt(record.status.snoozedUntilTs, snoozeNow) &&
      classifyThreadWorkflow(
        {
          ...record.status,
          isStreaming: activeRunThreads.has(id),
          ...jobStates.get(id),
          ...triggerStates.get(id),
        },
        snoozeNow
      ) === 'later';
    return [...new Set([...scheduledStatusMap.keys(), ...triggerStates.keys()])].filter(
      (id) =>
        otherwiseLater(baseRecordMaps.normalThreadRecordMap.get(id), id) ||
        otherwiseLater(baseRecordMaps.compactThreadRecordMap.get(id), id)
    );
  }, [
    warmPeek,
    threadId,
    scheduledStatusMap,
    triggerStates,
    baseRecordMaps,
    activeRunThreads,
    jobStates,
    snoozeNow,
  ]);
  const waitingRootIds = useRoomWaitingSignals(room, mx, currentUserId, waitingCandidates);

  // Weak keys retain unchanged overlays without retaining old record/history snapshots.
  const liveOverlays = useMemo(() => new WeakMap<ThreadRecord, ThreadRecord>(), []);
  const { normalThreadRecordMap, compactThreadRecordMap } = useMemo(() => {
    if (warmPeek) return warmPeek;
    // A concrete wake may appear in mutable SDK state before the preference patch arrives.
    void overviewRefreshCounter;
    const overlay = (records: Map<string, ThreadRecord>) => {
      let result = records;
      for (const [id, record] of records) {
        const flags = jobStates.get(id);
        const triggers = triggerStates.get(id);
        const isStreaming = activeRunThreads.has(id);
        const hasWaitingSignal = waitingRootIds.has(id) || undefined;
        const entry = getCurrentThreadIgnoreEntry(room, id, currentUserId, roomIgnored[id], record);
        const isIgnored = !!entry;
        if (
          !flags &&
          !triggers &&
          !hasWaitingSignal &&
          !isIgnored &&
          isStreaming === record.status.isStreaming
        )
          continue;
        let joined = liveOverlays.get(record);
        if (
          !joined ||
          joined.status.isStreaming !== isStreaming ||
          Boolean(joined.status.isIgnored) !== isIgnored ||
          !sameThreadTriggerState(joined.status, triggers) ||
          joined.status.hasBackgroundJob !==
            (flags?.hasBackgroundJob ?? record.status.hasBackgroundJob) ||
          joined.status.hasBackgroundApproval !==
            (flags?.hasBackgroundApproval ?? record.status.hasBackgroundApproval) ||
          joined.status.hasWaitingSignal !== hasWaitingSignal
        ) {
          joined = {
            ...record,
            status: {
              ...record.status,
              isStreaming,
              ...flags,
              ...triggers,
              hasWaitingSignal,
              ...(isIgnored ? { isIgnored: true } : {}),
            },
          };
          liveOverlays.set(record, joined);
        }
        if (result === records) result = new Map(records);
        result.set(id, joined);
      }
      return result;
    };
    const normal = overlay(baseRecordMaps.normalThreadRecordMap);
    return {
      normalThreadRecordMap: normal,
      compactThreadRecordMap:
        baseRecordMaps.compactThreadRecordMap === baseRecordMaps.normalThreadRecordMap
          ? normal
          : overlay(baseRecordMaps.compactThreadRecordMap),
    };
  }, [
    warmPeek,
    baseRecordMaps,
    jobStates,
    activeRunThreads,
    triggerStates,
    liveOverlays,
    waitingRootIds,
    roomIgnored,
    room,
    currentUserId,
    overviewRefreshCounter,
  ]);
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
    hasZeroReplyRootCoverage,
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
    threadListSettled:
      (compactViewRequested || threadsViewListed) &&
      roomThreadListLoadedSuccessfully &&
      !roomThreadListLoading,
    refreshRoomThreadList,
    applyThreadOverviewRelationEvents,
  };
};
