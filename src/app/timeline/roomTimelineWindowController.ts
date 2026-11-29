import { useMemo } from 'react';
import type { MatrixEvent, Room, Thread } from 'matrix-js-sdk';
import {
  getActiveTimelineRange,
  getLinkedTimelinesEventAbsoluteIndex,
  type Timeline,
} from '../event-store/timeline/timelinePagination';
import type { TimelineEventEntry } from '../event-store/timeline/roomTimelineEvents';
import {
  effectiveIgnoredFilter,
  type ThreadFilterState,
} from '../event-store/threads/roomThreadOverviewModel';
import type { ThreadRecord } from '../event-store/threads/types';
import { getRoomEventThreadOpenTarget } from '../routes/roomDeepLink';
import { resolveOrderedRoomOverviewEvents } from '../threads/threadRoomFocus';
import {
  getEventEntryIndex,
  getNextRenderableEntryIndex,
} from '../event-store/timeline/timelineScrollUtils';
import { collectPriorityThreadSeedPrewarmRoots } from '../threads/open/threadBootstrap';
import {
  buildThreadCacheCoverage,
  shouldShowThreadLoadOlderFromCoverage,
} from '../event-store/cache/threadCacheCoverage';

/** Whether an open thread should render its leading "Load older messages" chip. */
export const useThreadLoadOlderMessages = (o: {
  canPaginateThreadBack: boolean;
  lastThreadBackwardPaginationToken: string | null;
  threadEventsLength: number;
  threadHasMoreCachedBack: boolean;
  threadTailLoaded: boolean;
}): boolean =>
  shouldShowThreadLoadOlderFromCoverage({
    coverage: buildThreadCacheCoverage({
      eventCount: o.threadEventsLength,
      backwardToken: o.canPaginateThreadBack
        ? o.lastThreadBackwardPaginationToken
        : o.threadHasMoreCachedBack
          ? undefined
          : null,
      hasMoreBackward: o.threadHasMoreCachedBack || o.canPaginateThreadBack,
      relationSnapshotComplete: false,
      tailLoaded: o.threadTailLoaded,
    }),
    sdkHasBackwardToken: o.canPaginateThreadBack,
  });

const EMPTY_ROOT_IDS: ReadonlySet<string> = new Set();
const EMPTY_EVENTS: MatrixEvent[] = [];
const EMPTY_ENTRIES: TimelineEventEntry[] = [];
const EMPTY_WINDOW = { start: 0, end: 0 };
const EMPTY_PREWARM_TARGETS: ReturnType<typeof collectPriorityThreadSeedPrewarmRoots> = [];

