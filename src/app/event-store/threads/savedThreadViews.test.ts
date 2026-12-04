import { createStore } from 'jotai';
import { expect, it } from 'vitest';
import {
  createDefaultRoomThreadFilterState,
  createDefaultThreadFilterState,
  serializeThreadFilterState,
  type ThreadFilterState,
} from './roomThreadOverviewModel';
import {
  MAX_SAVED_THREAD_VIEWS,
  canonicalFilterMatchKey,
  deleteSavedThreadView,
  effectiveSavedThreadViewsAtom,
  findMatchingSavedView,
  isCrossRoomOnlySavedView,
  mergeSavedThreadViews,
  pendingSavedThreadViewsAtom,
  readSavedThreadViews,
  renameSavedThreadView,
  saveSavedThreadView,
  savedThreadViewsAccountAtom,
  stripCrossRoomFilters,
} from './savedThreadViews';

const defaults = createDefaultThreadFilterState();
const row = {
  name: 'Garden Club',
  state: serializeThreadFilterState(defaults),
  created_at: 1,
  updated_at: 2,
};
const contents = (views: Record<string, unknown>) => ({ version: 1, views });

it('validates each entry and canonicalizes the serialized state', () => {
  expect(readSavedThreadViews(undefined)).toEqual({});
  expect(readSavedThreadViews({ version: 2, views: { one: row } })).toEqual({});
  expect(
    readSavedThreadViews(
      contents({
        valid: {
          ...row,
          name: ' Garden Club ',
          state: { v: 1, forMe: false, people: ['@garden:example.org', '@garden:example.org'] },
        },
        '': row,
        blank: { ...row, name: '   ' },
        long: { ...row, name: 'x'.repeat(81) },
        invalidState: { ...row, state: { v: 3 } },
        nonFinite: { ...row, updated_at: Infinity },
        zero: { ...row, created_at: 0 },
        deleted: null,
      })
    )
  ).toEqual({
    valid: { ...row, state: { ...row.state, snoozed: 'exclude', people: ['@garden:example.org'] } },
  });
});

it('caps by updated time, created time, then ID, after applying edits', () => {
  const incoming = Object.fromEntries(
    Array.from({ length: MAX_SAVED_THREAD_VIEWS + 2 }, (_, index) => [
      `view-${String(index).padStart(2, '0')}`,
      row,
    ])
  );
  const content = contents(incoming);
  expect(Object.keys(readSavedThreadViews(content))).toEqual(Object.keys(incoming).slice(0, 30));
  const merged = mergeSavedThreadViews(content, {
    'view-00': null,
    'view-30': { ...row, created_at: 2 },
    'view-31': { ...row, updated_at: 3 },
  });
  expect(Object.keys(merged?.views ?? {})).toEqual([
    'view-31',
    'view-30',
    ...Object.keys(incoming).slice(1, 29),
  ]);
  expect(mergeSavedThreadViews({ ...content, version: 2 }, { 'view-00': null })).toBeUndefined();
});

it('validates names and limits, snapshots draft filters, and edits immutably within one account', () => {
  const store = createStore();
  const userId = '@gardener:example.org';
  const tags = new Map<string, 'include'>([['Design System', 'include']]);
  const time = { kind: 'within' as const, days: 7 };
  const draft = { ...defaults, tags, time, freeText: 'Weekly Triage' };
  const save = (name: string) => saveSavedThreadView(store, name, draft);
  expect(save('Garden Club')).toEqual({ ok: false, reason: 'unavailable' });
  expect(deleteSavedThreadView(store, 'garden')).toEqual({ ok: false, reason: 'unavailable' });
  store.set(savedThreadViewsAccountAtom, { userId, views: {}, legacyViews: {} });
  store.set(pendingSavedThreadViewsAtom, { userId, deviceId: 'garden', edits: {} });
  expect(save(' ')).toEqual({ ok: false, reason: 'empty' });
  expect(save('x'.repeat(81))).toEqual({ ok: false, reason: 'tooLong' });
  const saved = save(' Garden Club ');
  if (!saved.ok) throw new Error(saved.reason);
  const { id, createdAt } = saved.view;
  const before = store.get(pendingSavedThreadViewsAtom);
  tags.clear();
  time.days = 30;
  expect(save(' garden club ')).toEqual({ ok: false, reason: 'duplicateName' });
  expect(renameSavedThreadView(store, 'missing', 'Design System')).toEqual({
    ok: false,
    reason: 'notFound',
  });
  const renamed = renameSavedThreadView(store, id, ' Design System ');
  expect(renamed).toMatchObject({
    ok: true,
    view: {
      id,
      name: 'Design System',
      createdAt,
      state: {
        freeText: 'Weekly Triage',
        tags: new Map([['Design System', 'include']]),
        time: { kind: 'within', days: 7 },
      },
    },
  });
  expect(before?.edits[id]?.name).toBe('Garden Club');
  if (!renamed.ok) throw new Error(renamed.reason);
  expect(renamed.view.updatedAt).toBeGreaterThan(saved.view.updatedAt);
  expect(deleteSavedThreadView(store, id)).toEqual({ ok: true });
  expect(store.get(effectiveSavedThreadViewsAtom)).toEqual([]);
  const deleted = store.get(pendingSavedThreadViewsAtom);
  expect(deleteSavedThreadView(store, id)).toEqual({ ok: true });
  expect(store.get(pendingSavedThreadViewsAtom)).toBe(deleted);
  for (let i = 0; i < MAX_SAVED_THREAD_VIEWS; i++) expect(save(`Weekly Triage ${i}`).ok).toBe(true);
  expect(save('Garden Club')).toEqual({ ok: false, reason: 'limit' });
  store.set(savedThreadViewsAccountAtom, {
    userId: '@other:example.org',
    views: {},
    legacyViews: {},
  });
  expect(store.get(effectiveSavedThreadViewsAtom)).toEqual([]);
});

