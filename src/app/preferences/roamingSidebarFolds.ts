import { atom } from 'jotai';
import { isRecord } from '../lib/isRecord';
import {
  getSafeLocalStorage,
  getStorageKeysSafe,
  removeStorageItemSafe,
} from '../lib/safeLocalStorage';
import { getLocalStorageItem, setLocalStorageItem } from '../lib/state/atomWithLocalStorage';
import {
  SIDEBAR_FOLDS_PENDING_STORAGE_KEY_PREFIX,
  legacyClosedNavCategoriesStorageKey,
  legacyInitializedNavCategoriesStorageKey,
  sidebarFoldsCacheStorageKey,
  sidebarFoldsPendingStorageKey,
  sidebarFoldsPendingStorageKeyPrefix,
} from './accountStorageKeys';

export const SIDEBAR_FOLDS_EVENT_TYPE = 'io.mindroom.client.sidebar_folds';
export const SIDEBAR_FOLDS_VERSION = 1;

/** Explicit choices only: true = collapsed, false = expanded. Missing = use the local default. */
export type SidebarFoldsMap = Record<string, boolean>;

type AccountFolds = { userId: string; folds: SidebarFoldsMap };
export const sidebarFoldsAccountAtom = atom<
  (AccountFolds & { legacyFolds?: SidebarFoldsMap }) | undefined
>(undefined);
export const pendingSidebarFoldsAtom = atom<(AccountFolds & { deviceId: string }) | undefined>(
  undefined
);

// Undefined until Home has determined its defaults, including when it has none.
export const sidebarFoldsHomeDefaultsAtom = atom<{ userId: string; ids: Set<string> } | undefined>(
  undefined
);

export const normalizeSidebarFoldId = (id: string): string =>
  id === 'mindroom|threads|snoozed' ? 'mindroom|threads|later' : id;

export const isHomeSpaceFoldId = (id: string): boolean => id.startsWith('home|space|');

const readFolds = (value: unknown): SidebarFoldsMap => {
  if (!isRecord(value)) return {};
  const folds = new Map<string, boolean>();
  for (const [id, closed] of Object.entries(value)) {
    if (typeof closed !== 'boolean') continue;
    const canonical = normalizeSidebarFoldId(id);
    if (canonical === id || !folds.has(canonical)) folds.set(canonical, closed);
  }
  return Object.fromEntries(folds);
};

export const readSidebarFolds = (content: unknown): SidebarFoldsMap =>
  isRecord(content) && content.version === SIDEBAR_FOLDS_VERSION ? readFolds(content.folds) : {};

export const mergeSidebarFolds = (
  content: unknown,
  patch: SidebarFoldsMap
): Record<string, unknown> | undefined => {
  const stored = isRecord(content) ? content : {};
  const { version } = stored;
  if (typeof version === 'number' && version > SIDEBAR_FOLDS_VERSION) return undefined;
  const folds = { ...readSidebarFolds(stored), ...readFolds(patch) };
  return { ...stored, version: SIDEBAR_FOLDS_VERSION, folds };
};

export const readLegacySidebarFoldChoices = (
  closed: readonly string[],
  initialized: readonly string[]
): SidebarFoldsMap => {
  // Closed overrides initialized for the same ID; then the canonical ID beats its alias.
  const legacy = new Map<string, boolean>(initialized.map((id) => [id, false]));
  for (const id of closed) legacy.set(id, true);
  return readFolds(Object.fromEntries(legacy));
};

export const computeLegacySidebarFoldsMigration = (
  legacyClosed: readonly string[],
  legacyInitialized: readonly string[],
  defaultClosedIds: ReadonlySet<string>,
  serverFolds: SidebarFoldsMap
): SidebarFoldsMap => {
  const choices = readLegacySidebarFoldChoices(legacyClosed, legacyInitialized);
  const defaults = new Set(Array.from(defaultClosedIds, normalizeSidebarFoldId));
  const account = readFolds(serverFolds);
  // Home may later default to collapsed as more rooms or spaces arrive.
  return Object.fromEntries(
    Object.entries(choices).filter(
      ([id, closed]) =>
        !Object.hasOwn(account, id) &&
        (closed !== defaults.has(id) || (!closed && isHomeSpaceFoldId(id)))
    )
  );
};

const loadFolds = (key: string): SidebarFoldsMap =>
  readFolds(getLocalStorageItem<unknown>(key, null));

export const loadSidebarFoldsCache = (userId: string): SidebarFoldsMap =>
  loadFolds(sidebarFoldsCacheStorageKey(userId));
export const saveSidebarFoldsCache = (userId: string, folds: SidebarFoldsMap): void => {
  const cache = readFolds(folds);
  setLocalStorageItem(
    sidebarFoldsCacheStorageKey(userId),
    Object.keys(cache).length ? cache : undefined
  );
};

export const loadPendingSidebarFolds = (userId: string, deviceId: string): SidebarFoldsMap =>
  loadFolds(sidebarFoldsPendingStorageKey(userId, deviceId));
export const savePendingSidebarFolds = (
  userId: string,
  deviceId: string,
  folds: SidebarFoldsMap
): void => {
  const key = sidebarFoldsPendingStorageKey(userId, deviceId);
  const pending = readFolds(folds);
  setLocalStorageItem(key, Object.keys(pending).length ? pending : undefined);
};

const clearPending = (prefix: string, keepKeys: readonly string[]): void => {
  const storage = getSafeLocalStorage();
  for (const key of getStorageKeysSafe(storage)) {
    if (key.startsWith(prefix) && !keepKeys.includes(key)) removeStorageItemSafe(storage, key);
  }
};

/** Other remembered logins can share this prefix when their user IDs include a port. */
export const clearSidebarFoldsLocalStorage = (
  userId: string,
  keepPendingKeys: readonly string[] = []
): void => {
  setLocalStorageItem(sidebarFoldsCacheStorageKey(userId), undefined);
  clearPending(sidebarFoldsPendingStorageKeyPrefix(userId), keepPendingKeys);
};

export const forgetOrphanedPendingSidebarFolds = (keepKeys: readonly string[]): void =>
  clearPending(SIDEBAR_FOLDS_PENDING_STORAGE_KEY_PREFIX, keepKeys);

const readLegacySidebarFoldIds = (key: string): string[] => {
  const value = getLocalStorageItem<unknown>(key, []);
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
};

/** Capture the original IDs before initializing or migrating the sidebar. */
export const readLegacySidebarFoldsSnapshot = (userId: string) => ({
  closed: readLegacySidebarFoldIds(legacyClosedNavCategoriesStorageKey(userId)),
  initialized: readLegacySidebarFoldIds(legacyInitializedNavCategoriesStorageKey(userId)),
});

export const clearLegacySidebarFoldsLocalStorage = (userId: string): void => {
  setLocalStorageItem(legacyClosedNavCategoriesStorageKey(userId), undefined);
  setLocalStorageItem(legacyInitializedNavCategoriesStorageKey(userId), undefined);
};
