import {
  threadFreeTextTerms,
  threadRecordSearchNames,
  threadRecordSearchText,
} from './threadFreeText';
import {
  applyFrozenThreadOrder,
  effectiveIgnoredFilter,
  matchesTagFilters,
  matchesTriState,
  THREAD_FILTER_KEYS,
  type StatusCounts,
  type ThreadFilterKey,
  type ThreadFilterState,
  type ThreadSortFreezeState,
  type ThreadTimeFilter,
} from './roomThreadOverviewModel';
import { isRestrictedTriState } from './threadCrossRoomFilters';
import {
  getThreadRecordPeopleIds,
  isAgentThread,
  matchesThreadPeopleFilter,
} from './threadPeopleFilter';
import { isSnoozedAt } from './threadSnooze';
import type { ThreadRecord } from './types';

import { DAY_MS } from './threadTimeFilter';

type ThreadForMeMatcher = (threadRootId: string) => boolean;
type ThreadAgentContext = { viewerUserId: string | undefined; isAgentDm: boolean };

const getThreadRecordDimension = (
  record: ThreadRecord,
  key: ThreadFilterKey,
  now: number
): boolean => {
  switch (key) {
    case 'resolved':
      return record.status.isResolved;
    case 'snoozed':
      // Resolved wins over a snooze, as on the card: such a thread counts as resolved only.
      return !record.status.isResolved && isSnoozedAt(record.status.snoozedUntilTs, now);
    case 'streaming':
      return record.status.isStreaming;
    case 'scheduled':
      return record.status.scheduledTaskCount > 0;
    case 'unread':
      return record.status.isUnread;
    case 'idle':
      return (
        !record.status.isStreaming &&
        record.status.scheduledTaskCount === 0 &&
        record.status.isResolved
      );
    default:
      return false;
  }
};

const hasStructuredThreadFilters = (state: ThreadFilterState): boolean =>
  THREAD_FILTER_KEYS.some((key) => state[key] !== 'any') ||
  state.tags.size > 0 ||
  state.time !== undefined ||
  (state.people?.length ?? 0) > 0 ||
  state.forMe === true ||
  isRestrictedTriState(state.agent);

export const getThreadRecordActivityTs = (record: ThreadRecord): number | undefined =>
  record.status.lastActivityTs ?? record.cache.oldestTs;

export const matchesThreadTimeFilter = (
  ts: number | undefined,
  time: ThreadTimeFilter | undefined,
  now: number
): boolean => {
  if (time === undefined) return true;
  if (ts === undefined) return false;
  const cutoff = now - time.days * DAY_MS;
  return time.kind === 'within' ? ts >= cutoff : ts < cutoff;
};

/** Whether `record` passes `state`; a snooze counts while its time is later than `now`. */
export const matchesThreadRecordFilterState = (
  record: ThreadRecord,
  state: ThreadFilterState,
  now = Date.now(),
  isForUser?: ThreadForMeMatcher,
  agentContext?: ThreadAgentContext
): boolean => {
  if (!matchesTriState(record.status.isIgnored === true, effectiveIgnoredFilter(state)))
    return false;
  if (state.forMe && !isForUser?.(record.threadRootId)) return false;
  if (!matchesThreadPeopleFilter(record, state.people)) return false;
  if (
    isRestrictedTriState(state.agent) &&
    !matchesTriState(
      isAgentThread(
        getThreadRecordPeopleIds(record),
        agentContext?.viewerUserId,
        agentContext?.isAgentDm ?? false
      ),
      state.agent
    )
  )
    return false;
  if (!matchesThreadTimeFilter(getThreadRecordActivityTs(record), state.time, now)) return false;
  if (state.statusMode === 'or') {
    for (const key of THREAD_FILTER_KEYS) {
      if (state[key] === 'exclude' && getThreadRecordDimension(record, key, now)) return false;
    }

    const includeKeys = THREAD_FILTER_KEYS.filter((key) => state[key] === 'include');
    if (includeKeys.length > 0) {
      return (
        includeKeys.some((key) => getThreadRecordDimension(record, key, now)) &&
        matchesTagFilters(record.status.tags, state.tags)
      );
    }

    return matchesTagFilters(record.status.tags, state.tags);
  }

  for (const key of THREAD_FILTER_KEYS) {
    if (!matchesTriState(getThreadRecordDimension(record, key, now), state[key])) return false;
  }

  return matchesTagFilters(record.status.tags, state.tags);
};

export const filterThreadRecordRootIds = (
  threadRootIds: string[],
  state: ThreadFilterState,
  recordMap: ReadonlyMap<string, ThreadRecord>,
  now = Date.now(),
  isForUser?: ThreadForMeMatcher,
  agentContext?: ThreadAgentContext
): string[] => {
  if (!hasStructuredThreadFilters(state)) {
    const ignored = effectiveIgnoredFilter(state);
    const isIgnored = (id: string) => recordMap.get(id)?.status.isIgnored === true;
    if (ignored === 'any' || (ignored === 'exclude' && !threadRootIds.some(isIgnored)))
      return threadRootIds;
    return threadRootIds.filter((id) => matchesTriState(isIgnored(id), ignored));
  }

  return threadRootIds.filter((threadRootId) => {
    const record = recordMap.get(threadRootId);
    if (!record) return false;
    return matchesThreadRecordFilterState(record, state, now, isForUser, agentContext);
  });
};

