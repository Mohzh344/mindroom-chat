import { removeScopeRule } from '../../event-store/threads/threadFilterScope';
import { expect, it } from 'vitest';
import type { ThreadScopeRules } from '../../event-store/threads/roomThreadOverviewModel';
import { getScopeRuleLabel, resolveScopeRoomIds, toggleScopeRule } from './roomScopeGroups';
import { scopeFixture } from './roomScopeGroups.test.shared';

it('expands full descendant trees, independent of overlapping display branches', () => {
  const { groups, allRoomIds } = scopeFixture();
  const resolve = (rules?: ThreadScopeRules) => [
    ...resolveScopeRoomIds(rules, allRoomIds, groups.roomIdsByRule),
  ];
  expect(resolve()).toEqual(allRoomIds);
  expect(resolve({ include: ['space:!tech', 'space:!writing', 'group:dm'] })).toEqual([
    '!api',
    '!shared',
    '!drafts',
    '!dm',
  ]);
  expect(
    resolve({
      include: ['space:!tech', 'space:!writing', 'group:dm'],
      exclude: ['space:!platform', 'group:dm'],
    })
  ).toEqual(['!drafts']);
  expect(resolve({ exclude: ['group:unspaced', 'group:agent'] })).toEqual([
    '!api',
    '!shared',
    '!drafts',
    '!dm',
  ]);
});

it('preserves empty results for missing includes, intersecting rules, and exclusion of every room', () => {
  const { groups, allRoomIds } = scopeFixture('!tech');
  const resolve = (rules: ThreadScopeRules) => [
    ...resolveScopeRoomIds(rules, allRoomIds, groups.roomIdsByRule),
  ];
  expect(groups.spaces.map(({ id }) => id)).toEqual(['space:!tech']);
  expect(groups.categories).toEqual([]);
  expect(resolve({ include: ['space:!platform'] })).toEqual(['!api', '!shared']);
  expect(resolve({ include: ['space:!writing'] })).toEqual([]);
  expect(resolve({ include: ['room:!missing'] })).toEqual([]);
  expect(resolve({ include: ['space:!tech'], exclude: ['space:!platform'] })).toEqual([]);
  expect(resolve({ exclude: ['space:!tech'] })).toEqual([]);
  expect(getScopeRuleLabel('room:!missing', groups.options, () => '')).toBe('!missing');
});

it('switches a rule between polarities and only removes the requested rule', () => {
  const tech = toggleScopeRule(undefined, 'include', 'space:!tech');
  const techAndDM = toggleScopeRule(tech, 'include', 'group:dm');
  const moved = toggleScopeRule(techAndDM, 'exclude', 'space:!tech');
  expect(moved).toEqual({ include: ['group:dm'], exclude: ['space:!tech'] });
  expect(removeScopeRule(moved, 'include', 'space:!tech')).toEqual(moved);
  expect(removeScopeRule(moved, 'include', 'group:dm')).toEqual({ exclude: ['space:!tech'] });
  expect(toggleScopeRule(tech, 'include', 'space:!tech')).toBeUndefined();
});
