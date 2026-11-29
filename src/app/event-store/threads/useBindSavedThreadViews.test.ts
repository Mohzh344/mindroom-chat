// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { createStore } from 'jotai';
import { ClientEvent, SyncState, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  savedThreadViewsCacheStorageKey,
  savedThreadViewsPendingStorageKey,
  savedThreadViewsStorageKey,
} from '../../preferences/accountStorageKeys';
import {
  createDefaultThreadFilterState,
  serializeThreadFilterState,
} from './roomThreadOverviewModel';
import {
  MAX_SAVED_THREAD_VIEWS,
  SAVED_THREAD_VIEWS_EVENT_TYPE as EVENT,
  deleteSavedThreadView,
  effectiveSavedThreadViewsAtom,
  pendingSavedThreadViewsAtom,
  renameSavedThreadView,
  saveSavedThreadView,
  type SavedThreadViewsMap,
} from './savedThreadViews';
import { bindSavedThreadViews } from './useBindSavedThreadViews';

const userId = '@gardener:example.org';
const legacyKey = savedThreadViewsStorageKey(userId);
const pendingKey = savedThreadViewsPendingStorageKey(userId, 'garden');
const filters = { ...createDefaultThreadFilterState(), freeText: 'Weekly Triage' };
const row = {
  name: 'Garden Club',
  state: serializeThreadFilterState(filters),
  created_at: 100,
  updated_at: 100,
};
const content = (views: SavedThreadViewsMap = {}) => ({ version: 1, views });
type Content = ReturnType<typeof content>;
const legacy = (
  ...views: { id: string; name: string; created_at?: number; state?: typeof row.state }[]
) =>
  localStorage.setItem(
    legacyKey,
    JSON.stringify({ v: 1, views: views.map((view) => ({ state: row.state, ...view })) })
  );
const debounce = () => vi.advanceTimersByTimeAsync(200);
const stops: (() => void)[] = [];

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  stops.splice(0).forEach((stop) => stop());
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
});

const login = (offline = false) => {
  const emitter = new EventEmitter();
  let server: Content | undefined;
  let held: Content | undefined;
  const commit = (next: Content) => {
    server = next;
  };
  const echo = (next: Content) => {
    held = next;
    emitter.emit(ClientEvent.AccountData, { getType: () => EVENT, getContent: () => next });
  };
  const write = vi.fn((_type: string, next: Content) => {
    commit(next);
    return Promise.resolve();
  });
  const mx = {
    getUserId: () => userId,
    getDeviceId: () => 'garden',
    getSyncState: () => (offline ? SyncState.Reconnecting : SyncState.Syncing),
    getSyncStateData: () => undefined,
    getAccountData: () => held && { getContent: () => held },
    on: emitter.on.bind(emitter),
    removeListener: emitter.removeListener.bind(emitter),
    http: { authedRequest: () => Promise.resolve(server) },
    setAccountDataRaw: write,
  } as unknown as MatrixClient;
  const store = createStore();
  const views = () => store.get(effectiveSavedThreadViewsAtom);
  return {
    store,
    write,
    commit,
    echo,
    views,
    sync: () => emitter.emit(ClientEvent.Sync, SyncState.Syncing),
    open: () => {
      const stop = bindSavedThreadViews(mx, store);
      stops.push(stop);
      return stop;
    },
  };
};

it('only accepts mutations after binding initialization completes', () => {
  const client = login();
  client.echo(content({ garden: row }));
  const removeDuringStartup = vi.fn(() => deleteSavedThreadView(client.store, 'garden'));
  const unsub = client.store.sub(pendingSavedThreadViewsAtom, removeDuringStartup);
  client.open();
  unsub();
  expect(removeDuringStartup).toHaveReturnedWith({ ok: false, reason: 'storage' });
  expect(deleteSavedThreadView(client.store, 'garden')).toEqual({ ok: true });
});

it('migrates the legacy order without flicker, preferring synced IDs and equivalent names with the same filters', async () => {
  legacy(
    { id: 'z', name: 'Weekly Triage' },
    { id: 'a', name: 'Design System' },
    { id: 'garden', name: 'Garden Club' }
  );
  const client = login();
  const server = content({ synced: row });
  client.commit(server);
  client.open();
  expect(client.views().map(({ id, createdAt }) => [id, createdAt])).toEqual([
    ['z', 1],
    ['a', 2],
    ['garden', 3],
  ]);
  await debounce();
  const next = content({
    ...server.views,
    z: { ...row, name: 'Weekly Triage', created_at: 1, updated_at: 1 },
    a: { ...row, name: 'Design System', created_at: 2, updated_at: 2 },
  });
  expect(client.write).toHaveBeenCalledExactlyOnceWith(EVENT, next);
  expect(client.views().map(({ id }) => id)).toEqual(['z', 'a', 'garden']);
  expect(localStorage.getItem(legacyKey)).not.toBeNull();
  client.echo(next);
  expect(client.views().map(({ id }) => id)).toEqual(['z', 'a', 'synced']);
  expect(localStorage.getItem(legacyKey)).toBeNull();
});