export const useRoomTimelineWindowController = (o: {
  mode: 'none' | 'rows' | 'rows-and-prewarm';
  eventId: string | undefined;
  threadFilterState: ThreadFilterState;
  normalThreadRecordMap: ReadonlyMap<string, ThreadRecord>;
  filteredRoomThreadActive: boolean;
  filteredRoomOverviewOrderActive: boolean;
  overviewRefreshCounter: number;
  overviewThreadRootIds: string[];
  renderableEventEntries: TimelineEventEntry[];
  renderableEvents: MatrixEvent[];
  room: Room;
  roomSurfaceEventEntries: TimelineEventEntry[];
  roomThreadListThreads: Thread[];
  prefetchDepth: number;
  threadReplyCountMap: Map<string, number>;
  threadResolutionMap: Map<string, { isResolved: boolean }>;
  timeline: Timeline;
  unreadInfo?: { readUptoEventId?: string };
}) => {
  const skipRows = o.mode === 'none';
  const prewarm = o.mode === 'rows-and-prewarm';
  const threadFilteredEvents = useMemo(() => {
    if (skipRows) return EMPTY_EVENTS;
    return o.filteredRoomOverviewOrderActive
      ? resolveOrderedRoomOverviewEvents({
          orderedRootIds: o.overviewThreadRootIds,
          renderableEvents: o.roomSurfaceEventEntries.map(({ event }) => event),
          room: o.room,
          roomThreads: o.roomThreadListThreads,
        })
      : o.renderableEvents;
  }, [
    o.filteredRoomOverviewOrderActive,
    o.overviewThreadRootIds,
    o.renderableEvents,
    o.room,
    o.roomSurfaceEventEntries,
    o.roomThreadListThreads,
    skipRows,
  ]);

  const threadFilteredEventEntries = useMemo(() => {
    if (skipRows) return EMPTY_ENTRIES;
    if (!o.filteredRoomOverviewOrderActive) return o.renderableEventEntries;
    const byId = new Map(
      o.roomSurfaceEventEntries.flatMap((e) => {
        const id = e.event.getId();
        return id ? [[id, e] as const] : [];
      })
    );
    return threadFilteredEvents.flatMap((e) => {
      const entry = byId.get(e.getId() ?? '');
      return entry ? [entry] : [];
    });
  }, [
    o.filteredRoomOverviewOrderActive,
    o.renderableEventEntries,
    o.roomSurfaceEventEntries,
    skipRows,
    threadFilteredEvents,
  ]);

  // Keep the natural window in its loaded-row coordinates, which pagination and live appends
  // also count in. The virtual rows skip these roots when drawing the window.
  const naturalHiddenThreadRootIds = useMemo<ReadonlySet<string>>(() => {
    if (
      skipRows ||
      o.filteredRoomOverviewOrderActive ||
      effectiveIgnoredFilter(o.threadFilterState) !== 'exclude'
    ) {
      return EMPTY_ROOT_IDS;
    }
    const ids = new Set<string>();
    for (const [id, { status }] of o.normalThreadRecordMap) {
      if (status.isIgnored) ids.add(id);
    }
    if (ids.size && o.eventId) {
      ids.delete(o.eventId);
      const target = getRoomEventThreadOpenTarget({
        eventId: o.eventId,
        room: o.room,
        linkedTimelines: o.timeline.linkedTimelines,
        roomThreads: o.roomThreadListThreads,
      });
      if (target) ids.delete(target.threadId);
    }
    return ids.size ? ids : EMPTY_ROOT_IDS;
  }, [
    o.eventId,
    o.filteredRoomOverviewOrderActive,
    o.normalThreadRecordMap,
    o.room,
    o.roomThreadListThreads,
    skipRows,
    o.threadFilterState,
    o.timeline.linkedTimelines,
  ]);

  const readUptoEventId = skipRows ? undefined : o.unreadInfo?.readUptoEventId;
  const readUptoAbsoluteIndex = useMemo(
    () =>
      readUptoEventId
        ? getLinkedTimelinesEventAbsoluteIndex(o.timeline.linkedTimelines, readUptoEventId)
        : undefined,
    [o.timeline.linkedTimelines, readUptoEventId]
  );

  const unreadScrollAnchorIndex = useMemo(() => {
    if (!readUptoEventId) return undefined;
    const visibleIndex = getEventEntryIndex(threadFilteredEventEntries, readUptoEventId);
    if (visibleIndex !== -1) return visibleIndex;
    return readUptoAbsoluteIndex === undefined
      ? undefined
      : getNextRenderableEntryIndex(threadFilteredEventEntries, readUptoAbsoluteIndex);
  }, [threadFilteredEventEntries, readUptoEventId, readUptoAbsoluteIndex]);

  const activeTimelineRange = useMemo(
    () =>
      skipRows
        ? EMPTY_WINDOW
        : getActiveTimelineRange(
            undefined,
            o.filteredRoomThreadActive,
            o.timeline.range,
            threadFilteredEvents.length,
            o.prefetchDepth
          ),
    [
      o.filteredRoomThreadActive,
      o.timeline.range,
      threadFilteredEvents.length,
      o.prefetchDepth,
      skipRows,
    ]
  );

  const priorityThreadSeedPrewarmRoots = useMemo(() => {
    if (!prewarm) return EMPTY_PREWARM_TARGETS;
    void o.overviewRefreshCounter;
    return collectPriorityThreadSeedPrewarmRoots({
      room: o.room,
      threadFilteredEventEntries,
      threadId: undefined,
      threadReplyCountMap: o.threadReplyCountMap,
      threadResolutionMap: o.threadResolutionMap,
      rangeEnd: activeTimelineRange.end,
      rangeStart: activeTimelineRange.start,
    });
  }, [
    activeTimelineRange.end,
    activeTimelineRange.start,
    o.overviewRefreshCounter,
    o.room,
    prewarm,
    threadFilteredEventEntries,
    o.threadReplyCountMap,
    o.threadResolutionMap,
  ]);

  return {
    activeTimelineRange,
    priorityThreadSeedPrewarmRoots,
    readUptoAbsoluteIndex,
    naturalHiddenThreadRootIds,
    threadFilteredEventEntries,
    threadFilteredEvents,
    unreadScrollAnchorIndex,
  };
};
