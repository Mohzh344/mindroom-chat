import type { MatrixClient, Room } from 'matrix-js-sdk';
import { getAncestorSpaceIds } from '../../matrix/state/spaceAncestors';
import type { ThreadRoomItem } from './roomCatalog';
import { buildRoomScopeGroups } from './roomScopeGroups';

const fixtures = [
  ['!tech', 'Technology', 'space'],
  ['!platform', 'Platform', 'space'],
  ['!writing', 'Writing', 'space'],
  ['!api', 'API', 'room'],
  ['!shared', 'Shared', 'room'],
  ['!drafts', 'Drafts', 'room'],
  ['!outside', 'Off topic', 'room'],
  ['!dm', 'Taylor', 'dm'],
  ['!agent', 'Helper', 'agent-dm'],
] as const;

export const scopeFixture = (spaceId?: string) => {
  const parents = new Map([
    ['!platform', new Set(['!tech'])],
    ['!api', new Set(['!platform'])],
    ['!shared', new Set(['!tech', '!platform', '!writing'])],
    ['!drafts', new Set(['!writing'])],
  ]);
  const byId = new Map<string, Room>();
  const rooms: ThreadRoomItem[] = [];
  for (const [roomId, name, kind] of fixtures) {
    const room = {
      roomId,
      name,
      getLiveTimeline: () => ({
        getState: () => ({
          getStateEvents: (type: string) =>
            type === 'm.room.create' && kind === 'space'
              ? { getContent: () => ({ type: 'm.space' }) }
              : null,
        }),
      }),
      getMxcAvatarUrl: () => (roomId === '!api' ? 'mxc://example.org/api' : null),
      getCanonicalAlias: () => (roomId === '!api' ? '#service:example.org' : null),
      getAvatarFallbackMember: () => null,
      getJoinRule: () => 'invite',
    } as unknown as Room;
    byId.set(roomId, room);
    if (kind === 'space') continue;
    const ancestorSpaceIds = getAncestorSpaceIds(parents, roomId);
    if (spaceId && !ancestorSpaceIds.includes(spaceId)) continue;
    const badgeLabel =
      kind === 'dm' ? `DM · ${name}` : kind === 'agent-dm' ? `Agent · ${name}` : name;
    rooms.push({ room, name, kind, badgeLabel, ancestorSpaceIds, accentColor: '#123456' });
  }
  const mx = {
    getRoom: (id: string) => byId.get(id) ?? null,
    getHomeserverUrl: () => 'https://example.org',
    mxcUrlToHttp: (mxc: string) => mxc.replace('mxc://', 'https://example.org/'),
  } as unknown as MatrixClient;
  const allRoomIds = rooms.map(({ room }) => room.roomId);
  const groups = buildRoomScopeGroups({
    mx,
    spaceId,
    railSpaceIds: ['!tech', '!writing'],
    visibleRoomIds: [...byId.keys()],
    parents,
    rooms,
  });
  return { mx, groups, allRoomIds };
};
