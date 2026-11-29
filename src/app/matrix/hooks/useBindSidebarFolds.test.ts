// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { createStore } from 'jotai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClientEvent, MatrixError, SyncState, type MatrixClient } from 'matrix-js-sdk';
import {
  legacyClosedNavCategoriesStorageKey,
  legacyInitializedNavCategoriesStorageKey,
  sidebarFoldsCacheStorageKey,
  sidebarFoldsPendingStorageKey,
} from '../../preferences/accountStorageKeys';
import {
  SIDEBAR_FOLDS_EVENT_TYPE as EVENT,
  loadPendingSidebarFolds,
  savePendingSidebarFolds,
  saveSidebarFoldsCache,
  sidebarFoldsAccountAtom,
} from '../../preferences/roamingSidebarFolds';
import {
  clearClosedNavCategoriesStore,
  makeClosedNavCategoriesAtom,
} from '../../ui/nav/closedNavCategories';
import { putSession, removeSession } from '../session/sessions';
import { bindSidebarFolds } from './useBindSidebarFolds';

const ALICE = '@alice:example.org';
const BOB = '@bob:example.org';
const WORK = 'home|space|!work';
const ROOMS = 'home|room';
const THREADS = 'mindroom|threads';
const DEFAULTS = [THREADS];
const CLOSED_KEY = legacyClosedNavCategoriesStorageKey(ALICE);
const INIT_KEY = legacyInitializedNavCategoriesStorageKey(ALICE);
const content = (folds: Record<string, boolean>) => ({ version: 1, folds });
const debounce = (ms = 200) => vi.advanceTimersByTimeAsync(ms);
const stops: (() => void)[] = [];
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  stops.splice(0).forEach((stop) => stop());
  vi.useRealTimers();
  localStorage.clear();
});

const login = (userId = ALICE, deviceId = 'A', cached = false) => {
  const emitter = new EventEmitter();
  let state: SyncState = SyncState.Prepared;
  let data = { fromCache: cached };
  let server: Record<string, unknown> | undefined;
  let held: Record<string, unknown> | undefined;
  const commit = (next: Record<string, unknown>) => {
    server = next;
  };
  const echo = (next: Record<string, unknown>) => {
    held = next;
    emitter.emit(ClientEvent.AccountData, { getType: () => EVENT, getContent: () => next });
  };
  const receive = (next: Record<string, unknown>) => {
    commit(next);
    echo(next);
  };
  const read = vi.fn(() =>
    server ? Promise.resolve(server) : Promise.reject(new MatrixError({ errcode: 'M_NOT_FOUND' }, 404))
  );
  const write = vi.fn((_type: string, next: Record<string, unknown>) => {
    receive(next);
    return Promise.resolve();
  });
  const mx = {
    getUserId: () => userId,
    getDeviceId: () => deviceId,
    getAccountData: () => (held ? { getContent: () => held } : undefined),
    getSyncState: () => state,
    getSyncStateData: () => data,
    on: emitter.on.bind(emitter),
    removeListener: emitter.removeListener.bind(emitter),
    http: { authedRequest: read },
    setAccountDataRaw: write,
  } as unknown as MatrixClient;
  return {
    commit,
    echo,
    receive,
    read,
    write,
    sync(next: SyncState = SyncState.Syncing) {
      const previous = state;
      state = next;
      data = { fromCache: false };
      emitter.emit(ClientEvent.Sync, next, previous, data);
    },
    open(store = createStore()) {
      const stop = bindSidebarFolds(mx, store, DEFAULTS);
      stops.push(stop);
      const categories = makeClosedNavCategoriesAtom(userId, DEFAULTS);
      return {
        store,
        stop,
        closed: (id: string) => store.get(categories).has(id),
        toggle: (id: string, closed: boolean) =>
          store.set(categories, { type: closed ? 'PUT' : 'DELETE', categoryId: id }),
        defaults: (...ids: string[]) =>
          store.set(categories, { type: 'INIT_CLOSED', categoryIds: ids }),
      };
    },
  };
};

