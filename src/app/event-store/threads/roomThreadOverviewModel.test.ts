import { describe, expect, it } from 'vitest';
import type { ThreadFilterState } from './roomThreadOverviewModel';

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
    it('does not count the default snoozed exclusion of an old stored state as a filter', async () => {
      const {
        deserializeThreadFilterState,
        hasActiveThreadFilters,
        hasChosenThreadFilters,
        isRoomThreadOverviewActive,
      } = await import('./roomThreadOverviewModel');
      // Stored before snoozing existed: every status any, natural sort, no snoozed key.
      const stored = deserializeThreadFilterState({
        v: 2,
        resolved: 'any',
        streaming: 'any',
        scheduled: 'any',
        unread: 'any',
        idle: 'any',
        sortBy: 'natural',
        sortDirection: 'desc',
        tags: {},
      });

      expect(stored.snoozed).toBe('exclude');
      expect(hasActiveThreadFilters(stored)).toBe(true);
      expect(hasChosenThreadFilters(stored)).toBe(false);
      expect(isRoomThreadOverviewActive(undefined, stored)).toBe(false);
      expect(isRoomThreadOverviewActive(undefined, { ...stored, snoozed: 'include' })).toBe(true);
      expect(isRoomThreadOverviewActive(undefined, { ...stored, resolved: 'exclude' })).toBe(true);
    });

    it('counts For me as an active choice only when enabled', async () => {
      const {
        createDefaultThreadFilterState,
        hasActiveThreadFilters,
        hasChosenThreadFilters,
        resetThreadFilterState,
      } = await import('./roomThreadOverviewModel');
      const defaults = createDefaultThreadFilterState();
      const active = { ...defaults, forMe: true };
      expect(hasActiveThreadFilters(active)).toBe(true);
      expect(hasChosenThreadFilters(active)).toBe(true);
      expect(defaults.forMe).toBe(false);
      expect(resetThreadFilterState().forMe).toBe(false);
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
      const {
        createDefaultThreadFilterState,
        hasActiveThreadFilters,
        isOrModeStatusChip,
        isRoomThreadOverviewActive,
        resetThreadFilterState,
      } = await import('./roomThreadOverviewModel');

      const defaultState = createDefaultThreadFilterState();
      expect(hasActiveThreadFilters(defaultState)).toBe(false);
      expect(isRoomThreadOverviewActive(undefined, defaultState)).toBe(true);
      expect(isRoomThreadOverviewActive('$thread', defaultState)).toBe(false);
      expect(resetThreadFilterState()).toEqual(defaultState);

      const workingState = makeDefaultState({
        streaming: 'include',
        scheduled: 'include',
        statusMode: 'or',
      });
      expect(hasActiveThreadFilters(workingState)).toBe(true);
      expect(isOrModeStatusChip(workingState, 'streaming')).toBe(true);
      expect(isOrModeStatusChip(workingState, 'resolved')).toBe(false);
    });

    it('counts only the filters that just the search query shows', async () => {
      const { hasSearchOnlyThreadFilters } = await import('./roomThreadOverviewModel');

      expect(hasSearchOnlyThreadFilters(makeDefaultState({ snoozed: 'exclude' }))).toBe(false);
      expect(hasSearchOnlyThreadFilters(makeDefaultState({ tab: 'needsYou' }))).toBe(false);
      expect(
        hasSearchOnlyThreadFilters(makeDefaultState({ tags: new Map([['review', 'include']]) }))
      ).toBe(false);
      expect(hasSearchOnlyThreadFilters(makeDefaultState({ people: ['@a:x'] }))).toBe(false);
      expect(hasSearchOnlyThreadFilters(makeDefaultState({ freeText: 'deploy' }))).toBe(true);
      expect(hasSearchOnlyThreadFilters(makeDefaultState({ unsupportedQuery: 'foo:bar' }))).toBe(
        true
      );
      expect(hasSearchOnlyThreadFilters(makeDefaultState({ unread: 'include' }))).toBe(true);
      expect(hasSearchOnlyThreadFilters(makeDefaultState({ snoozed: 'include' }))).toBe(true);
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

  describe('retained filter controls', () => {
    it('keeps only an excluding snoozed filter in Simple mode', async () => {
      const { simplifyThreadFilterState } = await import('./roomThreadOverviewModel');

      expect(simplifyThreadFilterState(makeDefaultState({ snoozed: 'exclude' })).snoozed).toBe(
        'exclude'
      );
      expect(simplifyThreadFilterState(makeDefaultState({ snoozed: 'include' })).snoozed).toBe(
        'any'
      );
    });

    it('resets legacy status, tags and query restrictions', async () => {
      const { resetThreadFilterState } = await import('./roomThreadOverviewModel');
      const state = resetThreadFilterState();
      expect(state.tags.size).toBe(0);
      expect(state.freeText).toBe('');
      expect(state.unsupportedQuery).toBe('');
      expect(state.resolved).toBe('any');
    });
  });

  describe('simplifyAgentlessSimpleThreadFilterState', () => {
    it('keeps only the sort, leaving the resolved and snoozed filters inactive', async () => {
      const { simplifyAgentlessSimpleThreadFilterState } =
        await import('./roomThreadOverviewModel');

      expect(
        simplifyAgentlessSimpleThreadFilterState(
          makeDefaultState({
            resolved: 'exclude',
            snoozed: 'exclude',
            sortBy: 'lastReply',
            sortDirection: 'asc',
          })
        )
      ).toEqual({
        ...makeDefaultState(),
        sortBy: 'lastReply',
        sortDirection: 'asc',
      });
    });
  });

  describe('simplifyAgentlessThreadFilterState', () => {
    it('keeps only text search and sorting from the full toolbar state', async () => {
      const { simplifyAgentlessThreadFilterState } = await import('./roomThreadOverviewModel');

      const projected = simplifyAgentlessThreadFilterState(
        makeDefaultState({
          resolved: 'include',
          snoozed: 'exclude',
          streaming: 'exclude',
          scheduled: 'include',
          unread: 'exclude',
          idle: 'include',
          sortBy: 'lastReply',
          sortDirection: 'asc',
          statusMode: 'or',
          tags: new Map([['priority', 'include']]),
          freeText: 'needle',
          unsupportedQuery: 'from:alice',
        })
      );

      expect(projected).toEqual({
        ...makeDefaultState(),
        sortBy: 'lastReply',
        sortDirection: 'asc',
        freeText: 'needle',
        unsupportedQuery: 'from:alice',
      });
    });
  });
});

