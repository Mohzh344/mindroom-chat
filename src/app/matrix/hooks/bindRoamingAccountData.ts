import {
  ClientEvent,
  HTTPError,
  MatrixError,
  Method,
  SyncState,
  type MatrixClient,
  type MatrixEvent,
  type SyncStateData,
} from 'matrix-js-sdk';
import {
  getSafeLocalStorage,
  getStorageKeysSafe,
  removeStorageItemSafe,
} from '../../lib/safeLocalStorage';
import { listSessions } from '../session/sessions';

type Options<S, E, V, K extends string | undefined> = {
  eventType: string;
  pendingKey: (userId: string, deviceId: string) => string;
  pendingPrefix: string;
  read: (content: unknown) => S;
  loadCache: (userId: string) => S;
  saveCache: (userId: string, account: S) => void;
  loadPending: (userId: string, deviceId: string) => E;
  savePending: (userId: string, deviceId: string, edits: E) => boolean | void;
  ownsAccount: () => boolean;
  publish: (account: S, content: unknown, echo: boolean) => void;
  getPending: () => E;
  setPending: (edits: E) => void;
  subPending: (listener: () => void) => () => void;
  needsMigration?: () => boolean;
  reconcile?: () => void;
  awaitingEcho?: (edits?: E) => void;
  at: (edits: E, key: string, subkey: K) => V | undefined;
  filter: (edits: E, keep: (edit: V, key: string, subkey: K) => boolean) => E;
  equal: (a: V | undefined, b: V | undefined) => boolean;
  missing?: V;
  overlay: (base: E, edits: E) => E;
  plan: (
    content: unknown,
    patch: E,
    server: S
  ) =>
    { next: Record<string, unknown>; patch: E; expected?: E; onAccepted?: () => void } | undefined;
};

// A rebind waits for its earlier write, but unrelated account-data types do not block each other.
const writes = new WeakMap<MatrixClient, Map<string, Promise<void>>>();
const isLive = (state: SyncState | null, data?: SyncStateData | null): boolean =>
  (state === SyncState.Prepared || state === SyncState.Syncing) && !data?.fromCache;
const hasEdits = (edits: object): boolean => Object.keys(edits).length > 0;

export const bindRoamingAccountData = <
  S extends E,
  E extends object,
  V,
  K extends string | undefined,
