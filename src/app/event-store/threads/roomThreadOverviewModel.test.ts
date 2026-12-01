import { describe, expect, it } from 'vitest';
import { serializeThreadFilterQuery } from './threadFilterDsl';
import {
  applyThreadSearchQuery,
  createDefaultRoomThreadFilterState,
  createDefaultThreadFilterState,
  createThreadSortControlSignature,
  deserializeThreadFilterState,
  hasActiveThreadFilters,
  hasChosenThreadFilters,
  hasSearchOnlyThreadFilters,
  projectThreadFilterState,
  serializeThreadFilterState,
  type ThreadFilterState,
} from './roomThreadOverviewModel';

const makeDefaultState = (overrides?: Partial<ThreadFilterState>): ThreadFilterState => ({
  resolved: 'any',
  snoozed: 'any',
  streaming: 'any',
  scheduled: 'any',
  unread: 'any',
  idle: 'any',
  sortBy: 'natural',
  sortDirection: 'desc',
  tags: new Map(),
  freeText: '',
  unsupportedQuery: '',
  statusMode: 'and',
  ...overrides,
});

describe('roomThreadOverviewModel', () => {
  describe('filter state serialization', () => {
    it('keeps personal visibility out of search and stores only the explicit overrides', () => {
      const state = makeDefaultState();
      const hide = makeDefaultState({ ignored: 'exclude' });
      expect(hasActiveThreadFilters(hide)).toBe(false);
      expect(serializeThreadFilterState(hide)).not.toHaveProperty('ignored');
      expect(serializeThreadFilterQuery(hide)).toBe('');
      expect(createThreadSortControlSignature({ state: hide })).toBe(
        createThreadSortControlSignature({ state })
      );

      const show = makeDefaultState({ ignored: 'any' });
      const only = makeDefaultState({ ignored: 'include' });
      expect(deserializeThreadFilterState(serializeThreadFilterState(show)).ignored).toBe('any');
      expect(deserializeThreadFilterState(serializeThreadFilterState(only)).ignored).toBe(
        'include'
      );
      expect(hasActiveThreadFilters(show)).toBe(true);
      expect(createThreadSortControlSignature({ state: show })).not.toBe(
        createThreadSortControlSignature({ state: only })
      );
      const searched = applyThreadSearchQuery(only, 'potting is:unread', true);
      expect(searched.ignored).toBe('include');
      expect(serializeThreadFilterQuery(searched)).toBe('is:unread potting');
    });

    it('round-trips the default filter state', async () => {
      const {
        createDefaultThreadFilterState,
        deserializeThreadFilterState,
        serializeThreadFilterState,
      } = await import('./roomThreadOverviewModel');

      const state = createDefaultThreadFilterState();
      expect(serializeThreadFilterState(state)).toEqual({
        v: 2,
        resolved: 'any',
        snoozed: 'any',
        streaming: 'any',
        scheduled: 'any',
        unread: 'any',
        idle: 'any',
        sortBy: 'lastReply',
        sortDirection: 'desc',
        tags: {},
        freeText: '',
        unsupportedQuery: '',
        statusMode: 'and',
        forMe: false,
      });
      expect(deserializeThreadFilterState(serializeThreadFilterState(state))).toEqual(state);
    });

    it('round-trips non-default filters, sort state, tags, search, and OR mode', async () => {
      const { deserializeThreadFilterState, serializeThreadFilterState } =
        await import('./roomThreadOverviewModel');
      const state = makeDefaultState({
        resolved: 'include',
        snoozed: 'include',
        streaming: 'exclude',
        scheduled: 'include',
        unread: 'exclude',
        idle: 'include',
        sortBy: 'lastReply',
        sortDirection: 'asc',
        freeText: 'hello',
        statusMode: 'or',
        tags: new Map([
          ['blocked', 'exclude'],
          ['needs-review', 'include'],
        ]),
      });

      expect(deserializeThreadFilterState(serializeThreadFilterState(state))).toEqual(state);
    });

    it('sanitizes malformed persisted filter state', async () => {
      const { deserializeThreadFilterState } = await import('./roomThreadOverviewModel');

      const result = deserializeThreadFilterState({
        v: 1,
        resolved: 'bad',
        streaming: 'include',
        scheduled: 'exclude',
        unread: 123,
        idle: 'any',
        sortBy: 'bad',
        sortDirection: 'bad',
        tags: {
          priority: 'include',
          ignored: 'any',
          blocked: 'exclude',
          invalid: 'wat',
        },
        searchQuery: 42,
        statusMode: 'wat',
      });

      expect(result).toEqual({
        resolved: 'any',
        snoozed: 'exclude',
        streaming: 'include',
        scheduled: 'exclude',
        unread: 'any',
        idle: 'any',
        sortBy: 'lastReply',
        sortDirection: 'desc',
        tags: new Map([
          ['blocked', 'exclude'],
          ['priority', 'include'],
        ]),
        freeText: '',
        unsupportedQuery: '',
        statusMode: 'and',
      });
    });

    it('reads a stored filter state without a snoozed key as excluding snoozed threads', async () => {
      const { deserializeThreadFilterState, serializeThreadFilterState } =
        await import('./roomThreadOverviewModel');
      const stored = { ...serializeThreadFilterState(makeDefaultState()) } as Record<
        string,
        unknown
      >;
      delete stored.snoozed;

      expect(deserializeThreadFilterState(stored).snoozed).toBe('exclude');
      expect(deserializeThreadFilterState({ ...stored, snoozed: 'bad' }).snoozed).toBe('exclude');
      expect(deserializeThreadFilterState({ ...stored, snoozed: 'any' }).snoozed).toBe('any');
      // A v1 state stored its filters as a query too; one without is:snoozed excludes them.
      expect(
        deserializeThreadFilterState({ ...stored, v: 1, searchQuery: '-is:resolved' })
      ).toMatchObject({ resolved: 'exclude', snoozed: 'exclude' });
      expect(
        deserializeThreadFilterState({ ...stored, v: 1, searchQuery: 'is:snoozed' }).snoozed
      ).toBe('include');
      const { snoozed: _ignored, ...withoutSnoozed } = makeDefaultState();
      expect(serializeThreadFilterState(withoutSnoozed as ThreadFilterState).snoozed).toBe(
        'exclude'
      );
    });
  });

  describe('filter state helpers', () => {
    it('shows the hidden-filters dot only for choices beyond the view defaults', () => {
      const compact = createDefaultRoomThreadFilterState('compact');
      expect(hasActiveThreadFilters(compact)).toBe(true);
      expect(hasChosenThreadFilters(compact, compact)).toBe(false);
      expect(hasChosenThreadFilters({ ...compact, resolved: 'any' }, compact)).toBe(true);
      expect(hasChosenThreadFilters({ ...compact, snoozed: 'any' }, compact)).toBe(true);
      const threads = createDefaultRoomThreadFilterState('threads');
      expect(hasChosenThreadFilters(threads, threads)).toBe(false);
      expect(hasChosenThreadFilters({ ...threads, snoozed: 'exclude' }, threads)).toBe(true);
    });

    it('counts For me as an active choice only when enabled', async () => {
      const { hasActiveThreadFilters, hasChosenThreadFilters } =
        await import('./roomThreadOverviewModel');
      const defaults = createDefaultThreadFilterState();
      const active = { ...defaults, forMe: true };
      expect(hasActiveThreadFilters(active)).toBe(true);
      expect(hasChosenThreadFilters(active, defaults)).toBe(true);
      expect(defaults.forMe).toBe(false);
      expect(createDefaultThreadFilterState().forMe).toBe(false);
    });

    it('cycles natural/last-reply sort modes in the UI order', async () => {
      const { cycleSortMode } = await import('./roomThreadOverviewModel');

      expect(cycleSortMode(makeDefaultState({ sortBy: 'natural' }))).toEqual({
        sortBy: 'lastReply',
        sortDirection: 'desc',
      });
      expect(
        cycleSortMode(makeDefaultState({ sortBy: 'lastReply', sortDirection: 'desc' }))
      ).toEqual({
        sortBy: 'lastReply',
        sortDirection: 'asc',
      });
      expect(
        cycleSortMode(makeDefaultState({ sortBy: 'lastReply', sortDirection: 'asc' }))
      ).toEqual({
        sortBy: 'natural',
        sortDirection: 'desc',
      });
    });

    it('detects active/default room-overview states', async () => {
      const { hasActiveThreadFilters, isRoomThreadOverviewActive } =
        await import('./roomThreadOverviewModel');

      const defaultState = createDefaultThreadFilterState();
      expect(hasActiveThreadFilters(defaultState)).toBe(false);
      expect(isRoomThreadOverviewActive(undefined, defaultState)).toBe(true);
      expect(isRoomThreadOverviewActive('$thread', defaultState)).toBe(false);

      const workingState = makeDefaultState({
        streaming: 'include',
        scheduled: 'include',
        statusMode: 'or',
      });
      expect(hasActiveThreadFilters(workingState)).toBe(true);
    });

    it('keeps Natural sort chronological when Show ignored is the only active control', async () => {
      const { isRoomThreadOverviewActive } = await import('./roomThreadOverviewModel');
      const showIgnored = makeDefaultState({ ignored: 'any' });
      expect(hasActiveThreadFilters(showIgnored)).toBe(true);
      expect(isRoomThreadOverviewActive(undefined, showIgnored)).toBe(false);
      expect(isRoomThreadOverviewActive(undefined, { ...showIgnored, ignored: 'include' })).toBe(
        true
      );
      expect(isRoomThreadOverviewActive(undefined, { ...showIgnored, unread: 'include' })).toBe(
        true
      );
    });

    it('counts only the filters that just the search query shows', async () => {
      const { hasSearchOnlyThreadFilters } = await import('./roomThreadOverviewModel');

      expect(hasSearchOnlyThreadFilters(makeDefaultState({ snoozed: 'exclude' }))).toBe(false);
      expect(
        hasSearchOnlyThreadFilters(makeDefaultState({ tags: new Map([['review', 'include']]) }))
      ).toBe(false);
      expect(hasSearchOnlyThreadFilters(makeDefaultState({ people: ['@a:x'] }))).toBe(false);
      expect(hasSearchOnlyThreadFilters(makeDefaultState({ freeText: 'deploy' }))).toBe(true);
      expect(hasSearchOnlyThreadFilters(makeDefaultState({ unsupportedQuery: 'foo:bar' }))).toBe(
        true
      );
      expect(hasSearchOnlyThreadFilters(makeDefaultState({ unread: 'include' }))).toBe(false);
      expect(hasSearchOnlyThreadFilters(makeDefaultState({ snoozed: 'include' }))).toBe(false);
    });
  });

  describe('tag filter helpers', () => {
    it('adds, removes, and counts tag filters', async () => {
      const { addTagFilter, collectAvailableRoomTags, removeTagFilter } =
        await import('./roomThreadOverviewModel');

      const defaultState = makeDefaultState();
      const added = addTagFilter(defaultState, 'blocked');
      expect(added.tags.get('blocked')).toBe('include');
      expect(removeTagFilter(added, 'blocked').tags.has('blocked')).toBe(false);

      expect(
        collectAvailableRoomTags(
          new Map([
            ['$a', { tags: { resolved: {}, priority: {} } }],
            ['$b', { tags: { blocked: {}, priority: {} } }],
            ['$c', { tags: null }],
          ])
        )
      ).toEqual(['blocked', 'priority', 'resolved']);
    });
  });

  describe('thread ordering helpers', () => {
    it('applies frozen order while preserving new live ids', async () => {
      const { applyFrozenThreadOrder } = await import('./roomThreadOverviewModel');

      expect(applyFrozenThreadOrder(['$c', '$missing', '$a'], ['$a', '$b', '$c', '$d'])).toEqual([
        '$c',
        '$a',
        '$b',
        '$d',
      ]);
    });

    it('creates stable sort-control signatures', async () => {
      const { createThreadSortControlSignature } = await import('./roomThreadOverviewModel');
      const state = makeDefaultState({
        tags: new Map([
          ['z', 'include'],
          ['a', 'exclude'],
        ]),
      });

      expect(createThreadSortControlSignature({ state, searchQuery: 'needle' })).toContain(
        '"searchQuery":"needle"'
      );
      expect(createThreadSortControlSignature({ state })).toBe(
        createThreadSortControlSignature({
          state: makeDefaultState({
            tags: new Map([
              ['a', 'exclude'],
              ['z', 'include'],
            ]),
          }),
        })
      );
    });
  });

  it('projects away agent-only statuses and optionally normalizes a collapsed OR', () => {
    const state = makeDefaultState({
      resolved: 'exclude',
      unread: 'include',
      streaming: 'include',
      scheduled: 'exclude',
      idle: 'include',
      statusMode: 'or',
      time: { kind: 'within', days: 7 },
    });
    const projected = {
      ...state,
      streaming: 'any',
      scheduled: 'any',
      idle: 'any',
    };
    const options = { normalizeStatusMode: true };
    expect(projectThreadFilterState(state, false)).toEqual(projected);
    expect(projectThreadFilterState(state, false, options)).toEqual({
      ...projected,
      statusMode: 'and',
    });
    expect(projectThreadFilterState({ ...state, resolved: 'include' }, false, options)).toEqual({
      ...projected,
      resolved: 'include',
    });
    expect(projectThreadFilterState(state, true, options)).toBe(state);
  });
});

