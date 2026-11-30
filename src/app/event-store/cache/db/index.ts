import { resetCacheStoreForTesting as resetDbForTesting } from './cacheStoreDb';
import { resetThreadRootReadsForTesting } from './cacheStoreEvents';

export const resetCacheStoreForTesting = (): void => {
  resetDbForTesting();
  resetThreadRootReadsForTesting();
};

export {
  ATTACHMENTS_STORE,
  ATTACHMENT_REFERENCES_STORE,
  ATTACHMENT_REFERENCES_BY_ROOM_INDEX,
  ATTACHMENT_REFERENCES_BY_ATTACHMENT_INDEX,
  MINDROOM_CACHE_DB_BASE_NAME,
  CACHE_STORE_DB_VERSION,
  CACHE_BYTE_BUDGET_BYTES,
  CACHE_BYTE_BUDGET_PRESETS,
  type CacheByteBudgetPreset,
  sanitizeCacheStoreByteBudget,
  getCacheStoreByteBudget,
  setConfiguredCacheStoreByteBudget,
  __setCacheStoreByteBudgetForTests,
  buildEventCacheKey,
  buildMetaKey,
  estimateRawEventBytes,
  EVENTS_STORE,
  META_STORE,
  ROOM_LEDGER_STORE,
  THREAD_SUMMARIES_STORE,
  EVENTS_BY_SCOPE_TS_INDEX,
  THREAD_SUMMARIES_BY_ROOM_INDEX,
  LEGACY_WIPE_MARKER_META_KEY,
  type CachedEventRecord,
  type CachedAttachmentRecord,
  type CachedAttachmentReferenceRecord,
  type CachedMetaRecord,
  type CachedRoomLedgerRecord,
} from './cacheStoreSchema';

export {
  captureCacheStoreWriteLease,
  getCacheStoreDbName,
  deleteCacheStoreDb,
  openCacheStore,
  revokeAllCacheStoreWrites,
  revokeCacheStoreWrites,
  revokeRoomCacheStoreWrites,
  isCacheStoreWriteLeaseCurrent,
  type CacheStoreWriteLease,
} from './cacheStoreDb';

export {
  getCachedAttachmentMetadata,
  loadCachedAttachment,
  putCachedAttachment,
  readRoomAttachmentStorage,
  setRoomAttachmentPinned,
  type CacheAttachmentWriteOptions,
  type CacheAttachmentWriteStatus,
  type CachedAttachmentMetadata,
} from './cacheStoreAttachments';

export {
  filterPageableCachedThreadEvents,
  getRoomCursorAnchor,
  getThreadCursorAnchor,
  mergeThreadCacheFlag,
  normalizeCachedRoomEvents,
  normalizeCachedThreadEvents,
  type CachedRoomEvent,
  type CachedThreadEvent,
} from './cacheStoreNormalize';

export {
  deleteRoomEventsFromCache,
  deleteThreadEventFromCacheByEventId,
  deleteThreadEventsFromCache,
  loadCachedRoomEvent,
  loadCachedEventsAcrossRoomScopes,
  loadCachedRoomEventsBefore,
  loadCachedRoomPaginationToken,
  loadCachedThreadEvent,
  loadCachedThreadRootsByIds,
  loadCachedThreadRootsForRoom,
  type CachedThreadRoot,
  loadCachedThreadEventsBefore,
  loadLatestCachedRoomEvents,
  loadLatestCachedThreadEvents,
  loadLatestCachedThreadEventsBatch,
  noteRoomOpened,
  noteThreadOpened,
  saveRoomEventsToCache,
  saveRoomEventsToCacheCommitted,
  saveRoomChunkToCacheCommitted,
  saveThreadEventsToCache,
  saveThreadEventsToCacheCommitted,
  type CachedRoomEventPage,
  type CachedThreadEventPage,
} from './cacheStoreEvents';

export { readLedgerSnapshot, readRoomTextBytes } from './cacheStoreLedger';
export {
  readCachedByteBreakdown,
  readSessionCachedByteBreakdown,
  readSessionTotalCachedBytes,
  type CachedByteBreakdown,
} from './cacheStoreAttachmentBytes';

export {
  runCacheEvictionIfOverBudget,
  clearRoomCachedContent,
  maybeScheduleEvictionCheck,
  setEvictionProtectedRoomIds,
  getEvictionProtectedRoomIds,
  setEvictionDownloadingRoomIds,
  __resetEvictionForTests,
} from './cacheEviction';

export { EVICTION_TARGET_UTILIZATION, EVICTION_RECENT_OPEN_WINDOW_MS } from './cacheStoreSchema';

export {
  loadCachedThreadSummaries,
  saveCachedThreadSummaries,
  saveCachedThreadSummary,
} from './cacheStoreEncryptedRooms';

export {
  cachedHistoryJoinsBefore,
  hasUnsavedRoomCacheGap,
  holdUnsavedRoomCacheGap,
  loadRoomCacheGap,
  whenRoomCacheGapsSaved,
  type RoomCacheGap,
} from './cacheStoreGap';

export {
  markRoomTailDiscontinuity,
  checkpointRoomTailDiscontinuity,
  clearRoomTailDiscontinuity,
  getTailDiscontinuityGeneration,
  loadRoomTailDiscontinuities,
  loadRoomTailDiscontinuity,
} from './cacheStoreDiscontinuity';

export {
  beginThreadReconcileContinuation,
  checkpointThreadReconcileContinuation,
  clearThreadReconcileContinuation,
  loadThreadReconcileContinuation,
  restartThreadReconcileContinuationFromHead,
  type ThreadReconcileContinuation,
} from './cacheStoreReconcileContinuation';

export {
  LEGACY_MINDROOM_ROOM_EVENT_CACHE_DB_NAME,
  LEGACY_MINDROOM_THREAD_EVENT_CACHE_DB_NAME,
  LEGACY_MINDROOM_THREAD_SUMMARY_CACHE_DB_NAME,
  getLegacyRoomEventCacheDbName,
  getLegacyThreadEventCacheDbName,
  getLegacyThreadSummaryCacheDbName,
  getLegacySessionScopedCacheDbNames,
} from './legacyCacheDbNames';
