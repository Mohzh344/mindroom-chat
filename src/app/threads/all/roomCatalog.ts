import { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { getOneToOneAgentPartnerId } from '../../matrix/protocol/agentDirectRoom';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { isEmojiRoom, isSpace } from '../../matrix/room';
import { navigationRoomsAtom } from '../../matrix/state/archivedRooms';
import { getAncestorSpaceIds, isInSpace } from '../../matrix/state/spaceAncestors';
import { mDirectAtom } from '../../matrix/state/mDirectList';
import { roomToParentsAtom } from '../../matrix/state/roomToParents';
import { revealDirectionControls } from '../../ui/directional';
import { ALL_THREADS_SCOPE_KEY } from './allThreadsLastDestination';
import { getRoomAccentColor } from './roomAccent';

export { ALL_THREADS_SCOPE_KEY } from './allThreadsLastDestination';

export type AllThreadsScope = { kind: 'all' } | { kind: 'space'; space: Room };
export const ALL_THREADS_SCOPE = { kind: 'all' } as const satisfies AllThreadsScope;

export const getAllThreadsScopeKey = (scope: AllThreadsScope): string =>
  scope.kind === 'space' ? scope.space.roomId : ALL_THREADS_SCOPE_KEY;

export type SpaceRoomItem = { room: Room; name: string; accentColor: string };

export type ThreadRoomItem = SpaceRoomItem & {
  kind: 'room' | 'dm' | 'agent-dm';
  badgeLabel: string;
  ancestorSpaceIds: readonly string[];
  searchNames?: readonly string[];
};

type MDirect = Record<string, unknown>;
const EMPTY_AGENT_IDS: ReadonlySet<string> = new Set();
export const getThreadRoomKind = (
  room: Room,
  isDirect: boolean,
  mDirect?: MDirect
): ThreadRoomItem['kind'] =>
  !isDirect ? 'room' : getOneToOneAgentPartnerId(room, EMPTY_AGENT_IDS, mDirect) ? 'agent-dm' : 'dm';

type Parents = ReadonlyMap<string, ReadonlySet<string>>;
const displayName = (room: Room) => revealDirectionControls(room.name || room.roomId);

type ConversationRoomsOptions = {
  mx: MatrixClient;
  visibleIds: readonly string[];
  directIds: ReadonlySet<string>;
  parents: Parents;
  spaceId?: string;
};

export const getConversationRooms = ({
  mx,
  visibleIds,
  directIds,
  parents,
  spaceId,
}: ConversationRoomsOptions): Room[] =>
  visibleIds.flatMap((id) => {
    if (spaceId && (directIds.has(id) || !isInSpace(parents, id, spaceId))) return [];
    const room = mx.getRoom(id);
    return room && !isSpace(room) && !isEmojiRoom(room) ? [room] : [];
  });

const countLabels = (labels: readonly string[]): ReadonlyMap<string, number> => {
  const counts = new Map<string, number>();
  labels.forEach((label) => counts.set(label, (counts.get(label) ?? 0) + 1));
  return counts;
};

export const buildRoomCatalog = ({
  mx,
  rooms,
  directIds,
  parents,
  visibleIds,
  mDirect,
  dmLabel,
  agentLabel,
}: {
  mx: MatrixClient;
  rooms: readonly Room[];
  directIds: ReadonlySet<string>;
  parents: Parents;
  visibleIds: ReadonlySet<string>;
  mDirect?: MDirect;
  dmLabel: (name: string) => string;
  agentLabel: (name: string) => string;
}): ReadonlyMap<string, ThreadRoomItem> => {
  const items = rooms.map((room) => {
    const ancestors = getAncestorSpaceIds(parents, room.roomId).flatMap((id) => {
      const space = visibleIds.has(id) && mx.getRoom(id);
      return space && isSpace(space) ? [space] : [];
    });
    return {
      room,
      kind: getThreadRoomKind(room, directIds.has(room.roomId), mDirect),
      name: displayName(room),
      accentColor: getRoomAccentColor(room.roomId),
      ancestors,
      searchNames: [
        room.name,
        ...ancestors.map((space) => space.name),
        ...[room, ...ancestors].flatMap((candidate) => [
          candidate.getCanonicalAlias?.(),
          ...(candidate.getAltAliases?.() ?? []),
        ]),
      ].filter((name): name is string => !!name),
    };
  });
  const names = countLabels(items.filter(({ kind }) => kind === 'room').map(({ name }) => name));
  const labels = items.map(({ kind, name, ancestors: [parent] }) => {
    if (kind === 'agent-dm') return agentLabel(name);
    if (kind === 'dm') return dmLabel(name);
    const parentName = (names.get(name) ?? 0) > 1 && parent && displayName(parent);
    return parentName ? `${parentName} / ${name}` : name;
  });
  const pathCounts = countLabels(labels);
  const aliases = items.map(({ room }, index) => {
    const label = labels[index]!;
    if ((pathCounts.get(label) ?? 0) <= 1) return label;
    const aliasOrId = revealDirectionControls(room.getCanonicalAlias?.() || room.roomId);
    return `${label} (${aliasOrId})`;
  });
  const aliasCounts = countLabels(aliases);
  return new Map(
    items.map(({ ancestors, ...item }, index) => {
      const alias = aliases[index]!;
      const badgeLabel =
        (aliasCounts.get(alias) ?? 0) > 1 ? `${alias} (${item.room.roomId})` : alias;
      const ancestorSpaceIds = ancestors.map((space) => space.roomId);
      return [item.room.roomId, { ...item, badgeLabel, ancestorSpaceIds }];
    })
  );
};

export const useConversationRooms = (scope: AllThreadsScope) => {
  const mx = useMatrixClient();
  const visibleIds = useAtomValue(navigationRoomsAtom);
  const directIds = useAtomValue(mDirectAtom);
  const parents = useAtomValue(roomToParentsAtom);
  const spaceId = scope.kind === 'space' ? scope.space.roomId : undefined;
  const rooms = useMemo(
    () => getConversationRooms({ mx, visibleIds, directIds, parents, spaceId }),
    [mx, visibleIds, directIds, parents, spaceId]
  );
  return { rooms, visibleIds, directIds, parents };
};
