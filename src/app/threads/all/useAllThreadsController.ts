import { useCallback, useMemo, useState } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { getSpaceThreadsDraftKey, spaceThreadsHasDraftAtom } from '../../composer/roomInputDrafts';
import { measureDeepTracePhase } from '../../diagnostics/deepTrace';
import {
  applyFrozenThreadOrder,
  createDefaultThreadFilterState,
  createThreadSortControlSignature,
  effectiveIgnoredFilter,
  showsFilteredEmptyState,
  type ThreadFilterState,
  type ThreadSortFreezeState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { isRestrictedTriState } from '../../event-store/threads/threadCrossRoomFilters';
import { hasThreadScopeRules } from '../../event-store/threads/threadFilterScope';
import { isThreadIgnoredIn } from '../../event-store/threads/threadIgnoreLookup';
import { isConfirmedMatrixEventId } from '../../event-store/threads/threadRouteUtils';
import { isRestingLater } from '../../event-store/threads/threadWorkflow';
import {
  collectWorkflowWakeTimes,
  overlayCrossRoomTriggers,
} from '../../event-store/threads/threadWorkflowOverlay';
import { useAllRoomTriggers } from '../../triggers/useClientTriggers';
import { usePinnedEventIdsByRoom } from '../../event-store/threads/useThreadPinning';
import { usePanePaused } from '../../lib/hooks/usePaneCollapsed';
import { useIgnoredUsers } from '../../matrix/hooks/useIgnoredUsers';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { getRoomThreadMode } from '../../matrix/protocol/roomThreadMode';
import { useShownSidebarItems } from '../../navigation/sidebarSpaces';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { effectiveIgnoredThreadsAtom } from '../../preferences/roamingIgnoredThreads';
import {
  crossRoomThreadIndexAtom,
  getCrossRoomThreadIndexKey,
} from '../../threads/cross-room/crossRoomThreadIndex';
import { getThreadSignalsReader } from '../../threads/cross-room/threadSignalsReader';
import { getCompactRoomSectionsAtom } from '../../threads/overview/compactRoomSections';
import { roomThreadFilterAtomFamily } from '../../threads/overview/roomThreadFilterState';
import { useDebouncedThreadSearch } from '../../threads/overview/useDebouncedThreadSearch';
import { useQuietClock, useQuietClockDeadline } from '../../threads/overview/useQuietClock';
import { useThreadTimeNow } from '../../threads/overview/useThreadTimeNow';
import { useThreadSortFreezeController } from '../../threads/overview/threadSortFreezeController';
import { useSnoozeNow } from '../../threads/tags/useSnoozeNow';
import type { ScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import type { AllThreadsEmptyKey } from './AllThreadsList';
import { filterAndSortMultiRoomThreads } from './allThreadsModel';
import { buildRoomScopeGroups, resolveScopeRoomIds } from './roomScopeGroups';
import { getAllThreadsScopeKey, type AllThreadsScope } from './roomCatalog';
import { mergeMultiRoomThreadEntries } from './standaloneThreadEntries';
import { useAllThreadsRooms } from './useAllThreadsRooms';
import { useVisibleThreadMembers } from './useVisibleThreadMembers';
import { useRoomSignalsVersion } from '../cross-room/useWaitingSignals';
import { useWorkflowDeadline } from '../cross-room/useWorkflowDeadline';

const EMPTY_PINNED_KEYS: readonly string[] = [];
const spaceThreadsScrollMemories = new WeakMap<MatrixClient, ScrollAnchorMemory>();
const getSpaceThreadsScrollMemory = (mx: MatrixClient): ScrollAnchorMemory => {
  let memory = spaceThreadsScrollMemories.get(mx);
  if (!memory) spaceThreadsScrollMemories.set(mx, (memory = new Map()));
  return memory;
};

export function useAllThreadsController(scope: AllThreadsScope) {
  const scopeKey = getAllThreadsScopeKey(scope);
  const spaceId = scope.kind === 'space' ? scope.space.roomId : undefined;
  const mx = useMatrixClient();
  const myUserId = mx.getSafeUserId();
  const draftKey = getSpaceThreadsDraftKey(myUserId, scopeKey);
  const hasDraft = useAtomValue(useMemo(() => spaceThreadsHasDraftAtom(draftKey), [draftKey]));
  const paused = usePanePaused();
  const ignoredUsers = useIgnoredUsers();
  const ignoredUsersSet = useMemo(() => new Set(ignoredUsers), [ignoredUsers]);
  const { navigateRoom, navigateRoomThread } = useRoomNavigate();

  const {
    conversationRooms,
    roomsById,
    rooms,
    roomById,
    orderedRoomIds,
    visibleIds,
    parents,
    hasMindroomAgents,
    threadListsSettled,
    metaVersion,
    standalone,
  } = useAllThreadsRooms(scope, paused);

  const [threadSortFreezeState, setThreadSortFreezeState] = useState<ThreadSortFreezeState | null>(
    null
  );

  const indexSnapshot = useAtomValue(crossRoomThreadIndexAtom);
  const ignoredThreads = useAtomValue(effectiveIgnoredThreadsAtom);
  const { railSpaceIds } = useShownSidebarItems();
  const [storedFilterState, setFilterState] = useAtom(
    useMemo(() => roomThreadFilterAtomFamily(myUserId, scopeKey), [myUserId, scopeKey])
  );
  const defaultFilterState = useMemo(() => createDefaultThreadFilterState(), []);
  const filterState = storedFilterState ?? defaultFilterState;
  const [compactSections, updateCompactSections] = useAtom(
    useMemo(() => getCompactRoomSectionsAtom(myUserId), [myUserId])
  );
  const sectionsEnabled = hasMindroomAgents && compactSections.on;
  const pinnedByRoom = usePinnedEventIdsByRoom(mx, conversationRooms, !paused);
  const pinnedKeys = useMemo(() => {
    if (pinnedByRoom.size === 0) return EMPTY_PINNED_KEYS;
    const keys: string[] = [];
    pinnedByRoom.forEach((ids, roomId) => {
      for (let i = ids.length - 1; i >= 0; i -= 1) {
        keys.push(getCrossRoomThreadIndexKey(roomId, ids[i]!));
      }
    });
    return keys;
  }, [pinnedByRoom]);
  const sectionPinnedKeys = sectionsEnabled ? pinnedKeys : EMPTY_PINNED_KEYS;
  const quietClock = useQuietClock(sectionsEnabled);

  const scopeGroups = useMemo(
    () =>
      buildRoomScopeGroups({
        mx,
        spaceId,
        railSpaceIds,
        visibleRoomIds: visibleIds,
        parents,
        rooms,
      }),
    [mx, parents, railSpaceIds, rooms, spaceId, visibleIds]
  );
  const allowedRoomIds = useMemo(
    () => resolveScopeRoomIds(filterState.scope, orderedRoomIds, scopeGroups.roomIdsByRule),
    [filterState.scope, orderedRoomIds, scopeGroups.roomIdsByRule]
  );
  const activeRoomIds = useMemo(() => [...allowedRoomIds], [allowedRoomIds]);
  const waitingFilter = isRestrictedTriState(filterState.waiting);
  const hydrateForSearch =
    !!filterState.freeText.trim() ||
    !!filterState.fromTerms?.some(({ value }) => value.toLowerCase() !== 'me');
  const threadMembers = useVisibleThreadMembers({
    mx,
    rooms,
    activeRoomIds,
    paused,
    hydrateForSearch,
  });
  // Ordinary card hydration must not redo filter/sort work. `from:` can resolve new names.
  const searchMemberVersion = hydrateForSearch ? threadMembers.loadedMembersVersion : 0;
  const searchMetaVersion = hydrateForSearch ? metaVersion : 0;

  const mergedEntries = useMemo(
    () =>
      measureDeepTracePhase('spaceThreads.collect', () =>
        mergeMultiRoomThreadEntries(indexSnapshot.entries, standalone, roomById, ignoredUsersSet)
      ),
    [ignoredUsersSet, indexSnapshot.entries, roomById, standalone]
  );
  const triggers = useAllRoomTriggers(!paused);
  const snoozeNow = useSnoozeNow(
    useMemo(() => collectWorkflowWakeTimes(mergedEntries, triggers), [mergedEntries, triggers])
  );
  const allEntries = useMemo(
    () => overlayCrossRoomTriggers(mergedEntries, triggers, snoozeNow),
    [mergedEntries, triggers, snoozeNow]
  );
  const roomLatestActivityTs = useMemo(() => {
    const latest = new Map<string, number>();
    for (const { roomId, lastActivityTs } of allEntries) {
      latest.set(roomId, Math.max(latest.get(roomId) ?? 0, lastActivityTs));
    }
    return latest;
  }, [allEntries]);
  const quietNow = Math.max(snoozeNow, quietClock.now);
  const activity = useMemo(
    () =>
      filterState.time
        ? allEntries
            .filter(({ roomId }) => allowedRoomIds.has(roomId))
            .map(({ lastActivityTs }) => lastActivityTs || undefined)
        : [],
    [allEntries, allowedRoomIds, filterState.time]
  );
  const timeNow = useThreadTimeNow(filterState.time, activity, paused);
  // Outside the Waiting filter, only follow rooms whose Later bucket can change on an answer.
  const waitingRoomIds = useMemo(() => {
    if (waitingFilter) return activeRoomIds;
    const ids = new Set<string>();
    for (const { roomId, threadRecord } of allEntries) {
      if (allowedRoomIds.has(roomId) && isRestingLater(threadRecord.status, snoozeNow)) {
        ids.add(roomId);
      }
    }
    return [...ids];
  }, [activeRoomIds, allEntries, allowedRoomIds, snoozeNow, waitingFilter]);
  const { version: waitingSignalsVersion, refresh: refreshWaitingSignals } = useRoomSignalsVersion(
    mx,
    waitingRoomIds,
    { enabled: !paused }
  );

  const result = useMemo(() => {
    void searchMemberVersion;
    void searchMetaVersion;
    void waitingSignalsVersion;
    const filterNow = Math.max(timeNow, Date.now());
    return measureDeepTracePhase('spaceThreads.filterSort', () =>
      filterAndSortMultiRoomThreads({
        entries: allEntries,
        roomsById,
        allowedRoomIds,
        filterState,
        snoozeNow,
        quietNow,
        filterNow,
        viewerUserId: myUserId,
        userDisplayName: (id) => mx.getUser?.(id)?.displayName,
        hasMindroomAgents,
        groupSections: sectionsEnabled,
        sectionOrder: compactSections.order,
        pinnedKeys: sectionPinnedKeys,
        isThreadIgnored: ({ roomId, threadRootId, threadRecord }) =>
          isThreadIgnoredIn(mx, ignoredThreads, roomId, threadRootId, threadRecord),
        signalsOf: (entry) => {
          const room = roomsById.get(entry.roomId)?.room;
          return room
            ? getThreadSignalsReader(mx).read(room, entry, myUserId, filterNow)
            : undefined;
        },
      })
    );
  }, [
    allEntries,
    allowedRoomIds,
    filterState,
    hasMindroomAgents,
    ignoredThreads,
    mx,
    myUserId,
    sectionPinnedKeys,
    quietNow,
    compactSections.order,
    roomsById,
    sectionsEnabled,
    searchMemberVersion,
    searchMetaVersion,
    snoozeNow,
    waitingSignalsVersion,
    timeNow,
  ]);

  useWorkflowDeadline(refreshWaitingSignals, paused ? undefined : result.nextFilterWakeTs);
  useQuietClockDeadline(quietClock, paused ? undefined : result.nextQuietWakeTs);

  const sortControlSignature = useMemo(
    () =>
      `${createThreadSortControlSignature({
        state: result.effectiveFilterState,
        viewMode: 'compact',
      })}|${activeRoomIds.join(',')}`,
    [activeRoomIds, result.effectiveFilterState]
  );
  const effectiveSortFreezeState = !sectionsEnabled ? threadSortFreezeState : null;
  useThreadSortFreezeController({
    activeLiveOverviewThreadRootIds: result.orderedKeys,
    setThreadSortFreezeState,
    threadId: undefined,
    threadSortControlSignature: sortControlSignature,
    threadSortFreezeState: effectiveSortFreezeState,
  });
  const displayKeys = useMemo(
    () =>
      effectiveSortFreezeState && effectiveSortFreezeState.controlSignature === sortControlSignature
        ? applyFrozenThreadOrder(effectiveSortFreezeState.orderedRootIds, result.orderedKeys)
        : result.orderedKeys,
    [effectiveSortFreezeState, result.orderedKeys, sortControlSignature]
  );

  const { entryByKey } = result;
  const agentFilter = result.effectiveFilterState.agent;
  const matchedRoomIds = useMemo(() => {
    if (!isRestrictedTriState(agentFilter)) return undefined;
    const ids = new Set<string>();
    for (const key of displayKeys) {
      const entry = entryByKey.get(key);
      if (entry) ids.add(entry.roomId);
    }
    return ids;
  }, [agentFilter, displayKeys, entryByKey]);

  const commitFilter = useCallback(
    (mutate: (prev: ThreadFilterState) => ThreadFilterState) =>
      setFilterState((prev) => mutate(prev ?? defaultFilterState)),
    [defaultFilterState, setFilterState]
  );
  const {
    update: updateFilter,
    search,
    flush: flushSearch,
    clear: clearPendingSearch,
    read: readPendingSearch,
  } = useDebouncedThreadSearch(commitFilter, hasMindroomAgents, { crossRoom: true, delayMs: 250 });
  const [searchResetKey, setSearchResetKey] = useState(0);
  const applyView = (state: ThreadFilterState) => {
    clearPendingSearch();
    setThreadSortFreezeState(null);
    setFilterState(state);
    setSearchResetKey((key) => key + 1);
  };
  const resetFilters = () => applyView(createDefaultThreadFilterState());
  const getCurrentViewState = () => readPendingSearch(result.effectiveFilterState);
  const handleOpenThread = useCallback(
    (roomId: string, threadRootId: string) =>
      navigateRoomThread(roomId, threadRootId, undefined, { returnToOrigin: true }),
    [navigateRoomThread]
  );
  const handleThreadCreated = useCallback(
    (roomId: string, eventId: string) => {
      if (getRoomThreadMode(mx.getRoom(roomId)) === 'room') {
        if (isConfirmedMatrixEventId(eventId)) navigateRoom(roomId, eventId);
        else navigateRoom(roomId);
        return;
      }
      navigateRoomThread(roomId, eventId, undefined, { returnToOrigin: true });
    },
    [mx, navigateRoom, navigateRoomThread]
  );

  const isSettled =
    indexSnapshot.bootstrapped &&
    threadListsSettled &&
    orderedRoomIds.every((id) => standalone.has(id));
  const showLoading =
    !isSettled && result.scopedTotalCount === 0 && (!filterState.scope || activeRoomIds.length > 0);
  // A filter that matches no visible threads is not the same as hiding the whole scope.
  const allIgnored =
    isSettled &&
    result.scopedTotalCount === 0 &&
    result.ignoredCount > 0 &&
    effectiveIgnoredFilter(result.effectiveFilterState) === 'exclude';
  const overviewShowsFilteredEmpty = showsFilteredEmptyState(
    displayKeys.length,
    result.scopedTotalCount,
    result.effectiveFilterState
  );
  const emptyKey: AllThreadsEmptyKey | undefined =
    showLoading || allIgnored || overviewShowsFilteredEmpty
      ? undefined
      : conversationRooms.length === 0
        ? 'no-rooms'
        : allEntries.length === 0
          ? 'no-threads'
          : displayKeys.length === 0
            ? 'no-matching'
            : undefined;

  return {
    myUserId,
    threadMembers,
    scopeKey,
    scopeActive: hasThreadScopeRules(result.effectiveFilterState.scope),
    draftKey,
    hasDraft,
    rooms,
    roomsById,
    scopeGroups,
    hasMindroomAgents,
    result,
    activeRoomIds,
    displayKeys,
    matchedRoomIds,
    roomLatestActivityTs,
    compactSections,
    pinnedKeys,
    sectionsEnabled,
    snoozeNow,
    metaVersion,
    isSettled,
    showLoading,
    allIgnored,
    emptyKey,
    effectiveSortFreezeState,
    sortControlSignature,
    setThreadSortFreezeState,
    updateFilter,
    updateCompactSections,
    resetFilters,
    applyView,
    getCurrentViewState,
    search,
    flushSearch,
    searchResetKey,
    handleOpenThread,
    handleThreadCreated,
    scrollMemory: getSpaceThreadsScrollMemory(mx),
  };
}
