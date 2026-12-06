// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  compactListBlockGroups,
  compactListTiers,
  compactSectionBlockGroups,
} from './compactBlockGroups';
import {
  buildTimeBandBeforeIdMap,
  nextTimeBandMidnightTs,
  partitionTimeBands,
  splitLeadingPinnedIds,
  startOfLocalToday,
  useTimeBandNow,
} from './compactTimeBands';

const day = 86_400_000;
const now = new Date(2026, 10, 29, 14).getTime();
const midnight = new Date(2026, 10, 29).getTime();
const tsById = new Map([
  ['today', midnight],
  ['yesterday', midnight - 1],
  ['week-edge', midnight - 6 * day],
  ['old', midnight - 6 * day - 1],
  ['pinned', now + 1],
]);
const getTs = (id: string) => tsById.get(id);

afterEach(() => vi.useRealTimers());

it('uses local midnight and inclusive today and six-day cutoffs', () => {
  expect(startOfLocalToday(now)).toBe(midnight);
  expect(nextTimeBandMidnightTs(now)).toBe(new Date(2026, 10, 30).getTime());
  expect(nextTimeBandMidnightTs(new Date(2026, 11, 31, 18).getTime())).toBe(
    new Date(2027, 0, 1).getTime()
  );
  expect(
    partitionTimeBands(['old', 'yesterday', 'today', 'missing', 'week-edge'], getTs, now)
  ).toEqual([
    { band: 'today', rootIds: ['today'] },
    { band: 'thisWeek', rootIds: ['yesterday', 'week-edge'] },
    { band: 'older', rootIds: ['old', 'missing'] },
  ]);
});

it('suppresses empty and single-band dividers and omits empty intermediary bands', () => {
  expect(partitionTimeBands([], getTs, now)).toBeUndefined();
  expect(partitionTimeBands(['old', 'missing'], getTs, now)).toBeUndefined();
  expect(partitionTimeBands(['today', 'missing'], getTs, now)?.map(({ band }) => band)).toEqual([
    'today',
    'older',
  ]);
});

it('excludes leading pins from bands and maps the first row of each unpinned band', () => {
  const pins = new Set(['pinned']);
  const ids = ['pinned', 'today', 'yesterday', 'week-edge', 'old', 'missing'];
  expect(splitLeadingPinnedIds(ids, pins)).toEqual([['pinned'], ids.slice(1)]);
  expect(splitLeadingPinnedIds(['pinned'], pins)).toEqual([['pinned'], []]);
  expect(buildTimeBandBeforeIdMap(ids, pins, getTs, now)).toEqual(
    new Map([
      ['today', 'today'],
      ['yesterday', 'thisWeek'],
      ['old', 'older'],
    ])
  );
  expect(buildTimeBandBeforeIdMap(['pinned', 'missing'], pins, getTs, now)).toBeUndefined();
  expect(
    buildTimeBandBeforeIdMap(['today', 'pinned', 'missing'], pins, getTs, now)
  ).toBeUndefined();
});

it('groups sections only at Needs you with one header and no pin divider', () => {
  const needsYou = { id: 'needsYou', rootIds: ['pinned', 'today', 'missing'] } as const;
  const section = { ...needsYou, rootIds: [...needsYou.rootIds] };
  const pins = new Set(['pinned']);
  expect(compactSectionBlockGroups([section], [], pins, tsById, now)).toEqual([
    { key: 'needsYou:pinned', rootIds: ['pinned'], section },
    { key: 'needsYou:today', rootIds: ['today'], band: 'today' },
    { key: 'needsYou:older', rootIds: ['missing'], band: 'older' },
  ]);
  expect(compactSectionBlockGroups([section], ['needsYou'], pins, tsById, now)).toEqual([
    { key: 'needsYou', rootIds: [], section },
  ]);
});

it('keeps a temporarily held list order even if live timestamps are now out of order', () => {
  const pins = new Set(['pinned']);
  expect(
    compactListBlockGroups(compactListTiers(['pinned', 'old', 'today'], pins), getTs, now)
  ).toEqual([
    { key: 'pinned', rootIds: ['pinned'], pinned: true },
    { key: 'ordinary', rootIds: ['old', 'today'] },
  ]);
});

describe('useTimeBandNow', () => {
  it('arms one timer at a time for local midnight, then cancels when disabled or unmounted', () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const next = nextTimeBandMidnightTs(now);
    const { result, rerender, unmount } = renderHook(useTimeBandNow, { initialProps: false });
    expect(vi.getTimerCount()).toBe(0);
    rerender(true);
    expect(vi.getTimerCount()).toBe(1);
    act(() => {
      vi.advanceTimersByTime(next - now - 1);
    });
    expect(result.current).toBe(now);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current).toBe(next);
    expect(vi.getTimerCount()).toBe(1);
    rerender(false);
    expect(vi.getTimerCount()).toBe(0);
    act(() => {
      vi.advanceTimersByTime(day + 1);
    });
    rerender(true);
    expect(result.current).toBe(Date.now());
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
