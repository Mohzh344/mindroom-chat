import { useMemo } from 'react';
import { atom, useAtom } from 'jotai';
import {
  getSafeLocalStorage,
  getStorageItemSafe,
  removeStorageItemSafe,
  setStorageItemSafe,
} from '../lib/safeLocalStorage';
import { createUserScopedAtomRegistry } from '../lib/state/userScopedAtomRegistry';
import { useOptionalMatrixClient } from '../matrix/hooks/useMatrixClient';
import { listSessions } from '../matrix/session/sessions';
import { computerServiceStorageKey } from '../preferences/accountStorageKeys';
import { resolveComputerApiUrl } from './api';

/** Legacy device-wide key, migrated only to the sole stored account. */
export const COMPUTER_SERVICE_STORAGE_KEY = 'mindroomComputerService.v1';

// null follows the deployment, or the server agents publish, an empty string disables computers, and an
// origin overrides it. Keep each account's preference on this device, not in Matrix account data.
export type ComputerServicePreference = string | null;

const parsePreference = (raw: string): ComputerServicePreference => {
  try {
    const value: unknown = JSON.parse(raw);
    if (value === '') return '';
    return typeof value === 'string' ? (resolveComputerApiUrl(value) ?? null) : null;
  } catch {
    return null;
  }
};

const getSoleSessionUserId = (storage: Storage | undefined): string | undefined => {
  const sessions = listSessions(storage);
  return sessions.length === 1 ? sessions[0]?.userId : undefined;
};

const moveLegacyPreference = (
  storage: Storage | undefined,
  key: string,
  raw: string
): ComputerServicePreference => {
  const value = parsePreference(raw);
  if (value === null || setStorageItemSafe(storage, key, JSON.stringify(value))) {
    removeStorageItemSafe(storage, COMPUTER_SERVICE_STORAGE_KEY);
  }
  return value;
};

/** Resolve the legacy value against the existing sessions before storing a login. */
export const migrateLegacyComputerServicePreference = (
  storage: Storage | undefined = getSafeLocalStorage()
): void => {
  const legacy = getStorageItemSafe(storage, COMPUTER_SERVICE_STORAGE_KEY);
  if (legacy === null) return;

  const userId = getSoleSessionUserId(storage);
  if (userId) {
    const key = computerServiceStorageKey(userId);
    if (getStorageItemSafe(storage, key) === null) {
      moveLegacyPreference(storage, key, legacy);
      return;
    }
  }
  // There is no unambiguous owner, or the sole account already has a scoped value.
  removeStorageItemSafe(storage, COMPUTER_SERVICE_STORAGE_KEY);
};

export const loadComputerServicePreference = (
  userId: string,
  storage: Storage | undefined = getSafeLocalStorage()
): ComputerServicePreference => {
  if (!userId) return null;

  const key = computerServiceStorageKey(userId);
  const scoped = getStorageItemSafe(storage, key);
  if (scoped !== null) return parsePreference(scoped);

  const legacy = getStorageItemSafe(storage, COMPUTER_SERVICE_STORAGE_KEY);
  if (legacy === null || getSoleSessionUserId(storage) !== userId) return null;
  return moveLegacyPreference(storage, key, legacy);
};

export const resolveComputerServiceUrl = (
  preference: ComputerServicePreference,
  deploymentUrl?: string
): string | undefined => resolveComputerApiUrl(preference ?? deploymentUrl);

type PreferenceSnapshot = { raw: string | null; value: ComputerServicePreference };

const createPreferenceStore = (userId: string) => {
  const key = userId ? computerServiceStorageKey(userId) : '';
  const readStored = () => (key ? getStorageItemSafe(getSafeLocalStorage(), key) : null);
  const value = loadComputerServicePreference(userId);
  let checkedRaw = readStored();
  const preferenceAtom = atom<PreferenceSnapshot>({ raw: checkedRaw, value });

  const readCurrent = (cached: PreferenceSnapshot): PreferenceSnapshot => {
    const raw = readStored();
    return raw === cached.raw ? cached : { raw, value: raw === null ? null : parsePreference(raw) };
  };

  if (key) {
    preferenceAtom.onMount = (setValue) => {
      const refresh = () => {
        setValue((cached) => {
          const next = readCurrent(cached);
          checkedRaw = next.raw;
          return next;
        });
      };
      refresh();
      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
      const handleStorage = (event: StorageEvent) => {
        if (event.key === null || event.key === key) refresh();
      };
      window.addEventListener('storage', handleStorage);
      return () => window.removeEventListener('storage', handleStorage);
    };
  }

  const makeAtom = () =>
    atom(
      (get) => readCurrent(get(preferenceAtom)).value,
      (_get, set, nextValue: ComputerServicePreference): boolean => {
        if (!key) return false;
        let next: ComputerServicePreference | undefined = nextValue;
        if (nextValue !== null)
          next = nextValue.trim() === '' ? '' : resolveComputerApiUrl(nextValue);
        if (next === undefined) return false;
        if (!setStorageItemSafe(getSafeLocalStorage(), key, JSON.stringify(next))) return false;
        checkedRaw = readStored();
        set(preferenceAtom, { raw: checkedRaw, value: next });
        return true;
      }
    );

  let currentAtom = makeAtom();
  return () => {
    const raw = readStored();
    // Jotai can reuse an unmounted atom's cached read. Replace that wrapper on external changes,
    // keeping the shared preference atom that mounted consumers subscribe to.
    if (raw !== checkedRaw) {
      checkedRaw = raw;
      currentAtom = makeAtom();
    }
    return currentAtom;
  };
};

const registry = createUserScopedAtomRegistry({
  create: createPreferenceStore,
  getStorageKey: computerServiceStorageKey,
  cacheEmptyUserId: false,
});

export const getComputerServicePreferenceAtom = (userId: string) => registry.getOrCreate(userId)();

/** The active account's preference. Keep the unpersisted no-account atom stable across renders. */
export const useComputerServicePreference = () => {
  const userId = useOptionalMatrixClient()?.getUserId() ?? '';
  return useAtom(useMemo(() => getComputerServicePreferenceAtom(userId), [userId]));
};

export const clearComputerServicePreferenceStore = (userId: string): void => {
  registry.clear(userId);
  // Sign-out removes the session first. Don't leave a device-wide origin that a remaining or
  // future account could inherit when it becomes the only session.
  removeStorageItemSafe(getSafeLocalStorage(), COMPUTER_SERVICE_STORAGE_KEY);
};
