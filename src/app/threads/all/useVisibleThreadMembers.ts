import { useCallback, useMemo, useRef, useState } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { useLoadedRoomMembers } from '../../matrix/hooks/useLoadedRoomMembers';
import type { ThreadRoomItem } from './roomCatalog';

const NO_ROOMS: readonly string[] = [];

/** Only rendered cards need profiles on first paint; the People picker can request the rest. */
export const useVisibleThreadMembers = ({
  mx,
  rooms,
  activeRoomIds,
  paused,
  hydrateForSearch,
}: {
  mx: MatrixClient;
  rooms: readonly ThreadRoomItem[];
  activeRoomIds: readonly string[];
  paused: boolean;
  hydrateForSearch: boolean;
}) => {
  const countsRef = useRef<Map<string, number>>(new Map());
  const [mountedRoomIds, setMountedRoomIds] = useState<readonly string[]>(NO_ROOMS);
  const onRoomMounted = useCallback((id: string) => {
    const counts = countsRef.current;
    const syncMountedRooms = () => {
      setMountedRoomIds((prev) => {
        if (prev.length === counts.size && prev.every((roomId) => counts.has(roomId))) return prev;
        return counts.size === 0 ? NO_ROOMS : [...counts.keys()];
      });
    };
    const count = counts.get(id) ?? 0;
    counts.set(id, count + 1);
    if (count === 0) syncMountedRooms();
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const remaining = counts.get(id)! - 1;
      if (remaining === 0) {
        counts.delete(id);
        syncMountedRooms();
      } else counts.set(id, remaining);
    };
  }, []);
  const [hydratePeople, setHydratePeople] = useState(false);
  const hydratePeopleRooms = useCallback(() => setHydratePeople(true), []);
  const memberLookupRooms = useMemo(() => {
    const active = new Set(activeRoomIds);
    return [
      ...rooms.filter((item) => active.has(item.room.roomId)),
      ...rooms.filter((item) => !active.has(item.room.roomId)),
    ].map((item) => item.room);
  }, [activeRoomIds, rooms]);
  const ids = useMemo(() => {
    if (paused) return NO_ROOMS;
    if (hydrateForSearch) return activeRoomIds;
    return hydratePeople
      ? [...mountedRoomIds, ...memberLookupRooms.map((room) => room.roomId)]
      : mountedRoomIds;
  }, [activeRoomIds, hydrateForSearch, hydratePeople, memberLookupRooms, mountedRoomIds, paused]);
  const loadedMembersVersion = useLoadedRoomMembers(mx, ids);
  return { memberLookupRooms, hydratePeopleRooms, loadedMembersVersion, onRoomMounted };
};
