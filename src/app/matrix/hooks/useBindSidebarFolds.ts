import { useEffect } from 'react';
import { useStore } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import {
  SIDEBAR_FOLDS_PENDING_STORAGE_KEY_PREFIX,
  sidebarFoldsPendingStorageKey,
} from '../../preferences/accountStorageKeys';
import {
  SIDEBAR_FOLDS_EVENT_TYPE,
  type SidebarFoldsMap,
  clearLegacySidebarFoldsLocalStorage,
  computeLegacySidebarFoldsMigration,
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
import { bindRoamingAccountData } from './bindRoamingAccountData';

export const bindSidebarFolds = (
  mx: MatrixClient,
  store: ReturnType<typeof useStore>,
  staticDefaults: readonly string[] = []
): (() => void) => {
  const userId = mx.getUserId();
  const deviceId = mx.getDeviceId();
  if (!userId || !deviceId) return () => undefined;
  // The gate binds before the shell/sidebar registers defaults.
  const snapshot = readLegacySidebarFoldsSnapshot(userId);
  const legacyFolds = readLegacySidebarFoldChoices(snapshot.closed, snapshot.initialized);
  let legacy = Object.keys(legacyFolds).length > 0;
  let account = { userId, folds: {}, ...(legacy ? { legacyFolds } : {}) };
  const setAccount = (folds: SidebarFoldsMap, retireLegacy: boolean) => {
    if (retireLegacy) clearLegacySidebarFoldsLocalStorage(userId);
    account = retireLegacy ? { userId, folds } : { ...account, folds };
    store.set(sidebarFoldsAccountAtom, account);
  };
  const setPending = (folds: SidebarFoldsMap) =>
    store.set(pendingSidebarFoldsAtom, { userId, deviceId, folds });
  store.set(sidebarFoldsHomeDefaultsAtom, undefined);
  const binding = bindRoamingAccountData<SidebarFoldsMap, SidebarFoldsMap, boolean, undefined>(
    mx,
    userId,
    deviceId,
    {
      eventType: SIDEBAR_FOLDS_EVENT_TYPE,
      pendingKey: sidebarFoldsPendingStorageKey,
      pendingPrefix: SIDEBAR_FOLDS_PENDING_STORAGE_KEY_PREFIX,
      read: readSidebarFolds,
      loadCache: loadSidebarFoldsCache,
      saveCache: saveSidebarFoldsCache,
      loadPending: loadPendingSidebarFolds,
      savePending: savePendingSidebarFolds,
      ownsAccount: () => store.get(sidebarFoldsAccountAtom) === account,
      publish: (folds, content, echo) =>
        setAccount(
          folds,
          echo && !legacy && !!account.legacyFolds && !!mergeSidebarFolds(content, {})
        ),
      getPending: () => store.get(pendingSidebarFoldsAtom)?.folds ?? {},
      setPending,
      subPending: (listener) => store.sub(pendingSidebarFoldsAtom, listener),
      needsMigration: () => legacy,
      at: (folds, id) => (Object.hasOwn(folds, id) ? folds[id] : undefined),
      filter: (folds, keep) =>
        Object.fromEntries(
          Object.entries(folds).filter(([id, closed]) => keep(closed, id, undefined))
        ),
      equal: (a, b) => a === b,
      overlay: (base, edits) => ({ ...base, ...edits }),
      plan: (content, patch, server) => {
        const home = store.get(sidebarFoldsHomeDefaultsAtom)?.ids;
        const allows = (id: string) =>
          home !== undefined || !isHomeSpaceFoldId(id) || legacyFolds[id] === false;
        const edits = legacy
          ? {
              ...computeLegacySidebarFoldsMigration(
                snapshot.closed.filter(allows),
                snapshot.initialized.filter(allows),
                new Set([...staticDefaults, ...(home ?? [])]),
                server
              ),
              ...patch,
            }
          : patch;
        const next = mergeSidebarFolds(content, edits);
        if (!next) return undefined;
        return {
          next,
          patch: edits,
          onAccepted: () => {
            if (
              !legacy ||
              ![...snapshot.closed, ...snapshot.initialized].every(
                (id) => allows(id) || Object.hasOwn(server, id)
              ) ||
              !mergeSidebarFolds(
                mx.getAccountData(SIDEBAR_FOLDS_EVENT_TYPE as never)?.getContent(),
                {}
              )
            )
              return;
            legacy = false;
            // Retain the local view (and disk snapshot) until sync catches up with this PUT.
            const written = readSidebarFolds(next);
            if (
              Object.keys(legacyFolds).every(
                (id) => Object.hasOwn(account.folds, id) || !Object.hasOwn(written, id)
              )
            ) {
              setAccount(account.folds, true);
            }
          },
        };
      },
    }
  );
  const stopDefaults = store.sub(sidebarFoldsHomeDefaultsAtom, () => {
    if (legacy) binding.schedule();
  });
  return () => {
    binding.stop();
    stopDefaults();
  };
};

export const useBindSidebarFolds = (mx: MatrixClient, staticDefaults: readonly string[]): void => {
  const store = useStore();
  useEffect(() => bindSidebarFolds(mx, store, staticDefaults), [mx, store, staticDefaults]);
};
