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
import { getRoomAccentColor } from './roomAccent';

export type AllThreadsScope = { kind: 'all' } | { kind: 'space'; space: Room };
export const ALL_THREADS_SCOPE_KEY = 'all-threads';
export const ALL_THREADS_SCOPE = { kind: 'all' } as const satisfies AllThreadsScope;

export const getAllThreadsScopeKey = (scope: AllThreadsScope): string =>
  scope.kind === 'space' ? scope.space.roomId : ALL_THREADS_SCOPE_KEY;

export type SpaceRoomItem = { room: Room; name: string; accentColor: string };

export type ThreadRoomItem = SpaceRoomItem & {
  kind: 'room' | 'dm' | 'agent-dm';
  badgeLabel: string;
  parentSpaceName?: string;
  ancestorSpaceIds: readonly string[];
  searchNames?: readonly string[];
};

const EMPTY_AGENT_IDS: ReadonlySet<string> = new Set();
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
  homeAgentIds = EMPTY_AGENT_IDS,
  mDirect,
  dmLabel,
  agentLabel,
}: {
  mx: MatrixClient;
  rooms: readonly Room[];
  directIds: ReadonlySet<string>;
  parents: Parents;
  visibleIds: ReadonlySet<string>;
  homeAgentIds?: ReadonlySet<string>;
  mDirect?: Record<string, unknown>;
  dmLabel: (name: string) => string;
  agentLabel: (name: string) => string;
}): ReadonlyMap<string, ThreadRoomItem> => {
  const items = rooms.map((room) => {
    const kind: ThreadRoomItem['kind'] = !directIds.has(room.roomId)
      ? 'room'
      : getOneToOneAgentPartnerId(room, homeAgentIds, mDirect)
        ? 'agent-dm'
        : 'dm';
    const ancestorSpaceIds = getAncestorSpaceIds(parents, room.roomId).filter(
      (id) => visibleIds.has(id) && isSpace(mx.getRoom(id))
    );
    const ancestors = ancestorSpaceIds.flatMap((id) => {
      const space = mx.getRoom(id);
      return space ? [space] : [];
    });
    const parent = ancestors[0];
    return {
      room,
      kind,
      name: displayName(room),
      accentColor: getRoomAccentColor(room.roomId),
      ancestorSpaceIds,
      searchNames: [
        room.name,
        ...ancestors.map((space) => space.name),
        ...[room, ...ancestors].flatMap((candidate) => [
          candidate.getCanonicalAlias?.(),
          ...(candidate.getAltAliases?.() ?? []),
        ]),
      ].filter((name): name is string => !!name),
      parentSpaceName: parent ? displayName(parent) : undefined,
    };
  });
  const names = countLabels(items.filter(({ kind }) => kind === 'room').map(({ name }) => name));
  const labels = items.map(({ kind, name, parentSpaceName }) => {
    if (kind === 'agent-dm') return agentLabel(name);
    if (kind === 'dm') return dmLabel(name);
    return (names.get(name) ?? 0) > 1 && parentSpaceName ? `${parentSpaceName} / ${name}` : name;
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
    items.map((item, index) => {
      const alias = aliases[index]!;
      const badgeLabel =
        (aliasCounts.get(alias) ?? 0) > 1 ? `${alias} (${item.room.roomId})` : alias;
      return [item.room.roomId, { ...item, badgeLabel }];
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
