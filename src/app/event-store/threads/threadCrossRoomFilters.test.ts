import { expect, it } from 'vitest';
import {
  applyThreadSearchQuery,
  createDefaultThreadFilterState,
  createThreadSortControlSignature,
  deserializeThreadFilterState,
  hasActiveThreadFilters,
  hasSearchOnlyThreadFilters,
  projectThreadFilterState,
  serializeThreadFilterState,
  showsFilteredEmptyState,
  type ThreadFilterState,
} from './roomThreadOverviewModel';

const defaults = createDefaultThreadFilterState();
const all: ThreadFilterState = {
  ...defaults,
  unread: 'include',
  time: { kind: 'within', days: 30 },
  waiting: 'exclude',
  dm: 'include',
  agent: 'exclude',
  inTerms: [{ value: 'Sample Room', state: 'include' }],
  fromTerms: [{ value: 'me', state: 'exclude' }],
};

it('round-trips cross-room state without adding new fields to legacy or default states', () => {
  expect(deserializeThreadFilterState(serializeThreadFilterState(all))).toEqual(all);
  const old = serializeThreadFilterState(defaults);
  expect(old).not.toHaveProperty('recency');
  expect(old).not.toHaveProperty('inTerms');
  expect(
    deserializeThreadFilterState({
      ...old,
      recency: 'yesterday',
      waiting: true,
      dm: 'any',
      agent: 'sometimes',
      inTerms: ['room'],
      fromTerms: {},
    })
  ).toEqual(defaults);
  expect(
    deserializeThreadFilterState({
      ...old,
      fromTerms: [
        { value: ' Test  User ', state: 'include' },
        { value: 'test user', state: 'exclude' },
        { value: ' ', state: 'include' },
      ],
    }).fromTerms
  ).toEqual([{ value: 'test user', state: 'exclude' }]);
});

it('keeps cross-room controls and unread active without agents; room search is still plain text', () => {
  expect(projectThreadFilterState(all, false)).toEqual(all);
  expect(
    applyThreadSearchQuery(defaults, 'is:unread is:dm', false, { crossRoom: true })
  ).toMatchObject({ unread: 'include', dm: 'include' });
  expect(applyThreadSearchQuery(defaults, 'is:unread is:dm', false)).toMatchObject({
    unread: 'any',
    freeText: 'is:unread is:dm',
  });
});

it('counts and signs each filter even without free text or legacy status filters', () => {
  const base = createThreadSortControlSignature({ state: defaults });
  for (const key of ['time', 'waiting', 'dm', 'agent', 'inTerms', 'fromTerms'] as const) {
    const state = { ...defaults, [key]: all[key] };
    expect(hasActiveThreadFilters(state), key).toBe(true);
    expect(hasSearchOnlyThreadFilters(state), key).toBe(!['time', 'agent'].includes(key));
    expect(showsFilteredEmptyState(0, 1, state), key).toBe(true);
    expect(createThreadSortControlSignature({ state }), key).not.toBe(base);
  }
});
