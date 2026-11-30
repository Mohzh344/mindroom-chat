import { KnownMembership, type Room } from 'matrix-js-sdk';
import type { ThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import { isRestrictedTriState } from '../../event-store/threads/threadCrossRoomFilters';
import { isMindroomResponderForViewer } from '../../matrix/protocol/agentIdentity';
import { roomTrustedAgents } from '../../matrix/protocol/agentRoomState';
import type { RecentRoomItem } from '../../navigation/recentRooms';
import type { ThreadRoomItem } from './roomCatalog';

const hasRoomResponder = (room: Room, viewerUserId: string): boolean => {
  const trusted = roomTrustedAgents(room);
  const isResponder = (id: string) => isMindroomResponderForViewer(id, viewerUserId, trusted);
  for (const id of trusted) if (isResponder(id)) return true;
  return (room.getMembers?.() ?? []).some(
    ({ membership, userId }) =>
      (membership === KnownMembership.Join || membership === KnownMembership.Invite) &&
      isResponder(userId)
  );
};

export const getComposerResponderRoomIds = (
  rooms: readonly ThreadRoomItem[],
  viewerUserId: string
): ReadonlySet<string> => {
  const ids = new Set<string>();
  for (const { room, kind } of rooms) {
    if (kind !== 'agent-dm' && hasRoomResponder(room, viewerUserId)) ids.add(room.roomId);
  }
  return ids;
};

type RankOptions = {
  rooms: readonly ThreadRoomItem[];
  agentFilter?: ThreadFilterState['agent'];
  responderRoomIds?: ReadonlySet<string>;
  matchedRoomIds?: ReadonlySet<string>;
  roomLatestActivityTs?: ReadonlyMap<string, number>;
  lastPostedRoomId?: string;
  recentRooms?: readonly RecentRoomItem[];
};

const validTs = (ts: number | undefined): number =>
  ts !== undefined && Number.isFinite(ts) && ts > 0 ? ts : 0;

export const rankComposerDestinations = ({
  rooms,
  agentFilter,
  responderRoomIds,
  matchedRoomIds,
  roomLatestActivityTs,
  lastPostedRoomId,
  recentRooms = [],
}: RankOptions): ThreadRoomItem[] => {
  const recentOrder = new Map(recentRooms.map(({ roomId }, index) => [roomId, index]));
  const tierFor = ({ room, kind }: ThreadRoomItem) => {
    if (!isRestrictedTriState(agentFilter) || matchedRoomIds?.has(room.roomId)) return 0;
    const hasResponder = responderRoomIds?.has(room.roomId);
    if (agentFilter === 'include') return kind === 'agent-dm' || hasResponder ? 0 : 1;
    if (kind === 'agent-dm') return 2;
    return hasResponder ? 1 : 0;
  };
  return rooms
    .map((item) => {
      const { room } = item;
      const id = room.roomId;
      return {
        item,
        id,
        tier: tierFor(item),
        lastPosted: Number(id !== lastPostedRoomId),
        recent: recentOrder.get(id) ?? recentRooms.length,
        activity: Math.max(
          roomLatestActivityTs?.get(id) ?? 0,
          validTs(room.getLastActiveTimestamp?.())
        ),
      };
    })
    .sort(
      (left, right) =>
        left.tier - right.tier ||
        left.lastPosted - right.lastPosted ||
        left.recent - right.recent ||
        right.activity - left.activity ||
        left.item.badgeLabel.localeCompare(right.item.badgeLabel) ||
        left.id.localeCompare(right.id)
    )
    .map(({ item }) => item);
};
