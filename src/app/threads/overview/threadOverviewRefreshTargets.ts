import type { Room } from 'matrix-js-sdk';
import {
  isVisibleThreadRootEvent,
  type TimelineEventEntry,
} from '../../event-store/timeline/roomTimelineEvents';

type TimelineRangeLike = {
  start: number;
  end: number;
};

export const resolveThreadOverviewRefreshTargets = ({
  activeTimelineRange,
  overviewThreadRootIds,
  limit,
  newestFirst,
  room,
  threadFilteredEventEntries,
  threadId,
  threadReplyCountMap,
  threadResolutionMap,
}: {
  activeTimelineRange: TimelineRangeLike;
  overviewThreadRootIds: string[];
  limit: number;
  newestFirst: boolean;
  room: Room;
  threadFilteredEventEntries?: TimelineEventEntry[];
  threadId: string | undefined;
  threadReplyCountMap: Map<string, number>;
  threadResolutionMap: Map<string, { isResolved: boolean }>;
}): string[] => {
  if (threadId || limit <= 0) return [];

  const visibleEntries =
    threadFilteredEventEntries?.slice(activeTimelineRange.start, activeTimelineRange.end) ?? [];
  if (!newestFirst) visibleEntries.reverse();

  const targets = new Set<string>();
  for (const { event } of visibleEntries) {
    const id = event.getId();
    if (!id || !isVisibleThreadRootEvent(event, room, threadResolutionMap, threadReplyCountMap))
      continue;
    targets.add(id);
    if (targets.size === limit) return [...targets];
  }

  const fallbackIds = newestFirst
    ? overviewThreadRootIds.slice(0, limit)
    : overviewThreadRootIds.slice(-limit).reverse();
  for (const id of fallbackIds) {
    targets.add(id);
    if (targets.size === limit) break;
  }
  return [...targets];
};
