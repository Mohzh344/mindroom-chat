// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { act, cleanup, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import {
  ClientEvent,
  createClient,
  EventType,
  MatrixEvent,
  Room,
  RoomEvent,
  RoomStateEvent,
  type MatrixClient,
} from 'matrix-js-sdk';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { RESOLVED_TAG } from '../../event-store/threads/threadTags';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import {
  MINDROOM_ACCOUNTS_STATE_EVENT,
  MINDROOM_ROUTER_STATE_EVENT,
} from '../../matrix/protocol/routerBinding';
import { archivedRoomsAtom } from '../../matrix/state/archivedRooms';
import { mDirectAtom } from '../../matrix/state/mDirectList';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { roomToParentsAtom } from '../../matrix/state/roomToParents';
import { RoomType } from '../../matrix/types/room';
import type { CrossRoomThreadIndexEntry } from '../cross-room/crossRoomThreadIndex';
import {
  clearPendingThreadTag,
  resetPendingThreadTagsForTests,
  setPendingThreadTag,
} from '../tags/threadTagPending';
import { ALL_THREADS_SCOPE } from './roomCatalog';
import * as standaloneThreadEntries from './standaloneThreadEntries';
import { useAllThreadsRooms } from './useAllThreadsRooms';

vi.mock('../page/useJoinedRoomThreadLists', () => ({ useJoinedRoomThreadLists: () => true }));

const scanStandalone = standaloneThreadEntries.scanStandaloneThreadEntries;

afterEach(() => {
  cleanup();
  resetPendingThreadTagsForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const USER_ID = '@tester:example.org';
const makeRoom = (roomId: string) =>
  new Room(roomId, createClient({ baseUrl: 'https://example.org', userId: USER_ID }), USER_ID);

function harness({
  firstExpiry,
  direct,
  parentSpace,
  standaloneRoom,
}: {
  firstExpiry?: number;
  direct?: { partner: string; room: Room };
  parentSpace?: Room;
  standaloneRoom?: Room;
} = {}) {
  const rooms = ['!first', '!second', '!hidden'].map((roomId) => ({
    roomId,
    myUserId: USER_ID,
    name: roomId,
    on: vi.fn(),
  }));
  const allRooms = [
    ...rooms,
    ...(direct ? [direct.room] : []),
    ...(parentSpace ? [parentSpace] : []),
    ...(standaloneRoom ? [standaloneRoom] : []),
  ];
  const emitter = new EventEmitter();
  const mx = Object.assign(emitter, {
    getSafeUserId: () => USER_ID,
    getAccountData: () =>
      direct && new MatrixEvent({ content: { [direct.partner]: [direct.room.roomId] } }),
    getRoom: (id: string) => allRooms.find((room) => room.roomId === id) ?? null,
  }) as unknown as MatrixClient;
  const scans = vi.spyOn(standaloneThreadEntries, 'scanStandaloneThreadEntries');
  scans.mockImplementation((room, userId) => {
    if (room === standaloneRoom) return scanStandalone(room, userId);
    return {
      room,
      ...(room.roomId === '!first' &&
        firstExpiry !== undefined &&
        firstExpiry > Date.now() && {
          nextScheduleExpiryTs: firstExpiry,
        }),
      entries: [
        { key: `${room.roomId}:$root`, roomId: room.roomId },
      ] as CrossRoomThreadIndexEntry[],
    };
  });
  const store = createStore();
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: allRooms.map(({ roomId }) => roomId) });
  store.set(archivedRoomsAtom, new Set(['!hidden']));
  if (direct) store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set([direct.room.roomId]) });
  if (parentSpace) {
    store.set(roomToParentsAtom, {
      type: 'PUT',
      parent: parentSpace.roomId,
      children: ['!first'],
      chatRoom: false,
    });
  }
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>
      <MatrixClientProvider value={mx}>{children}</MatrixClientProvider>
    </Provider>
  );
  const hook = renderHook(({ passive }) => useAllThreadsRooms(ALL_THREADS_SCOPE, passive), {
    wrapper,
    initialProps: { passive: false },
  });
  return { ...hook, emitter, rooms, scans };
}

it('rescans only dirty visible rooms, coalesces bursts, and keeps other cache entries by identity', () => {
  vi.useFakeTimers();
  const { result, emitter, rooms, scans, unmount } = harness();
  expect(scans.mock.calls.map(([room]) => room.roomId)).toEqual(['!first', '!second']);
  const event = { getId: () => undefined };
  const second = result.current.standalone.get('!second');
  expect(emitter.listenerCount(RoomEvent.Timeline)).toBe(1);
  expect(rooms.every(({ on }) => on.mock.calls.length === 0)).toBe(true);

  act(() => {
    emitter.emit(RoomEvent.Timeline, event, rooms[0]);
    emitter.emit(RoomEvent.Timeline, event, rooms[0]);
    emitter.emit(RoomEvent.Timeline, event, rooms[2]);
    vi.advanceTimersByTime(149);
  });
  expect(scans).toHaveBeenCalledTimes(2);
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(scans).toHaveBeenCalledTimes(3);
  expect(scans.mock.lastCall?.[0].roomId).toBe('!first');
  expect(result.current.standalone.get('!second')).toBe(second);
  unmount();
  expect(emitter.listenerCount(RoomEvent.Timeline)).toBe(0);
});

