// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  ClientEvent,
  createClient,
  EventType,
  MatrixEvent,
  Room,
  RoomEvent,
  RoomStateEvent,
} from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MINDROOM_SERVER_EVENT } from '../computer/agentServer';
import { useOpenIdBinding } from '../computer/useAgentServers';
import { ClientConfigProvider } from '../config/useClientConfig';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { SOURCE_KIND_KEY } from '../matrix/protocol/triggerWake';
import {
  clientTriggersOptions,
  invalidateTriggerQueries,
  roomTriggersQueryKey,
  useAllRoomTriggers,
  useTriggerInvalidation,
} from './useClientTriggers';
import { useRoomTriggers } from './useRoomTriggers';
import { triggerRowJson } from './useRoomTriggers.test.shared';

const send = vi.hoisted(() => vi.fn<(apiUrl: string, path: string) => Response>());
vi.mock('../computer/clientSessions', () => ({
  clientSessions: (_mx: unknown, apiUrl: string) => ({
    send: async (path: string) => send(apiUrl, path),
  }),
}));
const binding = vi.hoisted(() => ({ read: vi.fn<() => Promise<boolean>>() }));
vi.mock('../matrix/openidAudience', () => ({ readOpenIdBinding: binding.read }));

const primary = 'https://primary.example.org';
const secondary = 'https://secondary.example.org';
const viewer = '@alice:example.org';
const agent = '@mindroom_helper:example.org';
const config = { mindroom: { computers: { apiUrl: primary, trustedApiUrls: [secondary] } } };
const createMatrixClient = (userId = viewer) =>
  createClient({ baseUrl: 'https://example.org', userId });
const makeRoom = (
  mx: ReturnType<typeof createMatrixClient>,
  id: string,
  url?: string,
  agentMembership: 'join' | 'leave' | null = 'join'
) => {
  const room = new Room(id, mx, mx.getSafeUserId());
  room.updateMyMembership('join');
  // Keep lazy member loading disabled in the fixture as well as in the aggregate discovery.
  vi.spyOn(room, 'membersLoaded').mockReturnValue(true);
  vi.spyOn(room, 'loadMembersIfNeeded').mockResolvedValue(true);
  const state = (type: string, content: Record<string, unknown>) =>
    new MatrixEvent({
      type,
      room_id: id,
      state_key: agent,
      sender: agent,
      content,
    });
  room.currentState.setStateEvents([
    ...(agentMembership ? [state('m.room.member', { membership: agentMembership })] : []),
    ...(url ? [state(MINDROOM_SERVER_EVENT, { api_origin: url })] : []),
  ]);
  mx.store.storeRoom(room);
  mx.reEmitter.reEmit(room, [RoomEvent.MyMembership, RoomStateEvent.Events, RoomEvent.Timeline]);
  return room;
};

const row = (room: Room, id: string) => [
  triggerRowJson({ target_room_id: room.roomId, trigger_id: id }),
];
const response = (rooms: Record<string, ReturnType<typeof row>>) =>
  new Response(JSON.stringify({ rooms }));
const makeWrapper = (
  queryClient: QueryClient,
  client: () => ReturnType<typeof createMatrixClient>
) =>
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <MatrixClientProvider value={client()}>
          <ClientConfigProvider value={config}>{children}</ClientConfigProvider>
        </MatrixClientProvider>
      </QueryClientProvider>
    );
  };

