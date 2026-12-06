import { expect, it } from 'vitest';
import { DAY_MS } from '../../event-store/threads/threadTimeFilter';
import {
  compactListBlockGroups,
  compactListTiers,
  listedTimeBandBlockGroups,
} from './compactBlockGroups';

const now = new Date(2026, 10, 29, 14).getTime();
const cutoffTs = now - 30 * DAY_MS;
const timestamps = new Map([
  ['today', now],
  ['this-week', now - DAY_MS],
  ['older', cutoffTs + 1],
  ['at-cutoff', cutoffTs],
  ['old', cutoffTs - 1],
]);
const getTs = (id: string) => timestamps.get(id);
const onOpen = () => undefined;
const staleDivider = { count: 2, days: 30, onOpen };
const stale = { ...staleDivider, eligibleIds: new Set(['old', 'offscreen']), cutoffTs };

it('replaces Older when its first row is at the cutoff, even if that row is ineligible', () => {
  const ids = ['today', 'this-week', 'at-cutoff', 'old'];
  expect(listedTimeBandBlockGroups(ids, getTs, now, stale)).toMatchObject([
    { key: 'band:today', rootIds: ['today'], band: 'today' },
    { key: 'band:thisWeek', rootIds: ['this-week'], band: 'thisWeek' },
    { key: 'stale', rootIds: ['at-cutoff', 'old'], staleDivider },
  ]);
});

it('splits Older at the cutoff without moving cards', () => {
  const ids = ['today', 'older', 'at-cutoff', 'old'];
  expect(listedTimeBandBlockGroups(ids, getTs, now, stale)).toMatchObject([
    { key: 'band:today', rootIds: ['today'], band: 'today' },
    { key: 'band:older', rootIds: ['older'], band: 'older' },
    { key: 'stale', rootIds: ['at-cutoff', 'old'], staleDivider },
  ]);
});

it('adds a single stale group when all ordinary rows are old, excluding pins', () => {
  const ids = ['at-cutoff', 'pinned', 'old'];
  const action = { count: 1, days: 14, onOpen };
  const groups = compactListBlockGroups(compactListTiers(ids, new Set(['pinned'])), getTs, now, {
    ...action,
    cutoffTs: now - 14 * DAY_MS,
    eligibleIds: new Set(['pinned', 'old']),
  });
  expect(groups).toMatchObject([
    { key: 'pinned', rootIds: ['pinned'], pinned: true },
    { key: 'stale', rootIds: ['at-cutoff', 'old'], staleDivider: action },
  ]);
});

it.each<[string, string[], number | undefined]>([
  ['the held order straddles the cutoff', ['today', 'at-cutoff', 'older', 'old'], now],
  ['a tail timestamp is unknown', ['today', 'old', 'unknown'], now],
  ['no visible tail rows are eligible', ['today', 'at-cutoff'], now],
  ['the band clock is disabled', ['today', 'old'], undefined],
])('preserves existing groups when %s', (_, ids, bandNow) => {
  const groups = listedTimeBandBlockGroups(ids, getTs, bandNow, stale);
  expect(groups).toEqual(listedTimeBandBlockGroups(ids, getTs, bandNow));
  expect(groups.flatMap(({ rootIds }) => rootIds)).toEqual(ids);
});