it('optimistically resolves and rolls back a cached standalone thread without Matrix events', async () => {
  const room = makeRoom('!standalone:example.org');
  const rootId = '$standalone';
  await room.addLiveEvents(
    [
      new MatrixEvent({
        type: EventType.RoomMessage,
        room_id: room.roomId,
        event_id: rootId,
        sender: USER_ID,
        origin_server_ts: 100,
        content: { msgtype: 'm.text', body: 'A message with no replies' },
      }),
    ],
    { addToState: false }
  );
  const { result, scans } = harness({ standaloneRoom: room });
  const entry = () => result.current.standalone.get(room.roomId)?.entries[0];
  const unaffected = result.current.standalone.get('!first');
  expect(entry()).toMatchObject({ threadRootId: rootId, isResolved: false });
  scans.mockClear();

  act(() =>
    setPendingThreadTag(room.roomId, rootId, RESOLVED_TAG, {
      set_by: USER_ID,
      set_at: '2026-09-21T00:00:00Z',
    })
  );
  expect(entry()?.isResolved).toBe(true);
  act(() => clearPendingThreadTag(room.roomId, rootId, RESOLVED_TAG));
  expect(entry()?.isResolved).toBe(false);
  expect(scans.mock.calls.map(([room]) => room.roomId)).toEqual([room.roomId, room.roomId]);
  expect(result.current.standalone.get('!first')).toBe(unaffected);
});

it('refreshes only the standalone room whose schedule expires without a Matrix event', () => {
  vi.useFakeTimers();
  const expiry = Date.now() + 1_000;
  const { scans, result } = harness({ firstExpiry: expiry });
  expect(result.current.standalone.get('!first')?.nextScheduleExpiryTs).toBe(expiry);
  const unaffected = result.current.standalone.get('!second');
  scans.mockClear();
  act(() => {
    vi.advanceTimersByTime(1_000);
  });
  expect(scans.mock.calls.map(([room]) => room.roomId)).toEqual(['!first']);
  expect(result.current.standalone.get('!first')?.nextScheduleExpiryTs).toBeUndefined();
  expect(result.current.standalone.get('!second')).toBe(unaffected);
});

it('pauses subscriptions and refreshes names and cached entries on reveal', () => {
  const { result, emitter, rerender, rooms, scans } = harness();
  rerender({ passive: true });
  expect(emitter.listenerCount(RoomEvent.Name)).toBe(0);
  rooms[0]!.name = 'Renamed';
  emitter.emit(RoomEvent.Name, rooms[0]);
  emitter.emit(ClientEvent.Event, {});
  expect(scans).toHaveBeenCalledTimes(2);
  rerender({ passive: false });
  expect(scans).toHaveBeenCalledTimes(4);
  expect(result.current.roomsById.get('!first')?.name).toBe('Renamed');
});

it('reclassifies a human DM when the trusted router adds its partner to the live roster', () => {
  vi.useFakeTimers();
  const partner = '@studio_helper:example.org';
  const router = '@mindroom_router:example.org';
  const room = makeRoom('!dm:example.org');
  const state = room.currentState;
  const stateEvent = (type: string, state_key: string, content: Record<string, unknown>) =>
    new MatrixEvent({ type, state_key, content, sender: router, room_id: state.roomId });
  state.setStateEvents([
    stateEvent('m.room.create', '', { room_version: '11' }),
    stateEvent('m.room.power_levels', '', { state_default: 50, users: { [router]: 100 } }),
    stateEvent(MINDROOM_ROUTER_STATE_EVENT, '', { user_id: router }),
  ]);
  const { result, emitter } = harness({ direct: { partner, room } });
  expect(result.current.roomsById.get(state.roomId)?.kind).toBe('dm');

  const roster = stateEvent(MINDROOM_ACCOUNTS_STATE_EVENT, router, { accounts: [partner] });
  act(() => {
    state.setStateEvents([roster]);
    emitter.emit(RoomStateEvent.Events, roster, state, null);
    vi.runOnlyPendingTimers();
  });
  expect(result.current.roomsById.get(state.roomId)?.kind).toBe('agent-dm');
});

it('refreshes in: search names when a visible parent Space changes its canonical alias', () => {
  vi.useFakeTimers();
  const space = makeRoom('!studio:example.org');
  const state = space.currentState;
  const stateEvent = (type: EventType, content: Record<string, unknown>) =>
    new MatrixEvent({ type, state_key: '', room_id: space.roomId, sender: USER_ID, content });
  const oldAlias = '#studio:example.org';
  const newAlias = '#workshop:example.org';
  state.setStateEvents([
    stateEvent(EventType.RoomCreate, { type: RoomType.Space }),
    stateEvent(EventType.RoomCanonicalAlias, { alias: oldAlias }),
  ]);
  const { result, emitter } = harness({ parentSpace: space });
  expect(result.current.roomsById.get('!first')?.searchNames).toContain(oldAlias);

  act(() => {
    const alias = stateEvent(EventType.RoomCanonicalAlias, { alias: newAlias });
    state.setStateEvents([alias]);
    emitter.emit(RoomStateEvent.Events, alias, state, null);
    vi.runOnlyPendingTimers();
  });
  expect(result.current.roomsById.get('!first')?.searchNames).toContain(newAlias);
});

it('reclassifies an agent DM as a group DM when only its room summary changes', () => {
  vi.useFakeTimers();
  const partner = '@mindroom_helper:example.org';
  const room = makeRoom('!dm:example.org');
  const summary = { 'm.heroes': [partner], 'm.joined_member_count': 2 };
  room.setSummary(summary);
  const { result } = harness({ direct: { partner, room } });
  expect(result.current.roomsById.get(room.roomId)?.kind).toBe('agent-dm');

  act(() => {
    room.setSummary({ ...summary, 'm.joined_member_count': 3 });
    vi.runOnlyPendingTimers();
  });
  expect(result.current.roomsById.get(room.roomId)?.kind).toBe('dm');
});
