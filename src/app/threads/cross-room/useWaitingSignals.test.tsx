// @vitest-environment jsdom
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { Activity } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { useRoomSignalsVersion } from './useWaitingSignals';

const { listeners } = vi.hoisted(() => ({ listeners: new Map<string, () => void>() }));
vi.mock('./threadSignalsReader', () => ({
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
    ({ enabled }) => useRoomSignalsVersion(mx, roomIds, { enabled }).version,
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

it('invalidates memoized waiting signals on Activity reveal', () => {
  const mx = {} as MatrixClient;
  const roomIds = ['!room:example.org'];
  function Probe({ ids }: { ids: string[] }) {
    return <output>{useRoomSignalsVersion(mx, ids, { enabled: true }).version}</output>;
  }
  const tree = (mode: 'visible' | 'hidden', ids = roomIds) => (
    <Activity mode={mode}>
      <Probe ids={ids} />
    </Activity>
  );
  const view = render(tree('visible'));
  expect(view.container.textContent).toBe('0');
  view.rerender(tree('hidden'));
  expect(listeners.size).toBe(0);
  view.rerender(tree('visible'));
  expect(view.container.textContent).toBe('1');
  expect(listeners.size).toBe(1);
  view.rerender(tree('visible', [...roomIds]));
  expect(view.container.textContent).toBe('1');
});
