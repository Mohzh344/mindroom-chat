// @vitest-environment jsdom
import { createStore } from 'jotai';
import { MatrixEvent, type Room, type RoomMember } from 'matrix-js-sdk';
import { afterEach, expect, it } from 'vitest';
import {
  MINDROOM_ACCOUNTS_STATE_EVENT,
  MINDROOM_ROUTER_STATE_EVENT,
} from '../../matrix/protocol/routerBinding';
import {
  ALL_THREADS_SCOPE_KEY,
  clearAllThreadsLastDestinationStore,
  getAllThreadsLastDestinationAtom,
} from './allThreadsLastDestination';
import { getComposerResponderRoomIds, rankComposerDestinations } from './composerDestinationOrder';
import type { ThreadRoomItem } from './roomCatalog';

const VIEWER = '@alpha:example.org';
const ROUTER = '@mindroom_router:example.org';
const BOT = '@mindroom_devbot:example.org';
const STORE_KEY = `allThreadsLastDestination:${VIEWER}`;
type RoomFixture = {
  label?: string;
  kind?: ThreadRoomItem['kind'];
  members?: Pick<RoomMember, 'userId' | 'membership'>[];
  state?: MatrixEvent[];
  ts?: number;
};
const item = (roomId: string, options: RoomFixture = {}): ThreadRoomItem => {
  const { label = roomId, kind = 'room', members = [], state = [], ts } = options;
  return {
    room: {
      roomId,
      currentState: { getStateEvents: (type: string) => state.filter((e) => e.getType() === type) },
      getMember: () => null,
      getMembers: () => members,
      getLastActiveTimestamp: () => ts,
    } as unknown as Room,
    name: label,
    badgeLabel: label,
    kind,
    ancestorSpaceIds: [],
    accentColor: '#123456',
  };
};
const roster = (router: string, ...accounts: string[]) => {
  const stateEvent = (type: string, state_key: string, content: Record<string, unknown>) =>
    new MatrixEvent({ type, state_key, sender: router, content });
  return [
    stateEvent('m.room.power_levels', '', { users: { [router]: 100 } }),
    stateEvent(MINDROOM_ROUTER_STATE_EVENT, '', { user_id: router }),
    stateEvent(MINDROOM_ACCOUNTS_STATE_EVENT, router, { accounts }),
  ];
};
const rank = (options: Omit<Parameters<typeof rankComposerDestinations>[0], 'responderRoomIds'>) =>
  rankComposerDestinations({
    ...options,
    responderRoomIds: getComposerResponderRoomIds(options.rooms, VIEWER),
  }).map(({ room }) => room.roomId);

afterEach(() => clearAllThreadsLastDestinationStore(VIEWER));

it('puts agent DMs, responders and rooms with matching threads before other rooms', () => {
  const ranked = rank({
    rooms: [
      item('!router', { state: roster(ROUTER), members: [{ userId: ROUTER, membership: 'join' }] }),
      item('!foreign', {
        members: [{ userId: '@mindroom_devbot:example.net', membership: 'join' }],
      }),
      item('!bridged', { kind: 'dm' }),
      item('!roster', { state: roster(ROUTER, '@devbot:example.org') }),
      item('!matched'),
      item('!dm', { kind: 'agent-dm' }),
      item('!member', { members: [{ userId: BOT, membership: 'invite' }] }),
    ],
    agentFilter: 'include',
    matchedRoomIds: new Set(['!matched']),
    lastPostedRoomId: '!bridged',
    recentRooms: [{ roomId: '!foreign', openedAt: 1 }],
  });
  expect(ranked).toEqual([
    '!dm',
    '!matched',
    '!member',
    '!roster',
    '!bridged',
    '!foreign',
    '!router',
  ]);
});

it('ranks a room whose only responder is the bound steward in Agents only', () => {
  const agent = '@mindroom_dev:example.org';
  const stewardRoom = item('!agent', {
    state: roster(agent, agent),
    members: [{ userId: agent, membership: 'join' }],
  });
  const ranked = rank({
    rooms: [item('!human'), stewardRoom],
    agentFilter: 'include',
    lastPostedRoomId: '!human',
  });
  expect(ranked).toEqual(['!agent', '!human']);
});

it('puts humans or matching threads before shared rooms with agents, then agent DMs', () => {
  const shared = { members: [{ userId: BOT, membership: 'join' }] };
  const ranked = rank({
    rooms: [
      item('!dm', { kind: 'agent-dm' }),
      item('!agent', shared),
      item('!matched', shared),
      item('!human'),
    ],
    agentFilter: 'exclude',
    matchedRoomIds: new Set(['!matched']),
    lastPostedRoomId: '!dm',
  });
  expect(ranked).toEqual(['!human', '!matched', '!agent', '!dm']);
});

it.each(['any', undefined] as const)('ranks Everything (%s) without tiers', (agentFilter) => {
  const ranked = rank({
    rooms: [
      item('!beta', { label: 'Alpha', ts: Infinity }),
      item('!general', { label: 'General' }),
      item('!alpha', { label: 'Alpha', ts: NaN }),
      item('!room', { ts: 2 }),
      item('!thread', { ts: 1 }),
      item('!r2'),
      item('!r1'),
      item('!last', { kind: 'agent-dm' }),
    ],
    agentFilter,
    matchedRoomIds: new Set(['!general']),
    lastPostedRoomId: '!last',
    recentRooms: [
      { roomId: '!r1', openedAt: 5 },
      { roomId: '!r2', openedAt: 4 },
    ],
    roomLatestActivityTs: new Map(Object.entries({ '!r2': 4, '!thread': 3, '!room': 1 })),
  });
  expect(ranked).toEqual([
    '!last',
    '!r1',
    '!r2',
    '!thread',
    '!room',
    '!alpha',
    '!beta',
    '!general',
  ]);
});

it('reads valid scope entries, saves per scope and account, and forgets them on clear', () => {
  localStorage.setItem(
    STORE_KEY,
    '{"all-threads":"!alpha","!invalid":false,"!space":"Beta","invalid":"!beta"}'
  );
  const store = createStore();
  const destination = getAllThreadsLastDestinationAtom(VIEWER);
  expect(store.get(destination)).toEqual({ [ALL_THREADS_SCOPE_KEY]: '!alpha' });
  store.set(destination, { scopeKey: '!space', roomId: '!beta' });
  expect(localStorage.getItem(STORE_KEY)).toBe('{"all-threads":"!alpha","!space":"!beta"}');
  expect(store.get(getAllThreadsLastDestinationAtom('@beta:example.org'))).toEqual({});

  clearAllThreadsLastDestinationStore(VIEWER);
  expect(localStorage.getItem(STORE_KEY)).toBeNull();
  expect(store.get(getAllThreadsLastDestinationAtom(VIEWER))).toEqual({});
});
