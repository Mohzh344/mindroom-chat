// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import {
  ClientEvent,
  createClient,
  MatrixEvent,
  Room,
  RoomEvent,
  RoomStateEvent,
} from 'matrix-js-sdk';
import type { PropsWithChildren } from 'react';
import { expect, it } from 'vitest';
import {
  MINDROOM_ACCOUNTS_STATE_EVENT,
  MINDROOM_ROUTER_STATE_EVENT,
} from '../protocol/routerBinding';
import { useBindMDirectAtom } from '../state/mDirectList';
import { MatrixClientProvider } from './useMatrixClient';
import { useIsAgentDirectRoom } from './useIsAgentDirectRoom';

it('tracks live custom-agent trust, membership, and m.direct, and releases the room listeners', async () => {
  const viewer = '@alice:example.org';
  const partner = '@jarvis:example.org';
  const router = '@mindroom_router:example.org';
  const mx = createClient({ baseUrl: 'http://localhost:1', userId: viewer, timelineSupport: true });
  const room = new Room('!dm:example.org', mx, viewer, { timelineSupport: true });
  let seq = 0;
  const state = (
    type: string,
    sender: string,
    stateKey: string,
    content: Record<string, unknown>
  ) =>
    new MatrixEvent({
      event_id: `$e${++seq}`,
      room_id: room.roomId,
      type,
      sender,
      state_key: stateKey,
      origin_server_ts: seq * 1000,
      content,
    });
  const member = (userId: string, membership: string) =>
    state('m.room.member', userId, userId, { membership });
  const add = (...events: MatrixEvent[]) => room.addLiveEvents(events, { addToState: true });
  const direct = (enabled: boolean) => {
    const event = new MatrixEvent({
      type: 'm.direct',
      content: enabled ? { [partner]: [room.roomId] } : {},
    });
    mx.store.storeAccountDataEvents([event]);
    mx.emit(ClientEvent.AccountData, event);
  };
  direct(true);
  await add(
    member(viewer, 'join'),
    member(partner, 'join'),
    state('m.room.power_levels', router, '', { users: { [router]: 100 } }),
    state(MINDROOM_ROUTER_STATE_EVENT, router, '', { user_id: router })
  );

  const store = createStore();
  function Binder({ children }: PropsWithChildren) {
    useBindMDirectAtom(mx);
    return children;
  }
  function wrapper({ children }: PropsWithChildren) {
    return (
      <Provider store={store}>
        <MatrixClientProvider value={mx}>
          <Binder>{children}</Binder>
        </MatrixClientProvider>
      </Provider>
    );
  }
  const stateListeners = room.listenerCount(RoomStateEvent.Events);
  const memberListeners = room.listenerCount(RoomStateEvent.Members);
  const { result, rerender, unmount } = renderHook(
    ({ currentRoom }) => useIsAgentDirectRoom(currentRoom),
    {
      initialProps: { currentRoom: room },
      wrapper,
    }
  );
  expect(result.current).toBe(false);
  const roster = (accounts: string[]) =>
    state(MINDROOM_ACCOUNTS_STATE_EVENT, router, router, { accounts });
  await act(async () => void (await add(roster([partner]))));
  expect(result.current).toBe(true);

  const third = '@carol:example.org';
  await act(async () => void (await add(member(third, 'join'))));
  expect(result.current).toBe(false);
  await act(async () => void (await add(member(third, 'leave'))));
  expect(result.current).toBe(true);

  act(() => direct(false));
  expect(result.current).toBe(false);
  act(() => direct(true));
  expect(result.current).toBe(true);
  await act(async () => void (await add(roster([]))));
  expect(result.current).toBe(false);

  const other = new Room('!other:example.org', mx, viewer, { timelineSupport: true });
  rerender({ currentRoom: other });
  expect(room.listenerCount(RoomStateEvent.Events)).toBe(stateListeners);
  expect(room.listenerCount(RoomStateEvent.Members)).toBe(memberListeners);
  const otherListeners = other.listenerCount(RoomStateEvent.Events);
  unmount();
  expect(other.listenerCount(RoomStateEvent.Events)).toBe(otherListeners - 1);
});

it('reclassifies on summary-only member counts and removes the summary listener', () => {
  const viewer = '@alice:example.org';
  const partner = '@mindroom_helper:example.org';
  const mx = createClient({ baseUrl: 'http://localhost:1', userId: viewer, timelineSupport: true });
  const room = new Room('!dm:example.org', mx, viewer, { timelineSupport: true });
  mx.store.storeAccountDataEvents([
    new MatrixEvent({ type: 'm.direct', content: { [partner]: [room.roomId] } }),
  ]);
  const summary = {
    'm.heroes': [partner],
    'm.joined_member_count': 2,
    'm.invited_member_count': 0,
  };
  room.setSummary(summary);
  const listeners = room.listenerCount(RoomEvent.Summary);
  const { result, unmount } = renderHook(() => useIsAgentDirectRoom(room), {
    wrapper: ({ children }) => <MatrixClientProvider value={mx}>{children}</MatrixClientProvider>,
  });
  expect(result.current).toBe(true);
  expect(room.listenerCount(RoomEvent.Summary)).toBe(listeners + 1);
  act(() => room.setSummary({ ...summary, 'm.joined_member_count': 3 }));
  expect(result.current).toBe(false);
  unmount();
  expect(room.listenerCount(RoomEvent.Summary)).toBe(listeners);
});
