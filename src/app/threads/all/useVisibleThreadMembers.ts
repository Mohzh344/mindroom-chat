import { useCallback, useMemo, useState } from 'react';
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
  const [mountedRooms, setMountedRooms] = useState<ReadonlyMap<string, number>>(() => new Map());
  const onRoomMounted = useCallback((id: string) => {
    const update = (delta: number) =>
      setMountedRooms((prev) => {
        const next = new Map(prev);
        const count = (prev.get(id) ?? 0) + delta;
        if (count === 0) next.delete(id);
        else next.set(id, count);
        return next;
      });
    update(1);
    return () => update(-1);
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
    const visibleIds = [...mountedRooms.keys()];
    return hydratePeople
      ? [...visibleIds, ...memberLookupRooms.map((room) => room.roomId)]
      : visibleIds;
  }, [activeRoomIds, hydrateForSearch, hydratePeople, memberLookupRooms, mountedRooms, paused]);
  const loadedMembersVersion = useLoadedRoomMembers(mx, ids);
  return { memberLookupRooms, hydratePeopleRooms, loadedMembersVersion, onRoomMounted };
};