it.each(['before', 'after'])(
  'honors an expanded fold from another device %s Home defaults register',
  async (order) => {
    const a = login();
    const first = a.open();
    const b = login(ALICE, 'B', true);
    const second = b.open(); // Both devices start before the shared test storage receives A's cache.
    first.defaults(WORK);
    first.toggle(WORK, false);
    await debounce();
    expect(a.write).toHaveBeenCalledExactlyOnceWith(EVENT, content({ [WORK]: false }));

    const sent = a.write.mock.calls[0]?.[1];
    if (!sent) throw new Error('No account data to deliver to the second device');
    if (order === 'before') b.receive(sent);
    second.defaults(WORK);
    expect(second.closed(WORK)).toBe(order === 'after');
    if (order === 'after') b.receive(sent);
    b.sync();
    await debounce();
    expect(second.closed(WORK)).toBe(false);
    expect(b.write).not.toHaveBeenCalled();
    expect(loadPendingSidebarFolds(ALICE, 'B')).toEqual({});
  }
);

it('debounces and serializes a reversal despite stale sync echoes', async () => {
  const client = login();
  const first = deferred();
  client.receive({ ...content({ [WORK]: false }), extension: 'kept' });
  client.write.mockImplementationOnce((_type, next) => {
    client.commit(next);
    return first.promise;
  });
  const sidebar = client.open();
  sidebar.toggle(WORK, true);
  await debounce(150);
  sidebar.toggle(ROOMS, true);
  await debounce(199);
  expect(client.write).not.toHaveBeenCalled();
  await debounce(1);
  expect(client.write).toHaveBeenCalledExactlyOnceWith(EVENT, {
    ...content({ [WORK]: true, [ROOMS]: true }),
    extension: 'kept',
  });

  sidebar.toggle(WORK, false);
  await debounce();
  expect(client.write).toHaveBeenCalledTimes(1);
  // The server already holds A's first edit, plus a remote change sync has not seen.
  const older = { ...content({ [WORK]: true, [ROOMS]: true, other: true }), extension: 'kept' };
  client.commit(older);
  client.echo(content({ [WORK]: false, [ROOMS]: true }));
  client.write.mockImplementationOnce((_type, next) => {
    client.commit(next);
    return Promise.resolve(); // the PUT is acknowledged before sync catches up
  });
  first.resolve();
  await debounce(0);
  const newest = { ...older, folds: { ...older.folds, [WORK]: false } };
  expect(client.write).toHaveBeenNthCalledWith(2, EVENT, newest);
  expect(loadPendingSidebarFolds(ALICE, 'A')).toEqual({ [WORK]: false });
  client.echo(older);
  expect(sidebar.closed(WORK)).toBe(false);
  client.echo(newest);
  expect(loadPendingSidebarFolds(ALICE, 'A')).toEqual({});
});

it('restores offline edits on reload and retries on reconnect', async () => {
  saveSidebarFoldsCache(ALICE, { [ROOMS]: true });
  savePendingSidebarFolds(BOB, 'B', { [WORK]: true });
  putSession({ baseUrl: 'https://example.org', userId: BOB, deviceId: 'B', accessToken: 't' });
  savePendingSidebarFolds(ALICE, 'old', { [WORK]: true });
  const offline = login(ALICE, 'A', true);
  const first = offline.open();
  expect(first.closed(ROOMS)).toBe(true);
  first.toggle(ROOMS, false);
  first.stop();
  expect(loadPendingSidebarFolds(ALICE, 'old')).toEqual({});
  expect(loadPendingSidebarFolds(BOB, 'B')).toEqual({ [WORK]: true });

  const client = login(ALICE, 'A', true);
  const reloaded = client.open();
  expect(reloaded.closed(ROOMS)).toBe(false);
  expect(loadPendingSidebarFolds(ALICE, 'A')).toEqual({ [ROOMS]: false });
  await debounce();
  expect(client.write).not.toHaveBeenCalled();
  client.write.mockRejectedValueOnce(new Error('connection lost'));
  client.receive(content({ [ROOMS]: true }));
  client.sync();
  await debounce(1000);
  expect(client.write).toHaveBeenCalledTimes(1);
  expect(loadPendingSidebarFolds(ALICE, 'A')).toEqual({ [ROOMS]: false });
  client.sync(SyncState.Reconnecting);
  client.sync();
  await debounce();
  expect(client.write).toHaveBeenNthCalledWith(2, EVENT, content({ [ROOMS]: false }));
  expect(loadPendingSidebarFolds(ALICE, 'A')).toEqual({});
});

