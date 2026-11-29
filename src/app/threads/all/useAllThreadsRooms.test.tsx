// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { act, cleanup, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import {
  ClientEvent,
  MatrixEvent,
  RoomEvent,
  RoomState,
  RoomStateEvent,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import {
  MINDROOM_ACCOUNTS_STATE_EVENT,
  MINDROOM_ROUTER_STATE_EVENT,
} from '../../matrix/protocol/routerBinding';
import { archivedRoomsAtom } from '../../matrix/state/archivedRooms';
import { mDirectAtom } from '../../matrix/state/mDirectList';
import { allRoomsAtom } from '../../matrix/state/roomList';
import type { CrossRoomThreadIndexEntry } from '../cross-room/crossRoomThreadIndex';
import { ALL_THREADS_SCOPE } from './roomCatalog';
import { scanStandaloneThreadEntries } from './standaloneThreadEntries';
import { useAllThreadsRooms } from './useAllThreadsRooms';

vi.mock('../page/useJoinedRoomThreadLists', () => ({ useJoinedRoomThreadLists: () => true }));
vi.mock('./standaloneThreadEntries', () => ({ scanStandaloneThreadEntries: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

function harness(direct?: { partner: string; state: RoomState }) {
  const userId = '@tester:example.org';
  const rooms = ['!first', '!second', '!hidden'].map((roomId) => ({
    roomId,
    myUserId: userId,
    currentState: direct?.state.roomId === roomId ? direct.state : undefined,
    name: roomId,
    on: vi.fn(),
  }));
  const emitter = new EventEmitter();
  const mx = Object.assign(emitter, {
    getSafeUserId: () => userId,
    getAccountData: () =>
      direct && new MatrixEvent({ content: { [direct.partner]: [direct.state.roomId] } }),
    getRoom: (id: string) => rooms.find((room) => room.roomId === id) ?? null,
  }) as unknown as MatrixClient;
  const scans = vi.mocked(scanStandaloneThreadEntries);
  scans.mockImplementation(
    (room: Room) =>
      [{ key: `${room.roomId}:$root`, roomId: room.roomId }] as CrossRoomThreadIndexEntry[]
  );
  const store = createStore();
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: rooms.map(({ roomId }) => roomId) });
  store.set(archivedRoomsAtom, new Set(['!hidden']));
  if (direct) store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set([direct.state.roomId]) });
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
  const state = new RoomState('!first');
  const stateEvent = (type: string, state_key: string, content: Record<string, unknown>) =>
    new MatrixEvent({ type, state_key, content, sender: router, room_id: state.roomId });
  state.setStateEvents([
    stateEvent('m.room.create', '', { room_version: '11' }),
    stateEvent('m.room.power_levels', '', { state_default: 50, users: { [router]: 100 } }),
    stateEvent(MINDROOM_ROUTER_STATE_EVENT, '', { user_id: router }),
  ]);
  const { result, emitter } = harness({ partner, state });
  expect(result.current.roomsById.get(state.roomId)?.kind).toBe('dm');

  const roster = stateEvent(MINDROOM_ACCOUNTS_STATE_EVENT, router, { accounts: [partner] });
  act(() => {
    state.setStateEvents([roster]);
    emitter.emit(RoomStateEvent.Events, roster, state, null);
    vi.runOnlyPendingTimers();
  });
  expect(result.current.roomsById.get(state.roomId)?.kind).toBe('agent-dm');
});
