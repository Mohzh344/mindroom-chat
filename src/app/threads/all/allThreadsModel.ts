import {
  normalizeThreadSearchText,
  type CrossRoomThreadIndexEntry,
} from '../../threads/cross-room/crossRoomThreadIndex';
import type { ThreadSignals } from '../../threads/cross-room/threadSignals';
import {
  buildCompactThreadSections,
  type CompactThreadSection,
  type CompactThreadSectionId,
} from '../../threads/overview/compactThreadSections';
import {
  effectiveIgnoredFilter,
  projectThreadFilterState,
  type StatusCounts,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { listedThreadFilterState } from '../../event-store/timeline/roomTimelineViewState';
import {
  computeThreadRecordStatusCounts,
  computeThreadRecordTagCounts,
  filterThreadRecordRootIds,
} from '../../event-store/threads/threadRecordOverview';
import { isSnoozedAt } from '../../event-store/threads/threadSnooze';
import {
  classifyThreadWorkflow,
  isWaitingOnYou,
  type ThreadWorkflowStatus,
} from '../../event-store/threads/threadWorkflow';
import type { ThreadRecord } from '../../event-store/threads/types';

import { createCrossRoomThreadMatcher, type ThreadSearchRoom } from './crossRoomThreadMatch';

export type FilterAndSortMultiRoomThreadsOptions = {
  /** Entries already scoped to this Space's visible rooms. */
  entries: readonly CrossRoomThreadIndexEntry[];
  /** Insertion-ordered room catalog for every visible room in the Space. */
  roomsById: ReadonlyMap<string, ThreadSearchRoom>;
  /** Rooms surviving the scope rules; empty means no matches. */
  allowedRoomIds: ReadonlySet<string>;
  filterState: ThreadFilterState;
  snoozeNow: number;
  quietNow?: number;
  filterNow?: number;
  viewerUserId?: string;
  userDisplayName?: (userId: string) => string | undefined;
  hasMindroomAgents: boolean;
  groupSections?: boolean;
  sectionOrder?: readonly CompactThreadSectionId[];
  pinnedKeys?: readonly string[];
  signalsOf?: (entry: CrossRoomThreadIndexEntry) => ThreadSignals | undefined;
  isThreadIgnored?: (entry: CrossRoomThreadIndexEntry) => boolean;
};

export type AllThreadsResult = {
  scopedTotalCount: number;
  ignoredCount: number;
  roomCounts: Map<string, number>;
  entryByKey: ReadonlyMap<string, CrossRoomThreadIndexEntry>;
  scopedRecords: ReadonlyMap<string, ThreadRecord>;
  orderedKeys: string[];
  sections: CompactThreadSection[];
  needsYouActivityTs?: ReadonlyMap<string, number>;
  nextQuietWakeTs?: number;
  nextFilterWakeTs?: number;
  statusCounts: StatusCounts;
  tagCounts: Record<string, number>;
  effectiveFilterState: ThreadFilterState;
};

export const canPromoteWaitingThread = (status: ThreadWorkflowStatus, now: number): boolean =>
  classifyThreadWorkflow(status, now) === 'later' && !isSnoozedAt(status.snoozedUntilTs, now);

/** Filters, counts, sorts, and optionally groups already-scoped threads belonging to a Matrix Space. */
export const filterAndSortMultiRoomThreads = ({
  entries,
  roomsById,
  allowedRoomIds,
  filterState,
  snoozeNow,
  quietNow = snoozeNow,
  filterNow = quietNow,
  viewerUserId,
  userDisplayName,
  hasMindroomAgents,
  groupSections = false,
  sectionOrder,
  pinnedKeys = [],
  signalsOf,
  isThreadIgnored,
}: FilterAndSortMultiRoomThreadsOptions): AllThreadsResult => {
  const roomCounts = new Map<string, number>();
  roomsById.forEach((_, roomId) => roomCounts.set(roomId, 0));
  const effective = projectThreadFilterState(filterState, hasMindroomAgents);
  const listed = listedThreadFilterState(effective, groupSections);
  const hideIgnored = effectiveIgnoredFilter(effective) === 'exclude';
  const searchTokens = normalizeThreadSearchText(effective.freeText).split(' ').filter(Boolean);
  const matcher = createCrossRoomThreadMatcher({
    state: listed,
    now: filterNow,
    roomsById,
    viewerUserId,
    userDisplayName,
    signalsOf,
  });

  // Re-key records by cross-room `entry.key` so shared single-room helpers cannot collide across rooms.
  const entryByKey = new Map<string, CrossRoomThreadIndexEntry>();
  const keyedRecordMap = new Map<string, ThreadRecord>();
  const scopedKeys: string[] = [];
  let ignoredCount = 0;
  for (const entry of entries) {
    const inScope = allowedRoomIds.has(entry.roomId);
    let { status } = entry.threadRecord;
    const ignored = isThreadIgnored?.(entry) ?? status.isIgnored ?? false;
    if (inScope && ignored) ignoredCount++;
    if (hideIgnored && ignored) continue;
    roomCounts.set(entry.roomId, (roomCounts.get(entry.roomId) ?? 0) + 1);
    if (!inScope) continue;

    if (ignored !== Boolean(status.isIgnored)) status = { ...status, isIgnored: ignored };
    if (canPromoteWaitingThread(status, snoozeNow)) {
      const signals = signalsOf?.(entry);
      if (signals && isWaitingOnYou(signals, entry)) {
        status = { ...status, hasWaitingSignal: true };
        if (signals.waitsUntil !== undefined) matcher.wakeAt(signals.waitsUntil);
      }
    }
    const cardEntry =
      status === entry.threadRecord.status
        ? entry
        : { ...entry, threadRecord: { ...entry.threadRecord, status } };
    entryByKey.set(entry.key, cardEntry);
    keyedRecordMap.set(entry.key, { ...entry.threadRecord, threadRootId: entry.key, status });
    scopedKeys.push(entry.key);
  }

  const statusCounts = computeThreadRecordStatusCounts(scopedKeys, keyedRecordMap, snoozeNow);
  const tagCounts = computeThreadRecordTagCounts(scopedKeys, keyedRecordMap);

  const searchMatchedKeys =
    searchTokens.length || matcher.active
      ? scopedKeys.filter((key) => {
          const entry = entryByKey.get(key)!;
          if (searchTokens.length > 0) {
            const roomName = roomsById.get(entry.roomId)?.name ?? entry.roomName;
            const haystack = normalizeThreadSearchText(`${entry.searchableText} ${roomName}`);
            if (!searchTokens.every((token) => haystack.includes(token))) return false;
          }
          return !matcher.active || matcher.matches(entry);
        })
      : scopedKeys;

  const isForUser = (key: string) => entryByKey.get(key)?.isForUser ?? false;
  // Text and Time already matched against the cross-room index's searchable text and activity.
  const recordFilter: ThreadFilterState = { ...listed, time: undefined, freeText: '' };
  const orderedKeys = [
    ...filterThreadRecordRootIds(
      searchMatchedKeys,
      recordFilter,
      keyedRecordMap,
      snoozeNow,
      isForUser
    ),
  ];

  const direction = effective.sortDirection === 'asc' ? 1 : -1;
  orderedKeys.sort((aKey, bKey) => {
    const a = entryByKey.get(aKey)!;
    const b = entryByKey.get(bKey)!;
    return (a.lastActivityTs - b.lastActivityTs) * direction || aKey.localeCompare(bKey);
  });

  const grouped = groupSections
    ? buildCompactThreadSections({
        threadRootIds: orderedKeys,
        recordMap: keyedRecordMap,
        entryOf: (key) => entryByKey.get(key),
        signalsOf: (entry) => signalsOf?.(entry),
        pinnedRootIds: pinnedKeys,
        now: snoozeNow,
        quietNow,
        sectionOrder,
      })
    : undefined;

  return {
    scopedTotalCount: scopedKeys.length,
    ignoredCount,
    roomCounts,
    entryByKey,
    scopedRecords: keyedRecordMap,
    orderedKeys,
    sections: grouped?.sections ?? [],
    needsYouActivityTs: grouped?.needsYouActivityTs,
    nextQuietWakeTs: grouped?.nextQuietWakeTs,
    nextFilterWakeTs: matcher.nextWakeTs(),
    statusCounts,
    tagCounts,
    effectiveFilterState: effective,
  };
};

export type ResolveComposerTargetRoomOptions = {
  activeRoomIds: readonly string[];
  sendableRoomIds: readonly string[];
  currentTargetRoomId?: string;
  hasDraft: boolean;
};

export type ComposerTargetResolution = {
  targetRoomId: string | undefined;
  destinationRoomIds: string[];
};

/** A draft for an unavailable destination stays parked; never redirect it to another room. */
export const resolveComposerTargetRoom = ({
  activeRoomIds,
  sendableRoomIds,
  currentTargetRoomId,
  hasDraft,
}: ResolveComposerTargetRoomOptions): ComposerTargetResolution => {
  const sendable = new Set(sendableRoomIds);
  const destinationRoomIds = activeRoomIds.filter((id) => sendable.has(id));
  if (hasDraft && currentTargetRoomId && !destinationRoomIds.includes(currentTargetRoomId)) {
    return { targetRoomId: undefined, destinationRoomIds };
  }
  return {
    targetRoomId:
      currentTargetRoomId && destinationRoomIds.includes(currentTargetRoomId)
        ? currentTargetRoomId
        : destinationRoomIds[0],
    destinationRoomIds,
  };
};
