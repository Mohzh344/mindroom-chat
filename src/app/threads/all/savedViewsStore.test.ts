import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  createDefaultThreadFilterState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { savedThreadViewsStorageKey } from '../../preferences/accountStorageKeys';
import {
  deleteSavedThreadView,
  MAX_SAVED_THREAD_VIEWS,
  readSavedThreadViews,
  saveThreadView,
} from './savedViewsStore';

const alice = '@alice:example.org';
const bob = '@bob:example.org';
const accountKey = savedThreadViewsStorageKey(alice);
const storage = new Map<string, string>();

beforeEach(() => {
  storage.clear();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
});
afterEach(() => vi.unstubAllGlobals());

it('persists a canonical snapshot and keeps accounts separate', () => {
  const state: ThreadFilterState = {
    ...createDefaultThreadFilterState(),
    unread: 'include',
    tags: new Map([['review', 'exclude']]),
    freeText: 'release notes',
    unsupportedQuery: 'is:example',
    people: ['@taylor:example.org'],
    scope: { include: ['space:!example:example.org'], exclude: ['group:dm'] },
    time: { kind: 'within', days: 7 },
    waiting: 'exclude',
    dm: 'include',
    agent: 'exclude',
    inTerms: [{ value: 'sample space', state: 'include' }],
    fromTerms: [{ value: 'taylor', state: 'exclude' }],
    forMe: true,
    sortDirection: 'asc',
  };
  const result = saveThreadView(alice, '  Release review  ', state);
  expect(result.status).toBe('ok');
  const saved = readSavedThreadViews(alice);
  expect(saved).toEqual([{ id: expect.any(String), name: 'Release review', state }]);
  expect(readSavedThreadViews(bob)).toEqual([]);
  expect(JSON.parse(storage.get(accountKey) ?? '{}')).toMatchObject({
    v: 1,
    views: [{ name: 'Release review', state: { v: 2, tags: { review: 'exclude' } } }],
  });

  state.tags.clear();
  expect(readSavedThreadViews(alice)[0]?.state.tags).toEqual(new Map([['review', 'exclude']]));
  if (result.status === 'ok') {
    expect(result.views[0]?.state.tags).toEqual(new Map([['review', 'exclude']]));
  }
});

it('loads legacy saved recency filters as Time and writes back only the canonical field', () => {
  storage.set(
    accountKey,
    JSON.stringify({
      v: 1,
      views: [
        {
          id: 'legacy',
          name: 'Recent',
          state: { v: 2, recency: '7d', scope: { include: ['group:dm'] } },
        },
      ],
    })
  );
  expect(readSavedThreadViews(alice)).toMatchObject([
    {
      id: 'legacy',
      state: { time: { kind: 'within', days: 7 }, scope: { include: ['group:dm'] } },
    },
  ]);
  expect(saveThreadView(alice, 'New', createDefaultThreadFilterState()).status).toBe('ok');
  expect(storage.get(accountKey)).not.toContain('recency');
});

it('rejects blank or duplicate names and enforces a 30-view limit per account', () => {
  const state = createDefaultThreadFilterState();
  expect(saveThreadView(alice, '  ', state)).toEqual({ status: 'invalidName' });
  for (let index = 0; index < MAX_SAVED_THREAD_VIEWS; index += 1) {
    expect(saveThreadView(alice, `Example ${index}`, state).status).toBe('ok');
  }
  expect(saveThreadView(alice, ' Example 0 ', state)).toEqual({ status: 'duplicateName' });
  expect(saveThreadView(alice, 'One more', state)).toEqual({ status: 'limit' });
  expect(readSavedThreadViews(alice)).toHaveLength(30);
  expect(saveThreadView(bob, 'One more', state).status).toBe('ok');

  const first = readSavedThreadViews(alice)[0]!;
  expect(deleteSavedThreadView(alice, first.id).status).toBe('ok');
  expect(saveThreadView(alice, first.name, state).status).toBe('ok');
  expect(readSavedThreadViews(alice)[0]?.name).toBe('Example 1');
  expect(readSavedThreadViews(bob).map((view) => view.name)).toEqual(['One more']);
});

it('ignores corrupt payloads, unknown versions, malformed rows and duplicate IDs', () => {
  storage.set(accountKey, 'not json');
  expect(readSavedThreadViews(alice)).toEqual([]);
  storage.set(accountKey, JSON.stringify({ v: 2, views: [] }));
  expect(readSavedThreadViews(alice)).toEqual([]);
  storage.set(
    accountKey,
    JSON.stringify({
      v: 1,
      views: [
        null,
        { id: 'a', name: '', state: { v: 2 } },
        { id: 'a', name: 'Example', state: {} },
        { id: 'a', name: ' Example ', state: { v: 2, unread: 'include' } },
        { id: 'a', name: 'Duplicate', state: { v: 2 } },
      ],
    })
  );
  expect(readSavedThreadViews(alice)).toMatchObject([
    { id: 'a', name: 'Example', state: { unread: 'include' } },
  ]);
});

it('does not report a successful save or delete if storage cannot be written', () => {
  const state = createDefaultThreadFilterState();
  expect(saveThreadView(alice, 'Example', state).status).toBe('ok');
  const first = readSavedThreadViews(alice)[0]!;
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: () => {
      throw new Error('Storage blocked');
    },
  });
  expect(deleteSavedThreadView(alice, first.id)).toEqual({ status: 'storageError' });
  expect(saveThreadView(alice, 'Another example', state)).toEqual({ status: 'storageError' });
  expect(readSavedThreadViews(alice)).toEqual([first]);

  vi.stubGlobal('localStorage', undefined);
  expect(readSavedThreadViews(alice)).toEqual([]);
  expect(saveThreadView(alice, 'Example', state)).toEqual({ status: 'storageError' });
});