it('migrates same-name views that differ only in sort field or direction', async () => {
  const byStart = { ...row.state, sortBy: 'natural' as const };
  const ascending = { ...row.state, sortDirection: 'asc' as const };
  legacy(
    { id: 'natural', name: row.name, state: byStart },
    { id: 'ascending', name: row.name, state: ascending }
  );
  const client = login();
  client.commit(content({ garden: row }));
  client.open();
  await debounce();
  expect(client.write).toHaveBeenCalledExactlyOnceWith(
    EVENT,
    content({
      garden: row,
      natural: { ...row, state: byStart, created_at: 1, updated_at: 1 },
      ascending: { ...row, state: ascending, created_at: 2, updated_at: 2 },
    })
  );
});

it('migrates long names without splitting emoji or colliding with an existing short name', async () => {
  const shortName = 'Garden Club'.padEnd(79, 'x');
  const shortened = `${shortName.slice(0, 76)} (2)`;
  legacy({ id: 'garden', name: `${shortName}🌱 Weekly Triage` }, { id: 'design', name: shortName });
  const client = login();
  client.open();
  expect(client.views().map(({ name }) => name)).toEqual([shortened, shortName]);
  await debounce();
  const next = client.write.mock.calls[0]?.[1];
  if (!next) throw new Error('Expected a migration');
  expect(localStorage.getItem(legacyKey)).not.toBeNull();
  client.echo(next);
  expect(client.views().map(({ name }) => name)).toEqual([shortened, shortName]);
  expect(localStorage.getItem(legacyKey)).toBeNull();
});

it('does not evict synced views for newer legacy overflow, and migrates as capacity frees up', async () => {
  legacy(
    { id: 'design', name: 'Design System', created_at: 200 },
    { id: 'triage', name: 'Weekly Triage', created_at: 150 },
    { id: 'garden-0', name: 'Garden Club 0', created_at: 300 }
  );
  const client = login();
  const current = content(
    Object.fromEntries(
      Array.from({ length: MAX_SAVED_THREAD_VIEWS }, (_, index) => [
        `garden-${index}`,
        { ...row, name: `Garden Club ${index}` },
      ])
    )
  );
  client.commit(current);
  client.echo(current);
  const stop = client.open();
  const synced = Object.keys(current.views).sort();
  await debounce();
  expect(client.write).not.toHaveBeenCalled();
  expect(client.views().map(({ id }) => id)).toEqual(synced);
  expect(localStorage.getItem(legacyKey)).toContain('Design System');
  expect(localStorage.getItem(legacyKey)).not.toContain('Garden Club 0');
  expect(deleteSavedThreadView(client.store, 'garden-0')).toEqual({ ok: true });
  await debounce();
  const next = client.write.mock.calls[0]?.[1];
  if (!next) throw new Error('Expected a migration');
  expect(Object.keys(next.views).sort()).toEqual(['design', ...synced.slice(1)]);
  expect(localStorage.getItem(legacyKey)).toContain('Design System');
  client.echo(next);
  expect(localStorage.getItem(legacyKey)).not.toContain('Design System');
  expect(localStorage.getItem(legacyKey)).toContain('Weekly Triage');

  stop();
  client.open();
  expect(deleteSavedThreadView(client.store, 'garden-1')).toEqual({ ok: true });
  await debounce();
  const later = client.write.mock.calls[1]?.[1];
  if (!later) throw new Error('Expected another migration');
  expect(Object.keys(later.views).sort()).toEqual(['design', ...synced.slice(2), 'triage']);
  client.echo(later);
  expect(localStorage.getItem(legacyKey)).toBeNull();
});

it('retires an already represented legacy view without PUT and never re-adds a pending legacy deletion', async () => {
  legacy({ id: 'garden', name: 'Garden Club' }, { id: 'design', name: 'Design System' });
  const client = login();
  const current = content({ garden: { ...row, name: 'Weekly Triage' } });
  client.commit(current);
  client.echo(current);
  client.open();
  deleteSavedThreadView(client.store, 'design');
  const snapshots: string[][] = [];
  const unsub = client.store.sub(effectiveSavedThreadViewsAtom, () =>
    snapshots.push(client.views().map(({ id }) => id))
  );
  await debounce();
  unsub();
  expect(client.write).not.toHaveBeenCalled();
  expect(client.views().map(({ name }) => name)).toEqual(['Weekly Triage']);
  expect(snapshots.flat()).not.toContain('design');
  expect(localStorage.getItem(pendingKey)).toBeNull();
  expect(localStorage.getItem(legacyKey)).toBeNull();
});

