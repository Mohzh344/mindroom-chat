// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import type { MatrixClient } from 'matrix-js-sdk';
import { logger } from 'matrix-js-sdk/lib/logger';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useLoadedRoomMembers } from './useLoadedRoomMembers';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const createClient = () => {
  const pending = new Map<string, (error?: Error) => void>();
  const loaded = new Set<string>();
  const started: string[] = [];
  const mx = {
    getRoom: (roomId: string) => ({
      roomId,
      membersLoaded: () => loaded.has(roomId),
      loadMembersIfNeeded: () =>
        new Promise<void>((resolve, reject) => {
          started.push(roomId);
          pending.set(roomId, (error) => {
            if (error) reject(error);
            else {
              loaded.add(roomId);
              resolve();
            }
          });
        }),
    }),
  } as unknown as MatrixClient;
  const settle = (roomId: string, error?: Error) =>
    act(async () => {
      const finish = pending.get(roomId);
      if (!finish) throw new Error(`No member load started for ${roomId}`);
      finish(error);
    });
  return { mx, started, settle };
};

const advance = (ms: number) => {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
};

it('shares four load lanes across consumers and does not reset the 250 ms batch window', async () => {
  const { mx, started, settle } = createClient();
  const first = renderHook(() => useLoadedRoomMembers(mx, ['a', 'b', 'c', 'd', 'e']));
  const second = renderHook(() => useLoadedRoomMembers(mx, ['a', 'f']));
  await act(async () => undefined);
  expect(started).toEqual(['a', 'b', 'c', 'd']);

  await settle('a');
  advance(100);
  await settle('b');
  expect(started).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  advance(149);
  expect(first.result.current).toBe(0);
  expect(second.result.current).toBe(0);
  advance(1);
  expect(first.result.current).toBe(1);
  expect(second.result.current).toBe(1);
});

it.each(['success', 'failure'])(
  'flushes immediately when the last load ends in %s',
  async (outcome) => {
    const { mx, settle } = createClient();
    const { result } = renderHook(() => useLoadedRoomMembers(mx, ['a', 'b']));
    await act(async () => undefined);

    await settle('a');
    expect(result.current).toBe(0);
    if (outcome === 'failure') vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    await settle('b', outcome === 'failure' ? new Error('Room members unavailable') : undefined);
    expect(result.current).toBe(1);
    advance(250);
    expect(result.current).toBe(1);
  }
);

it('publishes completed member loads when the requested rooms change mid-batch', async () => {
  const { mx, settle } = createClient();
  const { result, rerender } = renderHook(({ roomIds }) => useLoadedRoomMembers(mx, roomIds), {
    initialProps: { roomIds: ['a', 'b'] },
  });
  await act(async () => undefined);
  await settle('a');
  advance(100);
  expect(result.current).toBe(0);

  rerender({ roomIds: ['a', 'c'] });
  expect(result.current).toBe(1);
});

it('ignores loads that finish after their rooms are no longer requested', async () => {
  const { mx, settle } = createClient();
  const { result, rerender } = renderHook(({ roomIds }) => useLoadedRoomMembers(mx, roomIds), {
    initialProps: { roomIds: ['a', 'b'] },
  });
  await act(async () => undefined);

  rerender({ roomIds: [] });
  await settle('a');
  await settle('b');
  advance(250);
  expect(result.current).toBe(0);
});