it.each([
  ['all', 'any', 'any', 'any'],
  ['needsYou', 'exclude', 'exclude', 'any'],
  ['done', 'include', 'any', 'any'],
  ['working', 'exclude', 'exclude', 'include'],
  ['later', 'exclude', 'any', 'any'],
] as const)(
  'migrates the legacy %s tab and preserves every non-status filter',
  (tab, resolved, snoozed, streaming) => {
    const state = makeDefaultState({
      resolved: 'include',
      snoozed: 'include',
      streaming: 'exclude',
      scheduled: 'include',
      unread: 'exclude',
      idle: 'include',
      statusMode: 'or',
      people: ['@sample:example.org'],
      scope: { include: ['room:!sample:example.org'] },
      tags: new Map([['sample', 'include']]),
      freeText: 'sample',
      unsupportedQuery: 'from:sample',
      forMe: true,
      time: { kind: 'olderThan', days: 7 },
      sortBy: 'lastReply',
      sortDirection: 'asc',
    });
    const migrated = deserializeThreadFilterState({ ...serializeThreadFilterState(state), tab });
    expect(migrated).toEqual({
      ...state,
      resolved,
      snoozed,
      streaming,
      scheduled: 'any',
      unread: 'any',
      idle: 'any',
      statusMode: 'and',
    });
    expect(serializeThreadFilterState(migrated)).not.toHaveProperty('tab');
  }
);

