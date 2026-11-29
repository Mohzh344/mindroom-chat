// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import type { MatrixClient } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { useWaitingSignalsVersion } from './useWaitingSignalsVersion';

const { listeners } = vi.hoisted(() => ({ listeners: new Map<string, () => void>() }));
vi.mock('../cross-room/threadSignalsReader', () => ({
  subscribeRoomSignals: (_mx: MatrixClient, roomId: string, notify: () => void) => {
    listeners.set(roomId, notify);
    return () => listeners.delete(roomId);
  },
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('invalidates the waiting filter on signal-only changes and detaches when inactive', () => {
  vi.useFakeTimers();
  const mx = {} as MatrixClient;
  const roomIds = ['!sketch:example.org', '!samples:example.org'];
  const { result, rerender } = renderHook(
    ({ enabled }) => useWaitingSignalsVersion(mx, roomIds, enabled),
    { initialProps: { enabled: false } }
  );
  expect(listeners.size).toBe(0);
  rerender({ enabled: true });
  expect([...listeners.keys()]).toEqual(roomIds);
  act(() => {
    roomIds.forEach((roomId) => listeners.get(roomId)?.());
    vi.advanceTimersByTime(150);
  });
  expect(result.current).toBe(1);
  act(() => listeners.get(roomIds[0]!)?.());
  rerender({ enabled: false });
  act(() => {
    vi.advanceTimersByTime(150);
  });
  expect(listeners.size).toBe(0);
  expect(result.current).toBe(1);
});
