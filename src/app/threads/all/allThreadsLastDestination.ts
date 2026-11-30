import { atom } from 'jotai';
import { isRecord } from '../../lib/isRecord';
import { isRoomId } from '../../lib/matrixIds';
import {
  atomWithLocalStorage,
  getLocalStorageItem,
  setLocalStorageItem,
} from '../../lib/state/atomWithLocalStorage';
import { createUserScopedAtomRegistry } from '../../lib/state/userScopedAtomRegistry';

// Logout imports this store from the initial bundle, independently of the All Threads UI.
export const ALL_THREADS_SCOPE_KEY = 'all-threads';

const storeKey = (userId: string): string => `allThreadsLastDestination:${userId}`;
const readLastDestinations = (key: string): Record<string, string> => {
  const stored = getLocalStorageItem<unknown>(key, null);
  if (!isRecord(stored)) return {};
  const destinations: Record<string, string> = {};
  for (const [scopeKey, roomId] of Object.entries(stored)) {
    if (
      (scopeKey === ALL_THREADS_SCOPE_KEY || isRoomId(scopeKey)) &&
      typeof roomId === 'string' &&
      isRoomId(roomId)
    ) {
      destinations[scopeKey] = roomId;
    }
  }
  return destinations;
};

const registry = createUserScopedAtomRegistry({
  getStorageKey: storeKey,
  create: (userId) => {
    const saved = atomWithLocalStorage(storeKey(userId), readLastDestinations, setLocalStorageItem);
    return atom(
      (get) => get(saved),
      (get, set, { scopeKey, roomId }: { scopeKey: string; roomId: string }) => {
        set(saved, { ...get(saved), [scopeKey]: roomId });
      }
    );
  },
});

export const getAllThreadsLastDestinationAtom = registry.getOrCreate;
export const clearAllThreadsLastDestinationStore = registry.clear;