it.each(['GET', 'PUT'] as const)(
  'retries a failed account-data %s on the next live sync',
  async (method) => {
    const client = login();
    client.sync(); // Already Syncing before the failed request.
    const sidebar = client.open();
    if (method === 'GET') {
      client.read.mockRejectedValueOnce(new MatrixError({ errcode: 'M_UNKNOWN' }, 500));
    } else {
      client.write.mockRejectedValueOnce(new MatrixError({ errcode: 'M_LIMIT_EXCEEDED' }, 429));
    }
    sidebar.toggle(WORK, true);
    await debounce(1000);
    expect(client.read).toHaveBeenCalledTimes(1);
    expect(client.write).toHaveBeenCalledTimes(method === 'GET' ? 0 : 1);
    expect(loadPendingSidebarFolds(ALICE, 'A')).toEqual({ [WORK]: true });

    client.sync();
    await debounce(150);
    client.sync(); // Additional live batches must not keep pushing the retry back.
    await debounce(50);
    expect(client.write).toHaveBeenCalledTimes(method === 'GET' ? 1 : 2);
    expect(client.write).toHaveBeenLastCalledWith(EVENT, content({ [WORK]: true }));
    expect(loadPendingSidebarFolds(ALICE, 'A')).toEqual({});
    client.sync();
    await debounce();
    expect(client.read).toHaveBeenCalledTimes(2);
  }
);

it('keeps edits from two offline tabs after closing both and reloading', async () => {
  const a = login(ALICE, 'A', true).open();
  const b = login(ALICE, 'A', true).open();
  a.toggle(WORK, true);
  b.toggle(ROOMS, true);
  a.stop();
  b.stop();

  const client = login(ALICE, 'A', true);
  const reloaded = client.open();
  expect(reloaded.closed(WORK)).toBe(true);
  expect(reloaded.closed(ROOMS)).toBe(true);
  client.sync();
  await debounce();
  expect(client.write).toHaveBeenCalledExactlyOnceWith(
    EVENT,
    content({ [WORK]: true, [ROOMS]: true })
  );
  expect(loadPendingSidebarFolds(ALICE, 'A')).toEqual({});
});

it('flushes an offline edit from a closed tab when the other tab reconnects', async () => {
  const first = login(ALICE, 'A', true).open();
  const client = login(ALICE, 'A', true);
  const surviving = client.open();
  first.toggle(WORK, true);
  first.stop();

  const key = sidebarFoldsPendingStorageKey(ALICE, 'A');
  const newValue = localStorage.getItem(key);
  const setItem = vi.spyOn(Storage.prototype, 'setItem');
  window.dispatchEvent(new StorageEvent('storage', { key, storageArea: localStorage, newValue }));
  const echoedWrites = setItem.mock.calls.length;
  setItem.mockRestore();
  expect(echoedWrites).toBe(0);
  expect(surviving.closed(WORK)).toBe(true);
  client.sync();
  await debounce();
  expect(client.write).toHaveBeenCalledExactlyOnceWith(EVENT, content({ [WORK]: true }));
});