describe('room defaults and time filters', () => {
  it('provides fresh view-specific defaults', () => {
    expect(createDefaultRoomThreadFilterState('compact')).toEqual({
      ...createDefaultThreadFilterState(),
      resolved: 'exclude',
      snoozed: 'exclude',
      sortBy: 'lastReply',
      sortDirection: 'desc',
      forMe: false,
    });
    expect(createDefaultRoomThreadFilterState('threads')).toEqual({
      ...createDefaultThreadFilterState(),
      sortBy: 'natural',
      sortDirection: 'desc',
    });
    expect(createDefaultRoomThreadFilterState('space')).toEqual(createDefaultThreadFilterState());
    expect(createDefaultRoomThreadFilterState('compact').tags).not.toBe(
      createDefaultRoomThreadFilterState('compact').tags
    );
  });

  it.each([
    { kind: 'within', days: 1 },
    { kind: 'olderThan', days: 3650 },
  ] as const)('round-trips $kind $days', (time) => {
    const state = { ...createDefaultThreadFilterState(), time };
    const serialized = serializeThreadFilterState(state);
    expect(serialized.time).toEqual(time);
    expect(deserializeThreadFilterState(serialized)).toEqual(state);
  });

  it.each([
    null,
    { kind: 'around', days: 1 },
    { kind: 'within', days: '3' },
    { kind: 'within', days: 0 },
    { kind: 'within', days: 3.5 },
    { kind: 'olderThan', days: 3651 },
    { kind: 'olderThan', days: Infinity },
  ])('drops invalid time %j', (time) => {
    expect(deserializeThreadFilterState({ v: 2, time })).not.toHaveProperty('time');
  });

  it('treats time as a chosen filter with its own control and freezes by its exact value', () => {
    const base = createDefaultThreadFilterState();
    const time = { kind: 'within', days: 1 } as const;
    const state = { ...base, time };
    expect(serializeThreadFilterState(base)).not.toHaveProperty('time');
    expect(hasActiveThreadFilters(state)).toBe(true);
    expect(hasChosenThreadFilters(state, base)).toBe(true);
    expect(hasSearchOnlyThreadFilters(state)).toBe(false);
    const signature = createThreadSortControlSignature({ state });
    expect(signature).not.toBe(createThreadSortControlSignature({ state: base }));
    expect(signature).not.toBe(
      createThreadSortControlSignature({ state: { ...base, time: { ...time, days: 2 } } })
    );
    expect(signature).not.toBe(
      createThreadSortControlSignature({ state: { ...base, time: { ...time, kind: 'olderThan' } } })
    );
    for (const agents of [true, false]) {
      expect(projectThreadFilterState(state, agents).time).toEqual(time);
    }
  });
});