>(
  mx: MatrixClient,
  userId: string,
  deviceId: string,
  options: Options<S, E, V, K>
) => {
  const { eventType, pendingKey, pendingPrefix, read, at, filter, equal, missing } = options;
  const event = eventType as never;
  const queued = writes.get(mx) ?? new Map<string, Promise<void>>();
  writes.set(mx, queued);
  const key = pendingKey(userId, deviceId);
  const known = new Set(listSessions().map((s) => pendingKey(s.userId, s.deviceId)));
  const storage = getSafeLocalStorage();
  for (const oldKey of getStorageKeysSafe(storage)) {
    if (oldKey.startsWith(pendingPrefix) && oldKey !== key && !known.has(oldKey))
      removeStorageItemSafe(storage, oldKey);
  }
  const remembered = known.has(key);
  const load = () => options.loadPending(userId, deviceId);
  let previous = load();
  let online = isLive(mx.getSyncState(), mx.getSyncStateData());
  const initial = mx.getAccountData(event);
  let account = initial || online ? read(initial?.getContent()) : options.loadCache(userId);
  if (online) options.saveCache(userId, account);
  const { getPending, setPending, awaitingEcho, reconcile, needsMigration, ownsAccount } = options;
  awaitingEcho?.();
  options.publish(account, undefined, false);
  setPending(previous);
  let active = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryOnSync = false;
  const ownsBinding = () =>
    active &&
    ownsAccount() &&
    (!remembered || listSessions().some((s) => s.userId === userId && s.deviceId === deviceId));
  const changed = (next: E, base: E) =>
    filter(next, (edit, key, subkey) => !equal(edit, at(base, key, subkey)));

  // A sync can arrive before or after HTTP acknowledgement. Drop only sent edits that
  // are still pending and whose expected value reached sync, never an unsent reversal.
  let accepted: { sent: E; expected: E } | undefined;
  let echoes = 0;
  const confirm = () => {
    if (!accepted) return;
    const { sent, expected } = accepted;
    const confirmed = filter(sent, (_, key, subkey) =>
      equal(at(expected, key, subkey), at(account, key, subkey))
    );
    if (!hasEdits(confirmed)) return;
    const waiting = changed(sent, confirmed);
    accepted = hasEdits(waiting) ? { sent: waiting, expected } : undefined;
    awaitingEcho?.(waiting);
    let removed = false;
    const rest = filter(getPending(), (edit, key, subkey) => {
      if (!equal(edit, at(confirmed, key, subkey))) return true;
      removed = true;
      return false;
    });
    if (removed) setPending(rest);
  };
  const publish = (content: unknown, echo: boolean) => {
    account = read(content);
    options.saveCache(userId, account);
    options.publish(account, content, echo);
    if (echo && ownsBinding()) {
      echoes++;
      confirm();
    }
  };

  const flush = async () => {
    retryOnSync = false;
    if (!online || !ownsBinding() || (!hasEdits(getPending()) && !needsMigration?.())) return;
    // The SDK's regular getter/setter consult sync, not necessarily the homeserver's latest value.
    const content = await mx.http
      .authedRequest<unknown>(
        Method.Get,
        `/user/${encodeURIComponent(userId)}/account_data/${encodeURIComponent(eventType)}`
      )
      .catch((error: unknown) => {
        if (error instanceof MatrixError && error.errcode === 'M_NOT_FOUND') return undefined;
        throw error;
      });
    if (!online || !ownsBinding() || timer !== undefined) return;
    const sent = getPending();
    if (!hasEdits(sent) && !needsMigration?.()) return;
    const server = read(content);
    const patch = filter(
      sent,
      (edit, key, subkey) => !equal(edit, at(server, key, subkey) ?? missing)
    );
    const plan = options.plan(content, patch, server);
    if (!plan) return;
    const before = echoes;
    const writing = hasEdits(plan.patch);
    if (writing) {
      accepted = undefined;
      awaitingEcho?.(sent);
      await mx.setAccountDataRaw(event, plan.next as never);
    }
    if (!ownsBinding()) return;
    accepted = { sent, expected: plan.expected ?? sent };
    if (!writing) awaitingEcho?.(sent);
    if (!writing || echoes !== before) confirm();
    plan.onAccepted?.();
  };
  const schedule = () => {
    if (!online || !ownsBinding()) return;
    clearTimeout(timer);
    const ticket = setTimeout(() => {
      const task = (queued.get(eventType) ?? Promise.resolve())
        .then(() => {
          if (timer !== ticket) return;
          timer = undefined;
          return flush();
        })
        .catch((error: unknown) => {
          const status = error instanceof HTTPError ? error.httpStatus : undefined;
          retryOnSync = status === undefined || status === 408 || status === 429 || status >= 500;
        });
      queued.set(eventType, task);
    }, 200);
    timer = ticket;
  };

  const onSync = (state: SyncState, _previous: SyncState | null, data?: SyncStateData) => {
    if (state === SyncState.Stopped) active = false;
    const wasOnline = online;
    online = isLive(state, data);
    if (online && !wasOnline && ownsBinding()) {
      // No event after live sync is authoritative too; the offline cache can be stale.
      if (!mx.getAccountData(event)) publish(undefined, false);
      if (reconcile && ownsBinding()) reconcile();
      schedule();
    } else if (online && retryOnSync && timer === undefined) schedule();
  };
  const onAccountData = (incoming: MatrixEvent) => {
    if (incoming.getType() !== eventType || !ownsBinding()) return;
    publish(incoming.getContent(), true);
    if (reconcile && ownsBinding()) reconcile();
  };
  const onStorage = (incoming: StorageEvent) => {
    if (incoming.key !== key) return;
    const storage = getSafeLocalStorage();
    if (!storage || incoming.storageArea !== storage || !ownsBinding()) return;
    try {
      // A queued storage event can predate this tab's latest edit.
      if (storage.getItem(key) !== incoming.newValue) return;
    } catch {
      return;
    }
    const edits = load();
    const added = changed(edits, previous);
    previous = edits; // Adopt the incoming snapshot without persisting it back.
    setPending(edits);
    if (hasEdits(added)) schedule();
  };
  const persistPending = (edits: E, requireOfflineStorage = false) => {
    if (!ownsBinding()) return false;
    if (edits === previous) return true;
    const added = changed(edits, previous);
    // A confirmation may remove our edit but must not delete a newer edit from another tab.
    const persisted = filter(
      load(),
      (edit, key, subkey) =>
        at(edits, key, subkey) !== undefined || !equal(edit, at(previous, key, subkey))
    );
    const saved = options.savePending(userId, deviceId, options.overlay(persisted, added));
    if (requireOfflineStorage && !online && saved === false) return false;
    previous = edits;
    if (hasEdits(added)) schedule();
    return true;
  };
  const stopPending = options.subPending(() => {
    persistPending(getPending());
  });
  mx.on(ClientEvent.Sync, onSync);
  mx.on(ClientEvent.AccountData, onAccountData);
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);
  if (reconcile && ownsBinding()) reconcile();
  schedule();
  return {
    ownsBinding,
    schedule,
    replacePending: (edits: E) => {
      if (!persistPending(edits, true)) return false;
      setPending(edits);
      return true;
    },
    stop: () => {
      active = false;
      clearTimeout(timer);
      stopPending();
      if (ownsAccount()) awaitingEcho?.();
      if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage);
      mx.removeListener(ClientEvent.Sync, onSync);
      mx.removeListener(ClientEvent.AccountData, onAccountData);
    },
  };
};