it('does not delete newer or unrelated persisted edits when a tab confirms its own', async () => {
  const client = login();
  const a = client.open();
  const b = login(ALICE, 'A', true).open();
  a.toggle(WORK, true);
  a.toggle(THREADS, false);
  b.toggle(WORK, false);
  b.toggle(ROOMS, true);
  await debounce();
  expect(client.write).toHaveBeenCalledExactlyOnceWith(
    EVENT,
    content({ [WORK]: true, [THREADS]: false })
  );
  expect(loadPendingSidebarFolds(ALICE, 'A')).toEqual({ [WORK]: false, [ROOMS]: true });
});

it.each([true, false])('discards absent server folds when live (cached start: %s)', (cached) => {
  saveSidebarFoldsCache(ALICE, { [ROOMS]: true });
  const client = login(ALICE, 'A', cached);
  const sidebar = client.open();
  expect(sidebar.closed(ROOMS)).toBe(cached);
  client.sync();
  expect(sidebar.closed(ROOMS)).toBe(false);
});

it('keeps legacy folds visible on an offline upgrade until the migration echo', async () => {
  localStorage.setItem(CLOSED_KEY, JSON.stringify([ROOMS, 'mindroom|threads|snoozed']));
  localStorage.setItem(INIT_KEY, JSON.stringify([THREADS]));
  const client = login(ALICE, 'A', true);
  const sidebar = client.open();
  const later = 'mindroom|threads|later';
  const visible = () => [ROOMS, THREADS, later].map(sidebar.closed);
  expect(visible()).toEqual([true, false, true]);
  await debounce();
  expect(client.write).not.toHaveBeenCalled();

  client.write.mockImplementationOnce((_type, next) => {
    client.commit(next);
    return Promise.resolve();
  });
  client.sync();
  await debounce();
  const migrated = content({ [ROOMS]: true, [THREADS]: false, [later]: true });
  expect(client.write).toHaveBeenCalledExactlyOnceWith(EVENT, migrated);
  expect(visible()).toEqual([true, false, true]);
  expect(localStorage.getItem(CLOSED_KEY)).not.toBeNull();

  client.echo(migrated);
  expect(visible()).toEqual([true, false, true]);
  expect(localStorage.getItem(CLOSED_KEY)).toBeNull();
  expect(sidebar.store.get(sidebarFoldsAccountAtom)?.legacyFolds).toBeUndefined();
});

it('keeps an explicitly expanded Home space open when its default changes after migration', async () => {
  const first = 'home|space|!s1';
  const second = 'home|space|!s2';
  localStorage.setItem(CLOSED_KEY, '[]');
  localStorage.setItem(INIT_KEY, JSON.stringify([first]));
  const client = login();
  const sidebar = client.open();
  sidebar.defaults(); // With only one space, Home has no collapsed defaults.
  expect(sidebar.closed(first)).toBe(false);
  await debounce();
  expect(client.write).toHaveBeenCalledExactlyOnceWith(EVENT, content({ [first]: false }));
  expect(localStorage.getItem(INIT_KEY)).toBeNull();

  sidebar.defaults(first, second);
  expect(sidebar.closed(first)).toBe(false);
  expect(sidebar.closed(second)).toBe(true);
});

it('migrates static choices and explicit opens before Home registers its defaults', async () => {
  const garden = 'home|space|!garden';
  localStorage.setItem(CLOSED_KEY, JSON.stringify([WORK, ROOMS]));
  localStorage.setItem(INIT_KEY, JSON.stringify([WORK, garden, THREADS, ROOMS]));
  const client = login(ALICE, 'A', true);
  const sidebar = client.open();
  client.receive(content({ [ROOMS]: false }));
  client.sync();
  await debounce();
  expect(client.write).toHaveBeenCalledExactlyOnceWith(
    EVENT,
    content({ [ROOMS]: false, [THREADS]: false, [garden]: false })
  );
  expect(localStorage.getItem(CLOSED_KEY)).toBe(JSON.stringify([WORK, ROOMS]));
  client.read.mockRejectedValueOnce(new Error('connection lost'));
  sidebar.defaults();
  await debounce();
  expect(localStorage.getItem(INIT_KEY)).not.toBeNull();
  client.sync(SyncState.Reconnecting);
  client.sync();
  await debounce();
  expect(client.write).toHaveBeenNthCalledWith(
    2,
    EVENT,
    content({ [ROOMS]: false, [garden]: false, [THREADS]: false, [WORK]: true })
  );
  expect([WORK, garden, THREADS, ROOMS].map(sidebar.closed)).toEqual([true, false, false, false]);
  expect(localStorage.getItem(CLOSED_KEY)).toBeNull();
  expect(localStorage.getItem(INIT_KEY)).toBeNull();
  sidebar.stop();
  client.open();
  await debounce();
  expect(client.write).toHaveBeenCalledTimes(2);
});

