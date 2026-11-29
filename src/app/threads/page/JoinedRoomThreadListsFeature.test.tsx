// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  JoinedRoomThreadListsFeature,
  THREAD_LISTS_START_DELAY_MS,
} from './JoinedRoomThreadListsFeature';

const { state, list } = vi.hoisted(() => ({ state: { catchingUp: true }, list: vi.fn() }));

vi.mock('../../matrix/hooks/useMatrixClient', () => {
  const client = {};
  return { useMatrixClient: () => client };
});
vi.mock('../../matrix/hooks/useInitialClientCatchup', () => ({
  useInitialClientCatchup: () => state.catchingUp,
}));
vi.mock('./useJoinedRoomThreadLists', () => ({
  useJoinedRoomThreadLists: list,
}));

let host: HTMLDivElement;
let root: Root;

const render = () => act(() => root.render(<JoinedRoomThreadListsFeature />));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.catchingUp = true;
  list.mockClear();
  host = document.createElement('div');
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('lists no thread while the first sync is still catching up', () => {
  render();
  act(() => {
    vi.advanceTimersByTime(THREAD_LISTS_START_DELAY_MS * 10);
  });

  expect(list.mock.calls.length).toBe(0);
});

it('lists the joined rooms a while after the first sync caught up, once the page is idle', () => {
  render();
  state.catchingUp = false;
  render();

  act(() => {
    vi.advanceTimersByTime(THREAD_LISTS_START_DELAY_MS - 1);
  });
  expect(list.mock.calls.length).toBe(0);

  act(() => {
    vi.advanceTimersByTime(1);
  });
  act(() => {
    vi.runOnlyPendingTimers();
  });
  expect(list).toHaveBeenCalledWith(false, undefined, true, 'background');
});

it('keeps listing when a later sync catches up again', () => {
  state.catchingUp = false;
  render();
  act(() => {
    vi.advanceTimersByTime(THREAD_LISTS_START_DELAY_MS);
  });
  act(() => {
    vi.runOnlyPendingTimers();
  });
  const calls = list.mock.calls.length;
  expect(calls).toBeGreaterThan(0);

  state.catchingUp = true;
  render();

  expect(list.mock.calls.length).toBeGreaterThan(calls);
});

it('starts its wait again when a reconnection catches up before the wait ends', () => {
  state.catchingUp = false;
  render();
  act(() => {
    vi.advanceTimersByTime(THREAD_LISTS_START_DELAY_MS - 1);
  });
  state.catchingUp = true;
  render();
  state.catchingUp = false;
  render();

  act(() => {
    vi.advanceTimersByTime(THREAD_LISTS_START_DELAY_MS - 1);
  });
  expect(list.mock.calls.length).toBe(0);
  act(() => {
    vi.advanceTimersByTime(1);
  });
  act(() => {
    vi.runOnlyPendingTimers();
  });
  expect(list.mock.calls.length).toBeGreaterThan(0);
});
