import { useEffect } from 'react';
import { useStore } from 'jotai';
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
import { listSessions } from '../session/sessions';
import { getSafeLocalStorage } from '../../lib/safeLocalStorage';
import { sidebarFoldsPendingStorageKey } from '../../preferences/accountStorageKeys';
import {
  SIDEBAR_FOLDS_EVENT_TYPE,
  type SidebarFoldsMap,
  clearLegacySidebarFoldsLocalStorage,
  computeLegacySidebarFoldsMigration,
  forgetOrphanedPendingSidebarFolds,
  isHomeSpaceFoldId,
  loadPendingSidebarFolds,
  loadSidebarFoldsCache,
  mergeSidebarFolds,
  pendingSidebarFoldsAtom,
  readLegacySidebarFoldChoices,
  readLegacySidebarFoldsSnapshot,
  readSidebarFolds,
  savePendingSidebarFolds,
  saveSidebarFoldsCache,
  sidebarFoldsAccountAtom,
  sidebarFoldsHomeDefaultsAtom,
} from '../../preferences/roamingSidebarFolds';

const EVENT = SIDEBAR_FOLDS_EVENT_TYPE as never;
const writes = new WeakMap<MatrixClient, Promise<void>>();
const isLive = (state: SyncState | null, data?: SyncStateData | null): boolean =>
  (state === SyncState.Prepared || state === SyncState.Syncing) && !data?.fromCache;
const changed = (folds: SidebarFoldsMap, base: SidebarFoldsMap): SidebarFoldsMap =>
  Object.fromEntries(Object.entries(folds).filter(([id, closed]) => base[id] !== closed));

// The regular SDK getter and setter consult the sync copy. Read the homeserver and use the
// SDK's HTTP-acknowledged setter so a reversal cannot be skipped against an old sync echo.
const fetchFolds = (mx: MatrixClient, userId: string): Promise<unknown> =>
  mx.http
    .authedRequest<unknown>(
      Method.Get,
      `/user/${encodeURIComponent(userId)}/account_data/${SIDEBAR_FOLDS_EVENT_TYPE}`
    )
    .catch((error: unknown) => {
      if (error instanceof MatrixError && error.errcode === 'M_NOT_FOUND') return undefined;
      throw error;
    });