it('does not import a legacy duplicate of an explicit pending edit', async () => {
  legacy({ id: 'garden', name: 'Garden Club' });
  localStorage.setItem(pendingKey, JSON.stringify({ design: row }));
  const client = login();
  client.open();
  await debounce();
  const next = content({ design: row });
  expect(client.write).toHaveBeenCalledExactlyOnceWith(EVENT, next);
  expect(localStorage.getItem(legacyKey)).not.toBeNull();
  client.echo(next);
  expect(localStorage.getItem(legacyKey)).toBeNull();
});

it('uses the cache offline, restores pending edits on rebind and retries failures at live sync', async () => {
  const cached = content({ garden: row });
  localStorage.setItem(savedThreadViewsCacheStorageKey(userId), JSON.stringify(cached));
  const first = login(true);
  const stop = first.open();
  expect(first.views().map(({ name }) => name)).toEqual(['Garden Club']);
  const saved = saveSavedThreadView(first.store, 'Design System', filters);
  if (!saved.ok) throw new Error(saved.reason);
  stop();
  expect(first.views()).toEqual([]);
  const second = login();
  second.commit(cached);
  second.echo(cached);
  second.open();
  expect(second.views().map(({ name }) => name)).toEqual(['Garden Club', 'Design System']);
  second.write.mockRejectedValueOnce(new Error('Try again'));
  await debounce();
  expect(localStorage.getItem(pendingKey)).not.toBeNull();
  second.sync();
  await debounce();
  const next = second.write.mock.calls[1]?.[1];
  expect(Object.keys(next?.views ?? {})).toContain(saved.view.id);
  if (!next) throw new Error('Expected a retry');
  second.echo(next);
  expect(localStorage.getItem(pendingKey)).toBeNull();
});

it('rejects offline mutations when pending storage refuses writes', async () => {
  localStorage.setItem(
    savedThreadViewsCacheStorageKey(userId),
    JSON.stringify(content({ garden: row }))
  );
  const client = login(true);
  client.open();
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('Storage blocked');
  });
  expect(saveSavedThreadView(client.store, 'Design System', filters)).toEqual({
    ok: false,
    reason: 'unavailable',
  });
  expect(renameSavedThreadView(client.store, 'garden', 'Weekly Triage')).toEqual({
    ok: false,
    reason: 'unavailable',
  });
  expect(deleteSavedThreadView(client.store, 'garden')).toEqual({ ok: false, reason: 'storage' });
  expect(client.views().map(({ name }) => name)).toEqual(['Garden Club']);
  expect(localStorage.getItem(pendingKey)).toBeNull();
  await debounce();
  expect(client.write).not.toHaveBeenCalled();
});

it('keeps a deletion made while a save PUT is in flight, even through the stale save echo', async () => {
  const client = login();
  client.open();
  let acknowledge!: () => void;
  client.write.mockImplementationOnce((_type, next) => {
    client.commit(next);
    return new Promise<void>((resolve) => {
      acknowledge = resolve;
    });
  });
  const saved = saveSavedThreadView(client.store, 'Garden Club', filters);
  if (!saved.ok) throw new Error(saved.reason);
  await debounce();
  deleteSavedThreadView(client.store, saved.view.id);
  const first = client.write.mock.calls[0]?.[1];
  if (!first) throw new Error('Expected a save');
  client.echo(first);
  expect(client.views()).toEqual([]);
  acknowledge();
  await debounce();
  expect(client.write).toHaveBeenLastCalledWith(EVENT, content());
  client.echo(content());
  expect(localStorage.getItem(pendingKey)).toBeNull();
});

it('does not PUT over a newer version, even with both legacy and pending edits', async () => {
  legacy({ id: 'garden', name: 'Garden Club' });
  const client = login();
  client.commit({ version: 2, views: {} });
  client.open();
  expect(saveSavedThreadView(client.store, 'Design System', filters).ok).toBe(true);
  await debounce();
  expect(client.write).not.toHaveBeenCalled();
  expect(localStorage.getItem(legacyKey)).not.toBeNull();
  expect(localStorage.getItem(pendingKey)).not.toBeNull();
});