export const filterThreadRecordsBySearch = (
  threadRootIds: string[],
  searchQuery: string | undefined,
  recordMap: ReadonlyMap<string, ThreadRecord>,
  displayName?: (id: string) => string | undefined
): string[] => {
  const terms = threadFreeTextTerms(searchQuery);
  if (terms.length === 0) return threadRootIds;
  return threadRootIds.filter((threadRootId) => {
    const record = recordMap.get(threadRootId);
    if (!record) return false;
    const haystack =
      `${threadRecordSearchText(record, displayName)} ${threadRecordSearchNames(record, displayName).join(' ')}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
};

export const sortThreadRecordRootIds = (
  threadRootIds: string[],
  sortBy: 'natural' | 'lastReply',
  sortDirection: 'asc' | 'desc',
  recordMap: ReadonlyMap<string, ThreadRecord>
): string[] => {
  if (sortBy === 'natural') return threadRootIds;

  return [...threadRootIds].sort((aId, bId) => {
    const a = recordMap.get(aId);
    const b = recordMap.get(bId);
    if (!a || !b) return 0;

    const aLastActivityTs = getThreadRecordActivityTs(a) ?? 0;
    const bLastActivityTs = getThreadRecordActivityTs(b) ?? 0;
    const diff =
      sortDirection === 'asc'
        ? aLastActivityTs - bLastActivityTs
        : bLastActivityTs - aLastActivityTs;

    return diff !== 0 ? diff : a.absoluteIndex - b.absoluteIndex;
  });
};

export const resolveThreadRecordOverviewRootIds = ({
  threadRootIds,
  pinnedThreadRootIds = [],
  threadFilterState,
  searchQuery,
  displayName,
  recordMap,
  isForUser,
  agentContext,
  threadSortFreezeState,
  threadSortControlSignature,
  now = Date.now(),
}: {
  threadRootIds: string[];
  pinnedThreadRootIds?: string[];
  threadFilterState: ThreadFilterState;
  searchQuery: string;
  displayName?: (id: string) => string | undefined;
  recordMap: ReadonlyMap<string, ThreadRecord>;
  isForUser?: ThreadForMeMatcher;
  agentContext?: ThreadAgentContext | undefined;
  threadSortFreezeState: ThreadSortFreezeState | null;
  threadSortControlSignature: string;
  /** The clock for the snoozed and updated filters. */
  now?: number;
}): {
  filteredIds: string[];
  liveOrderedIds: string[];
  displayOrderedIds: string[];
} => {
  const matchingIds = filterThreadRecordsBySearch(
    filterThreadRecordRootIds(
      threadRootIds,
      threadFilterState,
      recordMap,
      now,
      isForUser,
      agentContext
    ),
    searchQuery,
    recordMap,
    displayName
  );
  const pins = [...new Set(pinnedThreadRootIds)].filter((id) => matchingIds.includes(id));
  const prependPins = (ids: string[]) => [...pins, ...ids.filter((id) => !pins.includes(id))];
  const filteredIds = prependPins(matchingIds);
  const liveOrderedIds = prependPins(
    sortThreadRecordRootIds(
      filteredIds,
      threadFilterState.sortBy,
      threadFilterState.sortDirection,
      recordMap
    )
  );
  const displayOrderedIds =
    threadSortFreezeState && threadSortFreezeState.controlSignature === threadSortControlSignature
      ? prependPins(applyFrozenThreadOrder(threadSortFreezeState.orderedRootIds, liveOrderedIds))
      : liveOrderedIds;

  return {
    filteredIds,
    liveOrderedIds,
    displayOrderedIds,
  };
};

export const countIgnoredThreadRecords = (
  threadRootIds: readonly string[],
  recordMap: ReadonlyMap<string, ThreadRecord>
): number =>
  threadRootIds.reduce(
    (count, id) => count + Number(recordMap.get(id)?.status.isIgnored === true),
    0
  );

export const computeThreadRecordStatusCounts = (
  threadRootIds: string[],
  recordMap: ReadonlyMap<string, ThreadRecord>,
  now = Date.now()
): StatusCounts => {
  const counts: StatusCounts = {
    resolved: 0,
    snoozed: 0,
    streaming: 0,
    scheduled: 0,
    unread: 0,
    idle: 0,
  };

  threadRootIds.forEach((threadRootId) => {
    const record = recordMap.get(threadRootId);
    if (!record) return;

    THREAD_FILTER_KEYS.forEach((key) => {
      if (getThreadRecordDimension(record, key, now)) counts[key]++;
    });
  });

  return counts;
};

export const computeThreadRecordTagCounts = (
  threadRootIds: string[],
  recordMap: ReadonlyMap<string, ThreadRecord>
): Record<string, number> => {
  const counts: Record<string, number> = {};

  threadRootIds.forEach((threadRootId) => {
    const record = recordMap.get(threadRootId);
    if (!record) return;

    record.status.tags.forEach((tag) => {
      counts[tag] = (counts[tag] ?? 0) + 1;
    });
  });

  return counts;
};