export const bindSidebarFolds = (
  mx: MatrixClient,
  store: ReturnType<typeof useStore>,
  staticDefaults: readonly string[] = []
): (() => void) => {
  const userId = mx.getUserId();
  const deviceId = mx.getDeviceId();
  if (!userId || !deviceId) return () => undefined;
  const key = sidebarFoldsPendingStorageKey(userId, deviceId);
  const known = listSessions().map((s) => sidebarFoldsPendingStorageKey(s.userId, s.deviceId));
  forgetOrphanedPendingSidebarFolds([...known, key]);

  // The gate binds before the shell/sidebar registers defaults.
  const snapshot = readLegacySidebarFoldsSnapshot(userId);
  const legacyFolds = readLegacySidebarFoldChoices(snapshot.closed, snapshot.initialized);
  let legacy = Object.keys(legacyFolds).length > 0;
  let online = isLive(mx.getSyncState(), mx.getSyncStateData());
  const initial = mx.getAccountData(EVENT);
  let account = {
    userId,
    folds: initial || online ? readSidebarFolds(initial?.getContent()) : loadSidebarFoldsCache(userId),
    ...(legacy ? { legacyFolds } : {}),
  };
  if (online) saveSidebarFoldsCache(userId, account.folds);
  let previous = loadPendingSidebarFolds(userId, deviceId);
  store.set(sidebarFoldsAccountAtom, account);
  store.set(pendingSidebarFoldsAtom, { userId, deviceId, folds: previous });
  store.set(sidebarFoldsHomeDefaultsAtom, undefined);

  let active = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryOnSync = false;
  const remembered = known.includes(key);
  const ownsBinding = () =>
    active &&
    store.get(sidebarFoldsAccountAtom) === account &&
    (!remembered || listSessions().some((s) => s.userId === userId && s.deviceId === deviceId));
  const pending = () => store.get(pendingSidebarFoldsAtom)?.folds ?? {};
  // Keep the overlay over old echoes until sync shows the acknowledged value. An unsent
  // reversal cannot be confirmed by an echo of another request, even if the values match.
  let accepted: SidebarFoldsMap = {};
  const confirm = () => {
    const edits = pending();
    const rest = Object.entries(edits).filter(
      ([id, closed]) => accepted[id] !== closed || account.folds[id] !== closed
    );
    if (rest.length !== Object.keys(edits).length) {
      store.set(pendingSidebarFoldsAtom, { userId, deviceId, folds: Object.fromEntries(rest) });
    }
  };
  const setAccount = (folds: SidebarFoldsMap, retireLegacy: boolean) => {
    if (retireLegacy) clearLegacySidebarFoldsLocalStorage(userId);
    account = retireLegacy ? { userId, folds } : { ...account, folds };
    store.set(sidebarFoldsAccountAtom, account);
  };
  const publish = (content: unknown, fromEcho = true) => {
    const folds = readSidebarFolds(content);
    saveSidebarFoldsCache(userId, folds);
    const retire = fromEcho && !legacy && !!account.legacyFolds && !!mergeSidebarFolds(content, {});
    setAccount(folds, retire);
    if (fromEcho && ownsBinding()) confirm();
  };

  const flush = async () => {
    retryOnSync = false;
    if (!online || !ownsBinding() || (!legacy && !Object.keys(pending()).length)) return;
    const content = await fetchFolds(mx, userId);
    if (!online || !ownsBinding() || timer !== undefined) return;
    const server = readSidebarFolds(content);
    const home = store.get(sidebarFoldsHomeDefaultsAtom)?.ids;
    const allows = (id: string) =>
      home !== undefined || !isHomeSpaceFoldId(id) || legacyFolds[id] === false;
    const migration = legacy
      ? computeLegacySidebarFoldsMigration(
          snapshot.closed.filter(allows),
          snapshot.initialized.filter(allows),
          new Set([...staticDefaults, ...(home ?? [])]),
          server
        )
      : {};
    const sent = pending();
    const patch = { ...migration, ...changed(sent, server) };
    const next = mergeSidebarFolds(content, patch);
    if (!next) return;
    const before = account;
    const writing = Object.keys(patch).length > 0;
    if (writing) {
      accepted = {};
      await mx.setAccountDataRaw(EVENT, next as never);
    }
    if (!ownsBinding()) return;
    accepted = sent;
    if (!writing || account !== before) confirm();
    if (
      legacy &&
      [...snapshot.closed, ...snapshot.initialized].every(
        (id) => allows(id) || Object.hasOwn(server, id)
      ) &&
      mergeSidebarFolds(mx.getAccountData(EVENT)?.getContent(), {})
    ) {
      legacy = false;
      // Retain the local view (and disk snapshot) until sync has caught up with this PUT.
      const written = readSidebarFolds(next);
      if (
        Object.keys(legacyFolds).every(
          (id) => Object.hasOwn(account.folds, id) || !Object.hasOwn(written, id)
        )
      ) {
        setAccount(account.folds, true);
      }
    }
  };

  const schedule = () => {
    if (!online || !ownsBinding()) return;
    clearTimeout(timer);
    const ticket = setTimeout(() => {
      const task = (writes.get(mx) ?? Promise.resolve())
        .then(() => {
          if (timer !== ticket) return;
          timer = undefined;
          return flush();
        })
        .catch((error: unknown) => {
          // Unsupported versions return normally; only a transient failure arms a retry.
          const status = error instanceof HTTPError ? error.httpStatus : undefined;
          retryOnSync = status === undefined || status === 408 || status === 429 || status >= 500;
        });
      writes.set(mx, task);
    }, 200);
    timer = ticket;
  };
  const onSync = (state: SyncState, _previous: SyncState | null, data?: SyncStateData) => {
    if (state === SyncState.Stopped) active = false;
    const live = isLive(state, data);
    const reconnected = live && !online;
    online = live;
    if (reconnected && ownsBinding()) {
      // No event after a live sync is authoritative too; the offline cache may be stale.
      if (!mx.getAccountData(EVENT)) publish(undefined, false);
      schedule();
    } else if (live && retryOnSync && timer === undefined) {
      schedule();
    }
  };
  const onAccountData = (event: MatrixEvent) => {
    if (event.getType() === SIDEBAR_FOLDS_EVENT_TYPE && ownsBinding()) publish(event.getContent());
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key !== key) return;
    const storage = getSafeLocalStorage();
    if (!storage || event.storageArea !== storage || !ownsBinding()) return;
    try {
      // A queued event can be older than this tab's latest edit. Ignore it, or a denied read.
      if (storage.getItem(key) !== event.newValue) return;
    } catch {
      return;
    }
    const folds = loadPendingSidebarFolds(userId, deviceId);
    const edited = Object.entries(folds).some(([id, closed]) => previous[id] !== closed);
    previous = folds; // Adopt the other tab's snapshot without persisting it back.
    store.set(pendingSidebarFoldsAtom, { userId, deviceId, folds });
    if (edited) schedule();
  };
  const stopPending = store.sub(pendingSidebarFoldsAtom, () => {
    if (!ownsBinding()) return;
    const folds = pending();
    if (folds === previous) return;
    const edits = changed(folds, previous);
    // Other tabs on this device may have persisted edits since this tab loaded its own.
    const persisted = loadPendingSidebarFolds(userId, deviceId);
    for (const [id, closed] of Object.entries(previous)) {
      if (!Object.hasOwn(folds, id) && persisted[id] === closed) delete persisted[id];
    }
    savePendingSidebarFolds(userId, deviceId, { ...persisted, ...edits });
    previous = folds;
    if (Object.keys(edits).length) schedule();
  });
  const stopDefaults = store.sub(sidebarFoldsHomeDefaultsAtom, () => {
    if (legacy) schedule();
  });
  mx.on(ClientEvent.Sync, onSync);
  mx.on(ClientEvent.AccountData, onAccountData);
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);
  schedule();
  return () => {
    active = false;
    clearTimeout(timer);
    stopPending();
    stopDefaults();
    if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage);
    mx.removeListener(ClientEvent.Sync, onSync);
    mx.removeListener(ClientEvent.AccountData, onAccountData);
  };
};

export const useBindSidebarFolds = (mx: MatrixClient, staticDefaults: readonly string[]): void => {
  const store = useStore();
  useEffect(() => bindSidebarFolds(mx, store, staticDefaults), [mx, store, staticDefaults]);
};
