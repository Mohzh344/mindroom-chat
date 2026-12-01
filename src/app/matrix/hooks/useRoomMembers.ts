import { useEffect, useRef, useState } from 'react';
import {
  ClientEvent,
  MatrixClient,
  MatrixEvent,
  Room,
  RoomMember,
  RoomMemberEvent,
} from 'matrix-js-sdk';
import { logger } from 'matrix-js-sdk/lib/logger';

const EMPTY_MEMBERS: RoomMember[] = [];

const knownMembers = (client: MatrixClient, roomId: string | undefined): RoomMember[] =>
  (roomId === undefined ? undefined : client.getRoom(roomId)?.getMembers()) ?? EMPTY_MEMBERS;

const sameMemberList = (previous: RoomMember[], next: RoomMember[]): boolean =>
  previous.length === next.length && previous.every((member, i) => member === next[i]);

/**
 * The members of a room, following membership, name and power changes. Starts with the members
 * the client already knows and loads the full list in the background (lazy-loaded rooms), once
 * the client knows the room. After a switch to another room, never the previous room's.
 */
export const useRoomMembers = (mx: MatrixClient, roomId: string | undefined): RoomMember[] => {
  const [members, setMembers] = useState(() => ({ roomId, list: knownMembers(mx, roomId) }));
  const connected = useRef(false);

  useEffect(() => {
    if (roomId === undefined) return undefined;
    let disposed = false;
    const refresh = (live = false) => {
      if (disposed) return;
      const list = knownMembers(mx, roomId);
      setMembers((prev) =>
        !live && prev.roomId === roomId && sameMemberList(prev.list, list) ? prev : { roomId, list }
      );
    };
    const loadMembers = (room: Room | null, reconnecting = false) => {
      // RoomMember objects mutate in place, so the same list can contain a new membership.
      refresh(reconnecting);
      room
        ?.loadMembersIfNeeded()
        .then(() => refresh())
        .catch((error: unknown) => {
          logger.warn('[useRoomMembers] Failed to load room members', error);
        });
    };
    // A room the client learns of later (a join or invite by sync) is in the store when Room fires,
    // so refresh() reads its members.
    const handleRoom = (room: Room) => {
      if (room.roomId === roomId) loadMembers(room);
    };
    const handleMemberEvent = (event: MatrixEvent | undefined, member?: RoomMember) => {
      const eventRoomId = event?.getRoomId() ?? member?.roomId;
      if (eventRoomId === roomId) refresh(true);
    };

    loadMembers(mx.getRoom(roomId), connected.current);
    connected.current = true;

    mx.on(ClientEvent.Room, handleRoom);
    mx.on(RoomMemberEvent.Membership, handleMemberEvent);
    mx.on(RoomMemberEvent.Name, handleMemberEvent);
    mx.on(RoomMemberEvent.PowerLevel, handleMemberEvent);
    return () => {
      disposed = true;
      mx.removeListener(ClientEvent.Room, handleRoom);
      mx.removeListener(RoomMemberEvent.Membership, handleMemberEvent);
      mx.removeListener(RoomMemberEvent.Name, handleMemberEvent);
      mx.removeListener(RoomMemberEvent.PowerLevel, handleMemberEvent);
    };
  }, [mx, roomId]);

  // Until the effect reads the new room's members, the state holds the previous room's.
  return members.roomId === roomId ? members.list : knownMembers(mx, roomId);
};
