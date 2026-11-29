import type { MatrixClient, Room } from 'matrix-js-sdk';
import type { RoomToParents } from '../../matrix/types/room';
import { getOrderedSpaceEntries } from '../../navigation/spaceRoomSections';
import { revealDirectionControls } from '../../ui/directional';

export type SwitchableSpaceItem = {
  room: Room;
  spaceId: string;
  name: string;
  depth: number;
};

/**
 * Ordered, cycle-safe list of joined spaces and subspaces for the All threads header switcher:
 * walks `railSpaceIds` with pre-order DFS over each space's joined subspaces (siblings sorted A-Z),
 * then sweeps any remaining joined spaces (parentless roots first, then cycles/orphans, A-Z).
 */
export const buildSwitchableSpaceItems = (
  mx: MatrixClient,
  railSpaceIds: readonly string[],
  joinedRoomIds: readonly string[],
  roomToParents: RoomToParents
): SwitchableSpaceItem[] =>
  getOrderedSpaceEntries(mx, railSpaceIds, joinedRoomIds, roomToParents).flatMap(
    ({ spaceId, depth }) => {
      const room = mx.getRoom(spaceId);
      if (!room) return [];
      return [{ room, spaceId, name: revealDirectionControls(room.name || room.roomId), depth }];
    }
  );
