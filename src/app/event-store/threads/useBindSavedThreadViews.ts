import { useEffect } from 'react';
import { useStore } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { isRecord } from '../../lib/isRecord';
import { getLocalStorageItem, setLocalStorageItem } from '../../lib/state/atomWithLocalStorage';
import { bindRoamingAccountData } from '../../matrix/hooks/bindRoamingAccountData';
import {
  SAVED_THREAD_VIEWS_PENDING_STORAGE_KEY_PREFIX,
  savedThreadViewsCacheStorageKey,
  savedThreadViewsPendingStorageKey,
  savedThreadViewsStorageKey,
} from '../../preferences/accountStorageKeys';
import * as saved from './savedThreadViews';

type Edits = saved.SavedThreadViewEdits;
type Views = saved.SavedThreadViewsMap;
type Store = ReturnType<typeof useStore>;
const version = saved.SAVED_THREAD_VIEWS_VERSION;
const bindViews = bindRoamingAccountData<Views, Edits, Edits[string], undefined>;

const signature = ({ name, state }: saved.StoredSavedThreadView) =>
  JSON.stringify([name, state.sortBy, state.sortDirection, saved.serializedFilterMatchKey(state)]);
const representedBy = (views: Views) => {
  const signatures = new Set(Object.values(views).map(signature));
  return (id: string, row: saved.StoredSavedThreadView) =>
    Object.hasOwn(views, id) || signatures.has(signature(row));
};

export const bindSavedThreadViews = (mx: MatrixClient, store: Store) => {
  const userId = mx.getUserId();
  const deviceId = mx.getDeviceId();
  if (!userId || !deviceId) return () => undefined;
  const cacheKey = savedThreadViewsCacheStorageKey(userId);
  const pendingKey = savedThreadViewsPendingStorageKey(userId, deviceId);
  let account = {
    userId,
    views: {} as Views,
    legacyViews: saved.loadLegacySavedThreadViews(userId),
    // Initial publication can notify subscribers before the binding returns.
    replacePending: (_edits: Edits): boolean => false,
  };
  const ownsAccount = () => store.get(saved.savedThreadViewsAccountAtom) === account;
  const getPending = () => store.get(saved.pendingSavedThreadViewsAtom)?.edits ?? {};
  const publish = (views: Views, confirmed?: Views) => {
    let { legacyViews } = account;
    if (confirmed && Object.keys(legacyViews).length) {
      const shown = representedBy(views);
      const represented = confirmed === views ? shown : representedBy(confirmed);
      const pending = getPending();
      const entries = Object.entries(legacyViews);
      const remaining = entries.filter(([id, row]) => {
        if (pending[id] === null && !Object.hasOwn(confirmed, id)) return false;
        return !(represented(id, row) && shown(id, row));
      });
      if (remaining.length < entries.length) {
        // Keep overflow on disk for a later local edit or rebind.
        legacyViews = Object.fromEntries(remaining);
        const views = remaining.map(([id, row]) => ({ id, ...row }));
        setLocalStorageItem(
          savedThreadViewsStorageKey(userId),
          views.length ? { v: 1, views } : undefined
        );
      }
    }
    account = { ...account, views, legacyViews };
    store.set(saved.savedThreadViewsAccountAtom, account);
  };
  const { replacePending: replace, stop } = bindViews(mx, userId, deviceId, {
    eventType: saved.SAVED_THREAD_VIEWS_EVENT_TYPE,
    pendingKey: savedThreadViewsPendingStorageKey,
    pendingPrefix: SAVED_THREAD_VIEWS_PENDING_STORAGE_KEY_PREFIX,
    read: saved.readSavedThreadViews,
    loadCache: () => saved.readSavedThreadViews(getLocalStorageItem(cacheKey, null)),
    saveCache: (_, views) => setLocalStorageItem(cacheKey, { version, views }),
    loadPending: () => saved.readSavedThreadViewEdits(getLocalStorageItem(pendingKey, null)),
    savePending: (_, __, edits) =>
      setLocalStorageItem(pendingKey, Object.keys(edits).length ? edits : undefined),
    ownsAccount,
    publish: (views, content, echo) =>
      publish(views, echo && isRecord(content) && content.version === version ? views : undefined),
    getPending,
    setPending: (edits) =>
      store.set(saved.pendingSavedThreadViewsAtom, { userId, deviceId, edits }),
    subPending: (listener) => store.sub(saved.pendingSavedThreadViewsAtom, listener),
    needsMigration: () => Object.keys(account.legacyViews).length > 0,
    at: (edits, id) => (Object.hasOwn(edits, id) ? edits[id] : undefined),
    filter: (edits, keep) =>
      Object.fromEntries(Object.entries(edits).filter(([id, edit]) => keep(edit, id, undefined))),
    equal: (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b),
    missing: null,
    overlay: (base, edits) => ({ ...base, ...edits }),
    plan: (content, patch, server) => {
      const next = saved.mergeSavedThreadViews(content, patch);
      if (!next) return undefined;
      if (!Object.keys(account.legacyViews).length) return { next, patch, expected: next.views };
      const represented = representedBy(server);
      const representedAfterEdits = representedBy(next.views);
      // The full pending map includes deletes that the GET already confirmed absent.
      const pending = getPending();
      const candidates = Object.fromEntries(
        Object.entries(account.legacyViews).filter(
          ([id, row]) =>
            !Object.hasOwn(pending, id) && !represented(id, row) && !representedAfterEdits(id, row)
        )
      );
      const delta = Object.fromEntries(
        saved.capSavedThreadViews(
          candidates,
          saved.MAX_SAVED_THREAD_VIEWS - Object.keys(next.views).length
        )
      );
      // A GET can confirm an already displayed view or a deleted legacy row, not an unsynced PUT.
      publish(account.views, server);
      const views = { ...next.views, ...delta };
      return { next: { ...next, views }, patch: { ...delta, ...patch }, expected: views };
    },
  });
  if (ownsAccount()) {
    account = { ...account, replacePending: replace };
    store.set(saved.savedThreadViewsAccountAtom, account);
  }
  return () => {
    stop();
    if (ownsAccount()) {
      store.set(saved.savedThreadViewsAccountAtom, null);
      store.set(saved.pendingSavedThreadViewsAtom, undefined);
    }
  };
};

export const useBindSavedThreadViews = (mx: MatrixClient): void => {
  const store = useStore();
  useEffect(() => bindSavedThreadViews(mx, store), [mx, store]);
};
