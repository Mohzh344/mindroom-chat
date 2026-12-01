import type { BackgroundPrefetchPhase } from './backgroundPrefetchSweep';
import type { PrefetchScope } from './prefetchPolicy';

export type AccountStorageStatus = {
  available: boolean;
  writable: boolean;
  textBytes: number;
  mediaBytes: number;
  configuredBudgetBytes: number;
  effectiveBudgetBytes: number;
  quotaCapped: boolean;
  scope: PrefetchScope;
  live: boolean;
  connected: boolean;
  unmetered: boolean;
  storagePaused: boolean;
  foregroundActive: boolean;
  phase: BackgroundPrefetchPhase;
  cachedRooms: number;
  eligibleRooms: number;
};

export type OfflineRoomStatus =
  | 'idle'
  | 'saving'
  | 'ready'
  | 'offline'
  | 'hidden'
  | 'space'
  | 'read-only'
  | 'limited'
  | 'error'
  | 'unavailable';
export type OfflineRoomController = {
  readStorageStatus(): Promise<AccountStorageStatus>;
  getSnapshot(roomId: string): OfflineRoomSnapshot;
  isHistoryDownloadActive(roomId: string): boolean;
  subscribe(roomId: string, listener: () => void): () => void;
  download(roomId: string, options?: { includeAllMedia?: boolean }): void;
  cancel(roomId: string): void;
  setPinned(roomId: string, pinned: boolean): Promise<void>;
  clear(roomId: string): Promise<void>;
};
export const initialSnapshot = () => ({
  status: 'idle' as OfflineRoomStatus,
  loaded: false,
  opened: false,
  storageAvailable: false,
  historyExhausted: false,
  historyComplete: false,
  hasGap: false,
  undecryptedEvents: 0,
  unresolvedRelations: 0,
  savedEvents: 0,
  bytes: 0,
  saved: 0,
  missing: 0,
  missingEssential: 0,
  pinned: false,
  downloading: false,
});
export type OfflineRoomSnapshot = ReturnType<typeof initialSnapshot>;

const initialRoomIntent = () => ({
  snapshot: initialSnapshot(),
  used: 0,
  reserved: 0,
  visit: 0,
  explicit: false,
  fullScanPending: false,
  includeAllMedia: false,
  canceled: false,
  running: false,
  warmed: false,
  dirty: false,
});

export type RoomIntent = ReturnType<typeof initialRoomIntent>;

export const createOfflineRoomRegistry = () => {
  const rooms = new Map<string, RoomIntent>();
  const listeners = new Map<string, Set<() => void>>();
  const state = (roomId: string) => {
    let intent = rooms.get(roomId);
    if (!intent) {
      intent = initialRoomIntent();
      rooms.set(roomId, intent);
    }
    return intent;
  };
  return {
    rooms,
    state,
    isObserved: (roomId: string) => listeners.has(roomId),
    publish: (roomId: string, patch: Partial<OfflineRoomSnapshot>) => {
      const intent = state(roomId);
      intent.snapshot = { ...intent.snapshot, ...patch, downloading: intent.explicit };
      listeners.get(roomId)?.forEach((notify) => notify());
    },
    subscribe: (roomId: string, listener: () => void) => {
      const subscriptions = listeners.get(roomId) ?? new Set();
      subscriptions.add(listener);
      listeners.set(roomId, subscriptions);
      return () => {
        subscriptions.delete(listener);
        if (!subscriptions.size) listeners.delete(roomId);
      };
    },
  };
};

export const summarizeOfflineHistory = (
  progress: {
    opened?: boolean;
    exhausted?: boolean;
    savedEvents?: number;
    undecryptedEventIds?: string[];
    unresolvedRelations?: Record<string, string>;
  },
  hasGap: boolean
) => ({
  opened: progress.opened === true,
  historyExhausted: progress.exhausted === true,
  historyComplete: progress.exhausted === true && !hasGap,
  hasGap,
  savedEvents: progress.savedEvents ?? 0,
  undecryptedEvents: progress.undecryptedEventIds?.length ?? 0,
  unresolvedRelations: Object.keys(progress.unresolvedRelations ?? {}).length,
});