beforeEach(() => {
  send.mockReset();
  binding.read.mockReset().mockResolvedValue(true);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it.each([
  ['reactive_trigger', false, true],
  ['external_trigger', true, true],
  ['silent_scheduled', false, false],
] as const)(
  '%s silent wake (encrypted: %s) sets invalidation to %s on both trigger queries',
  async (kind, encrypted, invalidates) => {
    vi.useFakeTimers();
    const mx = createMatrixClient();
    const room = makeRoom(mx, '!wake:example.org');
    const queryClient = new QueryClient();
    const keys = [
      clientTriggersOptions(mx, primary).queryKey,
      roomTriggersQueryKey(mx, primary, room.roomId),
    ];
    keys.forEach((key) => queryClient.setQueryData(key, []));
    const invalidation = () => keys.map((key) => queryClient.getQueryState(key)?.isInvalidated);
    renderHook(() => useTriggerInvalidation(mx, true), {
      wrapper: makeWrapper(queryClient, () => mx),
    });

    const silent = { 'io.mindroom.silent_scheduled': true };
    const clearEvent = {
      type: 'io.mindroom.scheduled.trigger',
      content: { ...silent, [SOURCE_KIND_KEY]: kind },
    };
    const wake = mx.getEventMapper({ decrypt: false })({
      event_id: '$wake',
      room_id: room.roomId,
      sender: agent,
      ...(encrypted
        ? {
            type: 'm.room.encrypted',
            content: { ...silent, algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'opaque' },
          }
        : clearEvent),
    });
    room.getUnfilteredTimelineSet().addLiveEvent(wake, { addToState: false });
    if (encrypted) {
      await vi.advanceTimersByTimeAsync(250);
      expect(invalidation()).toEqual([false, false]);
      await wake.attemptDecryption({ decryptEvent: async () => ({ clearEvent }) } as never);
    }
    await vi.advanceTimersByTimeAsync(250);
    expect(invalidation()).toEqual([invalidates, invalidates]);
  }
);

it('shares server requests, including for unloaded publishers but not for publishers who left', async () => {
  const mx = createMatrixClient();
  const a = makeRoom(mx, '!a:example.org');
  const b = makeRoom(mx, '!b:example.org', secondary, null);
  const c = makeRoom(mx, '!c:example.org', 'https://untrusted.example.org', null);
  const left = makeRoom(mx, '!left:example.org', secondary, 'leave');
  const wrapper = makeWrapper(new QueryClient(), () => mx);
  expect(b.getMember(agent)).toBeNull();
  let resolveBinding: (value: boolean) => void = () => undefined;
  binding.read.mockReturnValueOnce(
    new Promise((resolve) => {
      resolveBinding = resolve;
    })
  );
  send.mockImplementation((url) =>
    response(
      url === primary
        ? {
            [a.roomId]: row(a, 'primary'),
            [b.roomId]: row(b, 'wrong'),
            [c.roomId]: row(c, 'deployment'),
            [left.roomId]: row(left, 'wrong'),
          }
        : {
            [a.roomId]: row(a, 'wrong'),
            [b.roomId]: row(b, 'secondary'),
            [left.roomId]: row(left, 'wrong'),
            '!unjoined:example.org': row(c, 'wrong'),
          }
    )
  );

  const all = renderHook(() => useAllRoomTriggers(true), { wrapper });
  const single = renderHook(() => useRoomTriggers(a), { wrapper });
  expect(send).not.toHaveBeenCalled();
  await act(async () => {
    resolveBinding(true);
  });
  await waitFor(() => expect(all.result.current.size).toBe(3));
  expect(send.mock.calls).toEqual(
    expect.arrayContaining([
      [primary, '/api/client/triggers'],
      [secondary, '/api/client/triggers'],
    ])
  );
  expect(send).toHaveBeenCalledTimes(2);
  expect(all.result.current.get(a.roomId)?.[0]?.triggerId).toBe('primary');
  expect(all.result.current.get(b.roomId)?.[0]?.triggerId).toBe('secondary');
  expect(all.result.current.get(c.roomId)?.[0]?.triggerId).toBe('deployment');
  expect(all.result.current.has(left.roomId)).toBe(false);
  expect(single.result.current.triggers).toBe(all.result.current.get(a.roomId));
  expect(b.loadMembersIfNeeded).not.toHaveBeenCalled();
  expect(c.loadMembersIfNeeded).not.toHaveBeenCalled();

  act(() => b.updateMyMembership('leave'));
  await waitFor(() => expect(all.result.current.has(b.roomId)).toBe(false));
});

it('routes an unloaded agent DM after an m.direct update', async () => {
  const mx = createMatrixClient();
  const room = makeRoom(mx, '!dm:example.org', undefined, null);
  const wrapper = makeWrapper(new QueryClient(), () => mx);
  send.mockImplementation(() => response({ [room.roomId]: row(room, 'dm') }));
  const { result } = renderHook(() => useAllRoomTriggers(true), { wrapper });
  await act(async () => {});
  expect(send).not.toHaveBeenCalled();

  const direct = new MatrixEvent({ type: EventType.Direct, content: { [agent]: [room.roomId] } });
  act(() => {
    mx.store.storeAccountDataEvents([direct]);
    mx.emit(ClientEvent.AccountData, direct, undefined);
  });
  await waitFor(() => expect(result.current.get(room.roomId)?.[0]?.triggerId).toBe('dm'));
  expect(send.mock.calls).toEqual([[primary, '/api/client/triggers']]);
});

it('does not request room endpoints after the shared request rejects', async () => {
  const mx = createMatrixClient();
  makeRoom(mx, '!a:example.org');
  makeRoom(mx, '!b:example.org');
  const queryClient = new QueryClient();
  send.mockImplementation(() => {
    throw new TypeError('Failed to fetch');
  });
  const { result } = renderHook(() => useAllRoomTriggers(true), {
    wrapper: makeWrapper(queryClient, () => mx),
  });
  await waitFor(() =>
    expect(queryClient.getQueryState(clientTriggersOptions(mx, primary).queryKey)?.status).toBe(
      'error'
    )
  );
  expect(result.current.size).toBe(0);
  expect(send.mock.calls).toEqual([[primary, '/api/client/triggers']]);
});

it('keeps cached rows while paused without fetching or sharing them with another client', async () => {
  const queryClient = new QueryClient();
  let mx = createMatrixClient();
  const a = makeRoom(mx, '!a:example.org');
  const wrapper = makeWrapper(queryClient, () => mx);
  send.mockImplementation(() => response({ [a.roomId]: row(a, 'original') }));
  const all = renderHook(({ enabled }) => useAllRoomTriggers(enabled), {
    wrapper,
    initialProps: { enabled: false },
  });
  expect(all.result.current.size).toBe(0);
  expect(binding.read).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();

  all.rerender({ enabled: true });
  await waitFor(() => expect(all.result.current.get(a.roomId)?.[0]?.triggerId).toBe('original'));
  const loaded = all.result.current.get(a.roomId);
  all.rerender({ enabled: false });
  expect(all.result.current.get(a.roomId)).toBe(loaded);
  await act(async () => {
    await invalidateTriggerQueries(queryClient, mx);
  });
  expect(send).toHaveBeenCalledTimes(1);

  mx = createMatrixClient('@bob:example.org');
  makeRoom(mx, a.roomId);
  const probe = renderHook(() => useOpenIdBinding(), { wrapper });
  await waitFor(() => expect(probe.result.current).toBe(true));
  probe.unmount();
  send.mockImplementation(() => response({ [a.roomId]: row(a, 'new-account') }));
  all.rerender({ enabled: false });
  expect(all.result.current.size).toBe(0);
  expect(send).toHaveBeenCalledTimes(1);
  all.rerender({ enabled: true });
  await waitFor(() => expect(all.result.current.get(a.roomId)?.[0]?.triggerId).toBe('new-account'));
});
