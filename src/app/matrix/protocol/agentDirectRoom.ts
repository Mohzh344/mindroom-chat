import type { Room } from 'matrix-js-sdk';
import { isMindroomAgentUserIdForViewer, isMindroomOwnerUserId } from './agentIdentity';
import { roomBoundRoster } from './agentRoomState';
import { getDirectActiveMemberCount, getDirectPartnerId } from '../room';
import { getMDirectPartnerId, readMDirectContent } from '../state/mDirectList';

const EMPTY_AGENT_IDS: ReadonlySet<string> = new Set();
/**
 * Other active participant in a 1:1 direct room, checking avatar fallback member, loaded active
 * members, and finally `m.direct` account data (for lazy-loaded rooms before members hydrate).
 */
export const getDirectPartnerUserId = (
  room: Room,
  mDirect?: Record<string, unknown>
): string | undefined => {
  const fallback = getDirectPartnerId(room);
  if (fallback && fallback !== room.myUserId) return fallback;
  const activeMember = room
    .getMembers?.()
    .find(
      (member) =>
        member.userId !== room.myUserId &&
        (member.membership === 'join' || member.membership === 'invite')
    );
  if (activeMember) return activeMember.userId;
  const fromMDirect = getMDirectPartnerId(mDirect, room.roomId, room.myUserId);
  return fromMDirect && fromMDirect !== room.myUserId ? fromMDirect : undefined;
};

/**
 * Custom-username agent vouched for by an explicit `io.mindroom.accounts` roster written by a
 * trusted same-homeserver MindRoom router (never a self-bound foreign DM creator with no roster).
 */
const isRosteredLocalAgent = (room: Room, partnerId: string): boolean => {
  const bound = roomBoundRoster(room);
  return Boolean(
    bound &&
    isMindroomAgentUserIdForViewer(bound.boundUserId, room.myUserId) &&
    bound.roster.has(partnerId)
  );
};

/**
 * Partner user ID if `room` is a 1:1 agent DM (<= 2 active members, excluding self-DMs and the
 * router owner account, with a partner matching same-homeserver MindRoom agent identity,
 * `homeAgentIds`, or an explicit same-homeserver MindRoom router roster), else `undefined`.
 */
export const getOneToOneAgentPartnerId = (
  room: Room,
  homeAgentIds: ReadonlySet<string>,
  mDirect?: Record<string, unknown>
): string | undefined => {
  const activeMembers = getDirectActiveMemberCount(room);
  if (activeMembers > 2 || activeMembers === 1) return undefined;
  const partnerId = getDirectPartnerUserId(room, mDirect);
  if (!partnerId || isMindroomOwnerUserId(partnerId)) return undefined;
  return isMindroomAgentUserIdForViewer(partnerId, room.myUserId) ||
    homeAgentIds.has(partnerId) ||
    isRosteredLocalAgent(room, partnerId)
    ? partnerId
    : undefined;
};

/** Whether the account catalog marks this room as a direct conversation with an agent. */
export const isAgentDirectRoom = (room: Room, mDirect = readMDirectContent(room.client)): boolean =>
  Boolean(
    getMDirectPartnerId(mDirect, room.roomId, room.myUserId) &&
    getOneToOneAgentPartnerId(room, EMPTY_AGENT_IDS, mDirect)
  );