it('matches projected filters in stable order without treating sorting or defaults as a filter', () => {
  const room = createDefaultRoomThreadFilterState('compact');
  const context = { grouped: true, hasMindroomAgents: false };
  const selected: ThreadFilterState = {
    ...room,
    unread: 'include',
    streaming: 'include',
    ignored: 'exclude',
    people: ['@garden:example.org', '@design:example.org'],
    inTerms: [
      { value: 'Garden Club', state: 'include' },
      { value: 'Design System', state: 'exclude' },
    ],
  };
  const current: ThreadFilterState = {
    ...selected,
    resolved: 'any',
    snoozed: 'any',
    streaming: 'any',
    sortBy: 'natural',
    forMe: undefined,
    people: [...selected.people!].reverse(),
    inTerms: [...selected.inTerms!].reverse(),
  };
  const view = { id: 'garden', name: 'Garden Club', state: selected, createdAt: 1, updatedAt: 1 };
  expect(canonicalFilterMatchKey(selected, context)).toBe(
    canonicalFilterMatchKey(current, context)
  );
  expect(findMatchingSavedView([view, { ...view, id: 'design' }], current, room, context)).toBe(
    view
  );
  expect(
    findMatchingSavedView([view], { ...current, freeText: 'Weekly Triage' }, room, context)
  ).toBeUndefined();
  expect(
    findMatchingSavedView([{ ...view, state: room }], defaults, room, context)
  ).toBeUndefined();
});

it('prefers the first filter-equivalent view with the current sort, then falls back in order', () => {
  const context = { grouped: false, hasMindroomAgents: true };
  const state = { ...defaults, unread: 'include', sortDirection: 'desc' } as const;
  const newest = { id: 'newest', name: 'Newest unread', state, createdAt: 1, updatedAt: 1 };
  const oldest = {
    ...newest,
    id: 'oldest',
    name: 'Oldest unread',
    state: { ...state, sortDirection: 'asc' },
  } as const;
  expect(canonicalFilterMatchKey(newest.state, context)).toBe(
    canonicalFilterMatchKey(oldest.state, context)
  );
  expect(
    findMatchingSavedView([oldest, newest, { ...newest, id: 'garden' }], state, defaults, context)
  ).toBe(newest);
  expect(findMatchingSavedView([newest, oldest], oldest.state, defaults, context)).toBe(oldest);
  expect(
    findMatchingSavedView([oldest, newest], { ...state, sortBy: 'natural' }, defaults, context)
  ).toBe(oldest);
});

it('recognizes scope-only views from either set of defaults without hiding mixed views', () => {
  const compact = createDefaultRoomThreadFilterState('compact');
  const scope = { include: ['room:!garden:example.org' as const] };
  const view = { id: 'garden', name: 'Garden Club', createdAt: 1, updatedAt: 1 };
  expect(
    isCrossRoomOnlySavedView(
      { ...view, state: { ...defaults, scope, sortDirection: 'asc' } },
      compact,
      true
    )
  ).toBe(true);
  expect(isCrossRoomOnlySavedView({ ...view, state: { ...compact, scope } }, compact, true)).toBe(
    true
  );
  const mixed = { ...defaults, scope, waiting: 'include' as const, freeText: 'Design System' };
  expect(isCrossRoomOnlySavedView({ ...view, state: mixed }, compact, true)).toBe(false);
  expect(stripCrossRoomFilters(mixed, true)).toEqual({ ...defaults, freeText: 'Design System' });
});
