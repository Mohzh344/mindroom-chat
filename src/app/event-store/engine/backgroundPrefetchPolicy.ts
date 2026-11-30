import {
  EventType,
  JoinRule,
  KnownMembership,
  NotificationCountType,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { parseDirectRoomIds } from '../../matrix/directRooms';
import { getSpaceChildIds } from '../../matrix/spaceChildren';
import { CURRENT_ROOM_DEEP_HISTORY_TARGET, type PrefetchScope } from './prefetchPolicy';

export const PRIVATE_ROOM_MAX_MEMBERS = 100;
export const RESTRICTED_ROOM_MAX_MEMBERS = 50;
export const ROOM_AUTO_PREFETCH_MAX_EVENTS = CURRENT_ROOM_DEEP_HISTORY_TARGET;
export const ROOM_AUTO_PREFETCH_MAX_TEXT_BYTES = 50 * 1024 * 1024;

export const readDirectRoomIds = (mx: MatrixClient): ReadonlySet<string> =>
  parseDirectRoomIds(mx.getAccountData?.(EventType.Direct)?.getContent());

export const collectSpaceRoomIds = (
  mx: MatrixClient,
  spaceId: string | undefined
): ReadonlySet<string> => {
  if (!spaceId) return new Set();
  const rooms = new Set([spaceId]);
  for (const id of rooms) {
    const space = mx.getRoom(id);
    if (space?.isSpaceRoom?.()) getSpaceChildIds(space).forEach((childId) => rooms.add(childId));
  }
  rooms.delete(spaceId);
  return rooms;
};

export const isRoomEligibleForBackgroundPrefetch = (
  room: Room | null | undefined,
  scope: PrefetchScope,
  directRoomIds: ReadonlySet<string>
): boolean => {
  if (room?.getMyMembership?.() !== KnownMembership.Join || room.isSpaceRoom?.()) return false;
  if (scope === 'current-room-only') return false;
  if (scope === 'all-rooms') return true;
  const joinRule = room.getJoinRule?.();
  const memberCount = room.getJoinedMemberCount?.();
  if (
    joinRule === JoinRule.Public ||
    (typeof memberCount === 'number' &&
      (!Number.isFinite(memberCount) || memberCount < 0 || memberCount > PRIVATE_ROOM_MAX_MEMBERS))
  )
    return false;
  if (directRoomIds.has(room.roomId)) return true;
  if (typeof memberCount !== 'number') return false;
  if (joinRule === JoinRule.Invite || joinRule === JoinRule.Private) return true;
  if (joinRule === JoinRule.Restricted || joinRule === JoinRule.KnockRestricted)
    return memberCount <= RESTRICTED_ROOM_MAX_MEMBERS;
  return false;
};

export const hasUnreadRoomActivity = (room: Room): boolean =>
  (room.getUnreadNotificationCount?.(NotificationCountType.Total) ?? 0) > 0 ||
  (room.getUnreadNotificationCount?.(NotificationCountType.Highlight) ?? 0) > 0 ||
  (room.serverUnreadNotifications?.notification_count ?? 0) > 0;

export const rankBackgroundPrefetchRooms = (
  rooms: readonly Room[],
  activeSpaceRoomIds: ReadonlySet<string>
): Room[] =>
  [...rooms].sort(
    (a, b) =>
      Number(activeSpaceRoomIds.has(b.roomId)) - Number(activeSpaceRoomIds.has(a.roomId)) ||
      Number(hasUnreadRoomActivity(b)) - Number(hasUnreadRoomActivity(a)) ||
      (b.getLastActiveTimestamp?.() ?? 0) - (a.getLastActiveTimestamp?.() ?? 0) ||
      (a.roomId < b.roomId ? -1 : a.roomId > b.roomId ? 1 : 0)
  );

export const hasReachedRoomRunawayGuard = (savedEvents: number, ledgerBytes: number): boolean =>
  savedEvents >= ROOM_AUTO_PREFETCH_MAX_EVENTS || ledgerBytes >= ROOM_AUTO_PREFETCH_MAX_TEXT_BYTES;