describe('workflow tab persistence', () => {
  it('round trips the selected tab without changing the storage version', async () => {
    const {
      createDefaultThreadFilterState,
      serializeThreadFilterState,
      deserializeThreadFilterState,
    } = await import('./roomThreadOverviewModel');
    const state = { ...createDefaultThreadFilterState(), tab: 'working' as const };
    const stored = serializeThreadFilterState(state);
    expect(stored.v).toBe(2);
    expect(deserializeThreadFilterState(stored).tab).toBe('working');
  });
});

it('changes the frozen-order signature when the tab changes', async () => {
  const { createDefaultThreadFilterState, createThreadSortControlSignature } =
    await import('./roomThreadOverviewModel');
  const state = createDefaultThreadFilterState();
  expect(createThreadSortControlSignature({ state: { ...state, tab: 'working' } })).not.toBe(
    createThreadSortControlSignature({ state: { ...state, tab: 'needsYou' } })
  );
});

it('selecting a tab replaces legacy statuses but preserves people, tags, search and sort', async () => {
  const {
    createDefaultThreadFilterState,
    selectThreadWorkflowTab,
    serializeThreadFilterState,
    deserializeThreadFilterState,
    simplifyThreadFilterState,
  } = await import('./roomThreadOverviewModel');
  const state = {
    ...createDefaultThreadFilterState(),
    resolved: 'include' as const,
    unread: 'exclude' as const,
    snoozed: 'exclude' as const,
    statusMode: 'or' as const,
    people: ['@alice:example.org'],
    tags: new Map([['review', 'include' as const]]),
    freeText: 'release',
    sortDirection: 'asc' as const,
  };
  const selected = selectThreadWorkflowTab(state, 'working');
  expect(selected).toEqual({
    ...state,
    tab: 'working',
    resolved: 'any',
    unread: 'any',
    snoozed: 'any',
    statusMode: 'and',
  });
  expect(deserializeThreadFilterState(serializeThreadFilterState(state))).toEqual(state);
  expect(
    deserializeThreadFilterState({ ...serializeThreadFilterState(state), tab: 'bogus' }).tab
  ).toBeUndefined();
  expect(simplifyThreadFilterState(selected).tab).toBeUndefined();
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
      resetThreadFilterState,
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
    for (const simple of [true, false]) {
      for (const agents of [true, false]) {
        expect(projectThreadFilterState(state, simple, agents).scope).toEqual(state.scope);
      }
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
    const reset = resetThreadFilterState();
    expect(createThreadSortControlSignature({ state: reset })).not.toBe(signature);
    expect(hasActiveThreadFilters(reset)).toBe(false);
  });
});
