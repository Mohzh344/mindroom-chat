import type { MatrixEvent } from 'matrix-js-sdk/lib/models/event';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import { useEffect, useMemo } from 'react';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { usePowerLevels } from '../../matrix/hooks/usePowerLevels';
import { useRoomCreators } from '../../matrix/hooks/useRoomCreators';
import { useRoomPermissions } from '../../matrix/hooks/useRoomPermissions';
import { useStateEvents } from '../../matrix/hooks/useStateEvents';
import {
  type TagMetadata,
  isThreadResolved,
  MINDROOM_THREAD_TAGS_EVENT,
  type ThreadTagsContent,
} from '../../event-store/threads/threadTags';
import { buildThreadTagSnapshotMap, type ThreadTagSnapshot } from './threadTagSnapshots';
import {
  getPendingThreadTagRootIds,
  settlePendingThreadTags,
  usePendingThreadTagsVersion,
  withPendingThreadTags,
} from './threadTagPending';
import { useMutateThreadTags } from './useMutateThreadTags';
import { usePinnedEventIds } from '../../event-store/threads/useThreadPinning';

// ─── Resolution state types ─────────────────────────────────────────────────

export type ThreadResolutionState = {
  event?: MatrixEvent;
  tags: Record<string, TagMetadata> | null;
  isResolved: boolean;
  isPending: boolean;
};

const unresolvedState: ThreadResolutionState = {
  tags: null,
  isResolved: false,
  isPending: false,
};
const baseResolutionMapCache = new WeakMap<MatrixEvent[], Map<string, ThreadResolutionState>>();

// ─── Internal helpers ────────────────────────────────────────────────────────

const getThreadResolutionState = (snapshot?: ThreadTagSnapshot): ThreadResolutionState => {
  if (snapshot && Object.keys(snapshot.content.tags).length > 0) {
    return {
      event: undefined,
      tags: snapshot.content.tags,
      isResolved: snapshot.isResolved,
      isPending: false,
    };
  }

  return unresolvedState;
};

const getBaseResolutionMap = (events: MatrixEvent[]): Map<string, ThreadResolutionState> => {
  const cached = baseResolutionMapCache.get(events);
  if (cached) {
    return cached;
  }

  const snapshots = buildThreadTagSnapshotMap(events);
  const map = new Map<string, ThreadResolutionState>();
  snapshots.forEach((snapshot, threadRootId) => {
    map.set(threadRootId, getThreadResolutionState(snapshot));
  });

  baseResolutionMapCache.set(events, map);
  return map;
};

const applyPending = (
  state: ThreadResolutionState,
  pending?: ThreadTagsContent
): ThreadResolutionState => {
  if (!pending) return state;
  const tags = Object.keys(pending.tags).length > 0 ? pending.tags : null;
  return {
    ...state,
    tags,
    isResolved: isThreadResolved(pending),
    isPending: true,
  };
};

// ─── Hooks (pending version) ────────────────────────────────────────────────

const usePendingVersion = usePendingThreadTagsVersion;

// ─── Public hooks ───────────────────────────────────────────────────────────

export const useThreadResolution = (room: Room, threadRootId?: string): ThreadResolutionState => {
  const resolutionMap = useRoomThreadResolutionMap(room);

  return useMemo(
    () => (threadRootId ? (resolutionMap.get(threadRootId) ?? unresolvedState) : unresolvedState),
    [resolutionMap, threadRootId]
  );
};

export const useRoomThreadResolutionMap = (room: Room): Map<string, ThreadResolutionState> => {
  const events = useStateEvents(room, MINDROOM_THREAD_TAGS_EVENT);
  const pinnedEventIds = usePinnedEventIds(room);
  const pVersion = usePendingVersion();
  const pendingRootIds = useMemo(
    () => getPendingThreadTagRootIds(room.roomId),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [room.roomId, pVersion]
  );

  const resolutionMap = useMemo(() => {
    return getBaseResolutionMap(events);
  }, [events]);

  useEffect(() => {
    pendingRootIds.forEach((threadRootId) => {
      const actual = resolutionMap.get(threadRootId);
      settlePendingThreadTags(room.roomId, threadRootId, { tags: actual?.tags ?? {} });
    });
  }, [pendingRootIds, resolutionMap, room.roomId]);

  return useMemo(() => {
    if (pendingRootIds.length === 0 && pinnedEventIds.length === 0) return resolutionMap;

    const next = new Map<string, ThreadResolutionState>(resolutionMap);
    pendingRootIds.forEach((threadRootId) => {
      const current = next.get(threadRootId) ?? unresolvedState;
      const live = { tags: current.tags ?? {} };
      const pending = withPendingThreadTags(room.roomId, threadRootId, live);
      next.set(threadRootId, applyPending(current, pending));
    });
    pinnedEventIds.forEach((threadRootId) => {
      const current = next.get(threadRootId);
      if (current?.isResolved) next.set(threadRootId, { ...current, isResolved: false });
    });
    return next;
  }, [pendingRootIds, resolutionMap, pinnedEventIds, room.roomId]);
};

export const useCanToggleThreadTags = (room: Room): boolean => {
  const myUserId = useMatrixClient().getSafeUserId();
  const roomCreators = useRoomCreators(room);
  const roomPowerLevels = usePowerLevels(room);
  const permissions = useRoomPermissions(roomCreators, roomPowerLevels);
  return permissions.stateEvent(MINDROOM_THREAD_TAGS_EVENT, myUserId);
};

export const useToggleThreadResolution = (room: Room) => {
  const { setResolved, unsnooze, updating, updatingThreadRootIds, error } =
    useMutateThreadTags(room);
  const canToggle = useCanToggleThreadTags(room);

  return {
    canToggle,
    setResolved,
    unsnooze,
    updating,
    updatingThreadRootIds,
    error: error ?? undefined,
  };
};
