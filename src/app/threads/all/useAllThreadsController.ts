import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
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
import { isThreadIgnoredIn } from '../../event-store/threads/threadIgnoreLookup';
import { isConfirmedMatrixEventId } from '../../event-store/threads/threadRouteUtils';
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
import { useThreadTimeNow } from '../../threads/overview/useThreadTimeNow';
import { useThreadSortFreezeController } from '../../threads/overview/threadSortFreezeController';
import { useSnoozeNow } from '../../threads/tags/useSnoozeNow';
import type { ScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import type { AllThreadsEmptyKey } from './AllThreadsList';
import { canPromoteWaitingThread, filterAndSortMultiRoomThreads } from './allThreadsModel';
import { buildRoomScopeGroups, resolveScopeRoomIds } from './roomScopeGroups';
import { getAllThreadsScopeKey, type AllThreadsScope } from './roomCatalog';
import { mergeMultiRoomThreadEntries } from './standaloneThreadEntries';
import { useAllThreadsRooms } from './useAllThreadsRooms';
import { useVisibleThreadMembers } from './useVisibleThreadMembers';
import { useWaitingSignalsVersion } from './useWaitingSignalsVersion';
import { useDebouncedThreadSearch } from './useDebouncedThreadSearch';

const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const EMPTY_PINNED_KEYS: readonly string[] = [];
const spaceThreadsScrollMemories = new WeakMap<MatrixClient, ScrollAnchorMemory>();
const getSpaceThreadsScrollMemory = (mx: MatrixClient): ScrollAnchorMemory => {
  let memory = spaceThreadsScrollMemories.get(mx);
  if (!memory) spaceThreadsScrollMemories.set(mx, (memory = new Map()));
  return memory;
};

export function useAllThreadsController(scope: AllThreadsScope, syncPending = false) {
  const scopeKey = getAllThreadsScopeKey(scope);
  const spaceId = scope.kind === 'space' ? scope.space.roomId : undefined;
  const mx = useMatrixClient();
  const myUserId = mx.getSafeUserId();
  const paused = usePanePaused();
  const ignoredUsers = useIgnoredUsers();
  const ignoredUsersSet = useMemo(() => new Set(ignoredUsers), [ignoredUsers]);
  const { navigateRoom, navigateRoomThread } = useRoomNavigate();

  const {
    conversationRooms,
    roomsById,
    rooms,
    roomIds,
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
  const { items: sidebarItems } = useShownSidebarItems();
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
    if (!sectionsEnabled || pinnedByRoom.size === 0) return EMPTY_PINNED_KEYS;
    const keys: string[] = [];
    pinnedByRoom.forEach((ids, roomId) => {
      for (let i = ids.length - 1; i >= 0; i -= 1) {
        keys.push(getCrossRoomThreadIndexKey(roomId, ids[i]!));
      }
    });
    return keys;
  }, [pinnedByRoom, sectionsEnabled]);
  const [quietClock, setQuietClock] = useState(() => ({
    enabled: sectionsEnabled,
    now: Date.now(),
  }));
  if (quietClock.enabled !== sectionsEnabled) {
    setQuietClock({
      enabled: sectionsEnabled,
      now: sectionsEnabled ? Date.now() : quietClock.now,
    });
  }

  const scopeGroups = useMemo(
    () =>
      buildRoomScopeGroups({
        mx,
        spaceId,
        railSpaceIds: sidebarItems.flatMap((item) =>
          typeof item === 'string' ? [item] : item.content
        ),
        visibleRoomIds: visibleIds,
        parents,
        rooms,
      }),
    [mx, parents, rooms, sidebarItems, spaceId, visibleIds]
  );
  const allowedRoomIds = useMemo(
    () => resolveScopeRoomIds(filterState.scope, orderedRoomIds, scopeGroups.roomIdsByRule),
    [filterState.scope, orderedRoomIds, scopeGroups.roomIdsByRule]
  );
  const activeRoomIds = useMemo(() => [...allowedRoomIds], [allowedRoomIds]);
  const waitingFilter = isRestrictedTriState(filterState.waiting);
  const hydrateForSearch =
    filterState.fromTerms?.some(({ value }) => value.toLowerCase() !== 'me') ?? false;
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

  const allEntries = useMemo(
    () =>
      measureDeepTracePhase('spaceThreads.collect', () =>
        mergeMultiRoomThreadEntries(indexSnapshot.entries, standalone, roomIds, ignoredUsersSet)
      ),
    [ignoredUsersSet, indexSnapshot.entries, roomIds, standalone]
  );
  const snoozeNow = useSnoozeNow(
    useMemo(() => allEntries.map((entry) => entry.snoozedUntilTs), [allEntries])
  );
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
      if (allowedRoomIds.has(roomId) && canPromoteWaitingThread(threadRecord.status, snoozeNow)) {
        ids.add(roomId);
      }
    }
    return [...ids];
  }, [activeRoomIds, allEntries, allowedRoomIds, snoozeNow, waitingFilter]);
  const waitingSignalsVersion = useWaitingSignalsVersion(mx, waitingRoomIds, !paused);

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
        pinnedKeys,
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
    pinnedKeys,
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

  const nextWakeTs = Math.min(
    result.nextQuietWakeTs ?? Infinity,
    result.nextFilterWakeTs ?? Infinity
  );
  useEffect(() => {
    if (paused || !Number.isFinite(nextWakeTs)) return undefined;
    const timer = setTimeout(
      () => setQuietClock({ enabled: sectionsEnabled, now: Date.now() }),
      Math.max(0, Math.min(nextWakeTs - Date.now(), MAX_TIMEOUT_MS))
    );
    return () => clearTimeout(timer);
  }, [nextWakeTs, paused, quietClock.now, sectionsEnabled]);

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

  const commitFilter = useCallback(
    (mutate: (prev: ThreadFilterState) => ThreadFilterState) =>
      setFilterState((prev) => mutate(prev ?? defaultFilterState)),
    [defaultFilterState, setFilterState]
  );
  const {
    update: updateFilter,
    search,
    clear: clearPendingSearch,
    read: readPendingSearch,
  } = useDebouncedThreadSearch(commitFilter, hasMindroomAgents, true);
  const applyView = (state: ThreadFilterState) => {
    clearPendingSearch();
    setThreadSortFreezeState(null);
    setFilterState(state);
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
    !syncPending &&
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
    mx,
    myUserId,
    threadMembers,
    paused,
    scopeKey,
    rooms,
    roomsById,
    scopeGroups,
    hasMindroomAgents,
    result,
    activeRoomIds,
    displayKeys,
    compactSections,
    pinnedByRoom,
    sectionsEnabled,
    snoozeNow,
    metaVersion,
    isSettled,
    showLoading,
    allIgnored,
    emptyKey,
    unfilteredThreadCount: allEntries.length,
    effectiveSortFreezeState,
    sortControlSignature,
    setThreadSortFreezeState,
    updateFilter,
    updateCompactSections,
    resetFilters,
    applyView,
    getCurrentViewState,
    search,
    handleOpenThread,
    handleThreadCreated,
    scrollMemory: getSpaceThreadsScrollMemory(mx),
  };
}