it('retires legacy defaults without sending an account-data write', async () => {
  localStorage.setItem(CLOSED_KEY, JSON.stringify([THREADS, WORK]));
  localStorage.setItem(INIT_KEY, JSON.stringify([THREADS, WORK]));
  const client = login();
  client.open().defaults(WORK);
  await debounce();
  expect(client.write).not.toHaveBeenCalled();
  expect(localStorage.getItem(CLOSED_KEY)).toBeNull();
  expect(localStorage.getItem(INIT_KEY)).toBeNull();
});

it('keeps legacy and pending edits on a future version without retrying it on live sync', async () => {
  localStorage.setItem(CLOSED_KEY, JSON.stringify([ROOMS]));
  const client = login();
  client.echo(content({}));
  client.commit({ version: 2, folds: { [ROOMS]: false } });
  const sidebar = client.open();
  expect(sidebar.closed(ROOMS)).toBe(true); // The unsupported schema leaves the legacy view intact.
  client.sync();
  sidebar.toggle(WORK, true);
  await debounce();
  client.sync();
  await debounce();
  client.sync();
  await debounce();
  expect(client.read).toHaveBeenCalledTimes(1);
  expect(client.write).not.toHaveBeenCalled();
  expect(localStorage.getItem(CLOSED_KEY)).not.toBeNull();
  expect(loadPendingSidebarFolds(ALICE, 'A')).toEqual({ [WORK]: true });
});

it('ignores account data from a superseded binding even before its cleanup runs', () => {
  const old = login();
  const sidebar = old.open();
  sidebar.defaults(WORK);
  const other = login(BOB, 'B').open(sidebar.store);
  old.receive(content({ [ROOMS]: true }));
  expect(other.closed(ROOMS)).toBe(false);
  expect(other.closed(WORK)).toBe(false);
  expect(localStorage.getItem(sidebarFoldsCacheStorageKey(ALICE))).toBeNull();
});

it('does not recreate signed-out keys on a late write', async () => {
  putSession({ baseUrl: 'https://example.org', userId: BOB, deviceId: 'B', accessToken: 't' });
  const session = putSession({
    baseUrl: 'https://example.org',
    userId: ALICE,
    deviceId: 'A',
    accessToken: 't',
  });
  const client = login();
  const inFlight = deferred();
  client.write.mockImplementationOnce(() => inFlight.promise);
  const sidebar = client.open();
  sidebar.toggle(ROOMS, true);
  await debounce();
  expect(client.write).toHaveBeenCalledTimes(1);

  removeSession(session.sessionId);
  clearClosedNavCategoriesStore(ALICE);
  sidebar.toggle(ROOMS, false); // the shell can still be mounted during sign-out
  client.receive(content({ [ROOMS]: true }));
  const other = login(BOB, 'B').open(sidebar.store);
  inFlight.resolve();
  await debounce();
  expect(client.write).toHaveBeenCalledTimes(1);
  expect(other.store.get(sidebarFoldsAccountAtom)).toEqual({ userId: BOB, folds: {} });
  expect(other.closed(ROOMS)).toBe(false);
  expect(localStorage.getItem(sidebarFoldsPendingStorageKey(ALICE, 'A'))).toBeNull();
  expect(localStorage.getItem(sidebarFoldsCacheStorageKey(ALICE))).toBeNull();
});
