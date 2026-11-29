// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ThreadTimeFilter } from '../../event-store/threads/roomThreadOverviewModel';
import { DAY_MS } from '../../event-store/threads/threadTimeFilter';
import { useThreadTimeNow } from './useThreadTimeNow';

afterEach(() => vi.useRealTimers());

it('keeps a stable clock across unrelated renders and refreshes only at the boundary or on a time selection change', () => {
  vi.useFakeTimers();
  const start = 10 * DAY_MS;
  vi.setSystemTime(start);
  const activity = [start - DAY_MS + 100];
  const { result, rerender } = renderHook(
    ({ time }: { time?: ThreadTimeFilter }) => useThreadTimeNow(time, activity, false),
    { initialProps: { time: { kind: 'within', days: 1 } } }
  );
  act(() => {
    vi.advanceTimersByTime(100);
  });
  rerender({ time: { kind: 'within', days: 1 } });
  expect(result.current).toBe(start);
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(result.current).toBe(start + 101);
  act(() => {
    vi.advanceTimersByTime(99);
  });
  rerender({ time: { kind: 'within', days: 7 } });
  expect(result.current).toBe(start + 200);
  rerender({ time: undefined });
  expect(result.current).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});
