import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import {
  RoomEvent,
  RoomStateEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type RoomState,
} from 'matrix-js-sdk';
import { StateEvent } from '../../matrix/types/room';
import { AsyncStatus, useAsyncCallback } from '../../lib/hooks/useAsyncCallback';
import { usePowerLevels } from '../../matrix/hooks/usePowerLevels';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useRoomCreators } from '../../matrix/hooks/useRoomCreators';
import { useForceUpdate } from '../../lib/hooks/useForceUpdate';
import { getStateEvent } from '../../matrix/room';
import {
  canPinRoomEvents,
  getPinnedEventIds,
  setRoomEventPinned,
  subscribePendingPins,
  getPendingPinsVersion,
  getPendingPinnedEventIds,
} from './threadPinning';
import { matchesEnum } from '../../lib/matchesEnum';

const EMPTY_PINNED_BY_ROOM: ReadonlyMap<string, string[]> = new Map();

const readRoomPinnedEventIds = (room: Room): string[] =>
  getPendingPinnedEventIds(room) ??
  getPinnedEventIds(getStateEvent(room, StateEvent.RoomPinnedEvents)?.getContent());

export const usePinnedEventIds = (room: Room): string[] => {
  const [stateVersion, refresh] = useForceUpdate();
  const suspendedRef = useRef(false);
  useEffect(() => {
    if (suspendedRef.current) {
      suspendedRef.current = false;
      refresh();
    }
    const handleState = (event: MatrixEvent) => {
      if (matchesEnum(event.getType(), StateEvent.RoomPinnedEvents) && event.getStateKey() === '')
        refresh();
    };
    room.on(RoomStateEvent.Events, handleState);
    room.on(RoomEvent.CurrentStateUpdated, refresh);
    return () => {
      suspendedRef.current = true;
      room.removeListener(RoomStateEvent.Events, handleState);
      room.removeListener(RoomEvent.CurrentStateUpdated, refresh);
    };
  }, [room, refresh]);
  const version = useSyncExternalStore(
    subscribePendingPins,
    getPendingPinsVersion,
    getPendingPinsVersion
  );
  return useMemo(() => {
    void version;
    void stateVersion;
    return readRoomPinnedEventIds(room);
  }, [room, version, stateVersion]);
};

export const usePinnedEventIdsByRoom = (
  mx: MatrixClient,
  rooms: readonly Room[],
  enabled = true
): ReadonlyMap<string, string[]> => {
  const [stateVersion, refresh] = useForceUpdate();
  const suspendedRef = useRef(false);
  useEffect(() => {
    if (!enabled || rooms.length === 0) return undefined;
    if (suspendedRef.current) {
      suspendedRef.current = false;
      refresh();
    }
    const roomIds = new Set(rooms.map((room) => room.roomId));
    const handleState = (event: MatrixEvent, state: RoomState) => {
      if (
        roomIds.has(state.roomId) &&
        matchesEnum(event.getType(), StateEvent.RoomPinnedEvents) &&
        event.getStateKey() === ''
      )
        refresh();
    };
    const handleReset = (room?: Room) => {
      if (room && roomIds.has(room.roomId)) refresh();
    };
    mx.on(RoomStateEvent.Events, handleState);
    mx.on(RoomEvent.TimelineReset, handleReset);
    return () => {
      suspendedRef.current = true;
      mx.removeListener(RoomStateEvent.Events, handleState);
      mx.removeListener(RoomEvent.TimelineReset, handleReset);
    };
  }, [enabled, mx, refresh, rooms]);
  const version = useSyncExternalStore(
    subscribePendingPins,
    getPendingPinsVersion,
    getPendingPinsVersion
  );
  return useMemo(() => {
    void version;
    void stateVersion;
    if (rooms.length === 0) return EMPTY_PINNED_BY_ROOM;
    let pinnedByRoom: Map<string, string[]> | undefined;
    rooms.forEach((room) => {
      const ids = readRoomPinnedEventIds(room);
      if (ids.length === 0) return;
      pinnedByRoom ??= new Map();
      pinnedByRoom.set(room.roomId, ids);
    });
    return pinnedByRoom ?? EMPTY_PINNED_BY_ROOM;
  }, [rooms, version, stateVersion]);
};

export const useThreadPinning = (room: Room) => {
  const mx = useMatrixClient();
  const powers = usePowerLevels(room);
  const creators = useRoomCreators(room);
  const pinnedEventIds = usePinnedEventIds(room);
  const [state, updatePin] = useAsyncCallback(
    useCallback(
      (eventId: string, pinned: boolean) => setRoomEventPinned(mx, room, eventId, pinned),
      [mx, room]
    )
  );
  const setPinned = useCallback(
    (eventId: string, pinned: boolean) => {
      return updatePin(eventId, pinned).then(
        () => true,
        () => false
      );
    },
    [updatePin]
  );
  return {
    pinnedEventIds,
    canPin: canPinRoomEvents(creators, powers, mx.getSafeUserId()),
    setPinned,
    updating: state.status === AsyncStatus.Loading,
    error: state.status === AsyncStatus.Error ? state.error : undefined,
  };
};
