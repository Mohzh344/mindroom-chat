// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import type { PropsWithChildren } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { useRoomScheduleStatus } from './useRoomScheduleStatus';

const SERVER = 'https://mindroom.example.org';
const mocks = vi.hoisted(() => ({
  route: vi.fn<() => { apiUrl?: string; pending: boolean }>(),
  send: vi.fn(),
}));
vi.mock('../computer/useRoomMindroomServer', () => ({ useRoomMindroomServer: mocks.route }));
vi.mock('../computer/clientSessions', () => ({ clientSessions: () => ({ send: mocks.send }) }));

const mx = {} as MatrixClient;
const room = (membership = 'join') =>
  ({ roomId: '!ops:example.org', getMyMembership: () => membership }) as Room;
const mountStatus = (initialProps: Room) => {
  const client = new QueryClient();
  return renderHook(useRoomScheduleStatus, {
    initialProps,
    wrapper: ({ children }: PropsWithChildren) => (
      <MatrixClientProvider value={mx}>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </MatrixClientProvider>
    ),
  });
};

const advance = async (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

it('waits for a joined room and resolved server, keeping a stable empty fallback on 404', async () => {
  vi.useFakeTimers();
  mocks.route.mockReturnValue({ pending: true, apiUrl: SERVER });
  const view = mountStatus(room());
  const empty = view.result.current;
  await advance(1);
  mocks.route.mockReturnValue({ pending: false });
  view.rerender(room());
  await advance(1);
  mocks.route.mockReturnValue({ pending: false, apiUrl: SERVER });
  view.rerender(room('invite'));
  await advance(1);
  expect(mocks.send).not.toHaveBeenCalled();

  mocks.send.mockResolvedValue(new Response(null, { status: 404 }));
  view.rerender(room());
  await advance(2);
  expect(view.result.current).toBe(empty);
  expect(mocks.send).toHaveBeenCalledTimes(1);
});

it('polls while mounted and stops when the overlay closes', async () => {
  vi.useFakeTimers();
  mocks.route.mockReturnValue({ pending: false, apiUrl: SERVER });
  mocks.send.mockResolvedValueOnce(Response.json({ tasks: { morning: { run_count: 9 } } }));
  mocks.send.mockResolvedValueOnce(Response.json({ tasks: { morning: { run_count: 10 } } }));
  const view = mountStatus(room());
  await advance(2);
  expect(view.result.current.morning?.runCount).toBe(9);

  await advance(30_000);
  expect(view.result.current.morning?.runCount).toBe(10);
  view.unmount();
  await advance(60_000);
  expect(mocks.send).toHaveBeenCalledTimes(2);
});
