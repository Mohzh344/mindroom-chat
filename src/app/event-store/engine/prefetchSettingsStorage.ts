import {
  getSafeLocalStorage,
  getStorageItemSafe,
  setStorageItemSafe,
} from '../../lib/safeLocalStorage';
import { isRecord } from '../../lib/isRecord';
import {
  CACHE_BYTE_BUDGET_BYTES,
  CACHE_BYTE_BUDGET_PRESETS,
  sanitizeCacheStoreByteBudget,
  type CacheByteBudgetPreset,
} from '../cache/db/cacheStoreSchema';
import {
  DEFAULT_PREFETCH_SCOPE,
  type PrefetchScope,
  sanitizePrefetchDepth,
  sanitizePrefetchScope,
} from './prefetchPolicy';

export { CACHE_BYTE_BUDGET_PRESETS, type CacheByteBudgetPreset };

export const MINDROOM_SETTINGS_STORAGE_KEY = 'mindroomSettings';

const LEGACY_SETTINGS_STORAGE_KEY = 'settings';
const MINDROOM_SETTINGS_STORE_VERSION = 3;

export type PrefetchSettings = {
  prefetchScope: PrefetchScope;
  prefetchDepth: number;
  cacheBudgetBytes: CacheByteBudgetPreset;
};

type PrefetchSettingsStore = PrefetchSettings & {
  v: typeof MINDROOM_SETTINGS_STORE_VERSION;
};

const DEFAULT_MINDROOM_SETTINGS: PrefetchSettings = {
  prefetchScope: DEFAULT_PREFETCH_SCOPE,
  prefetchDepth: sanitizePrefetchDepth(undefined),
  cacheBudgetBytes: CACHE_BYTE_BUDGET_BYTES,
};

export const sanitizePrefetchSettings = (value: unknown): PrefetchSettings => {
  const record = isRecord(value) ? value : {};
  return {
    prefetchScope: sanitizePrefetchScope(record.prefetchScope),
    prefetchDepth: sanitizePrefetchDepth(record.prefetchDepth),
    cacheBudgetBytes: sanitizeCacheStoreByteBudget(record.cacheBudgetBytes),
  };
};

const upgradePrefetchSettings = (record: Record<string, unknown> | undefined): PrefetchSettings =>
  sanitizePrefetchSettings({
    ...record,
    // Older bootstraps persisted the old default even without a user selection.
    prefetchScope: record?.prefetchScope === 'all-rooms' ? 'all-rooms' : DEFAULT_PREFETCH_SCOPE,
  });

const parseRecord = (raw: string | null): Record<string, unknown> | undefined => {
  if (raw === null) return undefined;
  try {
    const value = JSON.parse(raw);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
};

const isNewerPrefetchSettingsStore = (raw: string | null): boolean => {
  const current = parseRecord(raw);
  return (
    raw !== null &&
    current !== undefined &&
    typeof current.v === 'number' &&
    current.v > MINDROOM_SETTINGS_STORE_VERSION
  );
};

const serializePrefetchSettings = (settings: PrefetchSettings): string =>
  JSON.stringify({
    v: MINDROOM_SETTINGS_STORE_VERSION,
    ...sanitizePrefetchSettings(settings),
  } satisfies PrefetchSettingsStore);

/**
 * Reads the versioned MindRoom-owned store. Until the explicit app bootstrap
 * migration runs, installations upgrading from the shared client `settings`
 * blob still hydrate the two legacy extension fields from that blob.
 */
export const loadPrefetchSettings = (
  storage: Storage | undefined = getSafeLocalStorage()
): PrefetchSettings => {
  const currentRaw = getStorageItemSafe(storage, MINDROOM_SETTINGS_STORAGE_KEY);
  if (currentRaw !== null) {
    const current = parseRecord(currentRaw);
    if (current?.v === MINDROOM_SETTINGS_STORE_VERSION) return sanitizePrefetchSettings(current);
    if (current?.v === 1 || current?.v === 2) return upgradePrefetchSettings(current);
    return DEFAULT_MINDROOM_SETTINGS;
  }

  const legacy = parseRecord(getStorageItemSafe(storage, LEGACY_SETTINGS_STORAGE_KEY));
  return upgradePrefetchSettings(legacy);
};

export const savePrefetchSettings = (
  settings: PrefetchSettings,
  storage: Storage | undefined = getSafeLocalStorage()
): boolean => {
  if (isNewerPrefetchSettingsStore(getStorageItemSafe(storage, MINDROOM_SETTINGS_STORAGE_KEY))) {
    return false;
  }
  return setStorageItemSafe(
    storage,
    MINDROOM_SETTINGS_STORAGE_KEY,
    serializePrefetchSettings(settings)
  );
};

const LEGACY_MINDROOM_KEYS = new Set([
  'paginationLimit',
  'prefetchScope',
  'prefetchDepth',
  'cacheBudgetBytes',
]);

/**
 * Moves fork-local settings out of the client's unversioned `settings` blob. This
 * is called explicitly during app bootstrap: importing settings modules never
 * mutates storage. A newer store version is left untouched on downgrade.
 *
 * The migration itself cleans the legacy blob only after the versioned value
 * is durably stored. Later generic client settings writes still replace their
 * owned snapshot; blocked-storage recovery remains best effort.
 */
export const migratePrefetchSettingsStorage = (
  storage: Storage | undefined = getSafeLocalStorage()
): boolean => {
  if (!storage) return false;

  if (!savePrefetchSettings(loadPrefetchSettings(storage), storage)) return false;

  const legacyRaw = getStorageItemSafe(storage, LEGACY_SETTINGS_STORAGE_KEY);
  const legacy = parseRecord(legacyRaw);
  if (!legacy || !Object.keys(legacy).some((key) => LEGACY_MINDROOM_KEYS.has(key))) return true;

  const cleaned = Object.fromEntries(
    Object.entries(legacy).filter(([key]) => !LEGACY_MINDROOM_KEYS.has(key))
  );
  setStorageItemSafe(storage, LEGACY_SETTINGS_STORAGE_KEY, JSON.stringify(cleaned));
  return true;
};