describe('multi-room scope persistence and projection', () => {
  it('migrates legacy room IDs on read and saves only canonical scope rules', async () => {
    const { deserializeThreadFilterState, serializeThreadFilterState } =
      await import('./roomThreadOverviewModel');
    const migrated = deserializeThreadFilterState({
      v: 2,
      snoozed: 'any',
      rooms: ['!b:example.org', '!a:example.org', 42, '', '!b:example.org'],
    });
    const scope = { include: ['room:!a:example.org', 'room:!b:example.org'] };
    expect(migrated.scope).toEqual(scope);
    const saved = serializeThreadFilterState(migrated);
    expect(saved).not.toHaveProperty('rooms');
    expect(saved.scope).toEqual(scope);
    expect(deserializeThreadFilterState(saved)).toEqual(migrated);
  });

  it('keeps scope active in every projection and in the sort signature until Reset', async () => {
    const {
      createThreadSortControlSignature,
      deserializeThreadFilterState,
      hasActiveThreadFilters,
      hasSearchOnlyThreadFilters,
      projectThreadFilterState,
      showsFilteredEmptyState,
    } = await import('./roomThreadOverviewModel');
    const scope = { include: ['group:dm'], exclude: ['space:!b:example.org', 'group:agent'] };
    const state = deserializeThreadFilterState({
      v: 2,
      snoozed: 'any',
      scope: {
        include: ['group:dm', 'group:agent', 'bogus'],
        exclude: [...scope.exclude, 'group:agent'],
      },
    });
    expect(state.scope).toEqual({ ...scope, exclude: [...scope.exclude].sort() });
    for (const agents of [true, false]) {
      expect(projectThreadFilterState(state, agents).scope).toEqual(state.scope);
    }
    expect(hasActiveThreadFilters(state)).toBe(true);
    expect(hasSearchOnlyThreadFilters(state)).toBe(false);
    expect(showsFilteredEmptyState(0, 0, state)).toBe(true);
    const signature = createThreadSortControlSignature({ state });
    expect(
      createThreadSortControlSignature({
        state: {
          ...state,
          scope: { ...state.scope, exclude: ['space:!b:example.org', 'group:agent'] },
        },
      })
    ).toBe(signature);
    const reset = createDefaultThreadFilterState();
    expect(createThreadSortControlSignature({ state: reset })).not.toBe(signature);
    expect(hasActiveThreadFilters(reset)).toBe(false);
  });
});

it.each([
  ['today', 1],
  ['7d', 7],
  ['30d', 30],
] as const)('migrates legacy recency %s to Time', (recency, days) => {
  const state = deserializeThreadFilterState({
    ...serializeThreadFilterState(createDefaultThreadFilterState()),
    recency,
  });
  expect(state.time).toEqual({ kind: 'within', days });
  expect(serializeThreadFilterState(state)).not.toHaveProperty('recency');
});

it('prefers a valid Time filter over legacy recency', () => {
  const time = { kind: 'olderThan', days: 7 };
  expect(deserializeThreadFilterState({ v: 2, time, recency: 'today' }).time).toEqual(time);
  expect(
    deserializeThreadFilterState({ v: 2, time: { kind: 'within', days: 0 }, recency: 'today' }).time
  ).toEqual({ kind: 'within', days: 1 });
});
