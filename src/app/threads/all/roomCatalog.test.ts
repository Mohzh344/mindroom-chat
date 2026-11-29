import { describe, expect, it } from 'vitest';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { RoomType } from '../../matrix/types/room';
import { buildRoomCatalog, getConversationRooms } from './roomCatalog';

const room = (roomId: string, name: string, type?: RoomType, alias?: string) =>
  ({
    roomId,
    name,
    myUserId: '@me:example.org',
    getCanonicalAlias: () => alias,
    getLiveTimeline: () => ({
      getState: () => ({
        getStateEvents: (eventType: string) =>
          eventType === 'm.room.create' ? { getContent: () => ({ type }) } : undefined,
      }),
    }),
  }) as unknown as Room;

const spaces = [
  room('!engineering', 'Engineering', RoomType.Space),
  room('!personal', 'Personal', RoomType.Space),
];
const general = [room('!eng-general', '#general'), room('!my-general', '#general')];
const otherRooms = [room('!chat', 'Alice'), room('!agent', 'Code'), room('!unspaced', 'Unspaced')];
const emoji = room('!emoji', 'Emoji', RoomType.MindroomEmoji);
const all = [...spaces, ...general, ...otherRooms, emoji];
const mx = {
  getRoom: (id: string) => all.find((item) => item.roomId === id) ?? null,
} as unknown as MatrixClient;
const visibleIds = all.map(({ roomId }) => roomId);
const directIds = new Set(['!chat', '!agent']);
const parents = new Map([
  ['!eng-general', new Set(['!engineering'])],
  ['!my-general', new Set(['!personal'])],
  ['!personal', new Set(['!engineering'])],
  ['!chat', new Set(['!engineering'])],
]);

const build = (rooms: Room[]) =>
  buildRoomCatalog({
    mx,
    rooms,
    directIds,
    parents,
    visibleIds: new Set(visibleIds),
    mDirect: { '@alice:example.org': ['!chat'], '@mindroom_code:example.org': ['!agent'] },
    dmLabel: (name) => `DM · ${name}`,
    agentLabel: (name) => `Agent · ${name}`,
  });

describe('room catalog', () => {
  it('includes all visible conversations; only nested conversations in a Space scope', () => {
    const options = { mx, visibleIds, directIds, parents };
    expect(getConversationRooms(options)).toEqual([...general, ...otherRooms]);
    expect(getConversationRooms({ ...options, spaceId: '!engineering' })).toEqual(general);
    expect(getConversationRooms({ ...options, visibleIds: ['!my-general', '!emoji'] })).toEqual([
      general[1],
    ]);
  });

  it('labels direct and agent conversations and disambiguates names across the full catalog', () => {
    const catalog = build([...general, ...otherRooms]);
    expect(catalog.get('!eng-general')?.badgeLabel).toBe('Engineering / #general');
    expect(catalog.get('!my-general')).toMatchObject({
      ancestorSpaceIds: ['!personal', '!engineering'],
      badgeLabel: 'Personal / #general',
      searchNames: ['#general', 'Personal', 'Engineering'],
    });
    expect(catalog.get('!chat')).toMatchObject({ kind: 'dm', badgeLabel: 'DM · Alice' });
    expect(catalog.get('!agent')).toMatchObject({ kind: 'agent-dm', badgeLabel: 'Agent · Code' });
    expect(catalog.get('!unspaced')?.badgeLabel).toBe('Unspaced');
  });

  it('falls back to canonical alias or ID if labels would still collide', () => {
    const catalog = build([
      room('!a', '#general', undefined, '#a:example.org'),
      room('!b', '#general'),
    ]);
    expect([...catalog.values()].map((item) => item.badgeLabel)).toEqual([
      '#general (#a:example.org)',
      '#general (!b)',
    ]);
  });
});
