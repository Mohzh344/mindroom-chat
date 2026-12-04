import { ClientEvent, Filter, MatrixClient } from 'matrix-js-sdk';
import { buildFeatureSupportMap, Feature, ServerSupport } from 'matrix-js-sdk/lib/feature';
import { recordSavedReplayFailure } from '../../diagnostics/deepTrace';
import { readCachedSpecVersions } from '../cachedSpecVersions';
import { keepUnthreadedReceiptEvents } from '../receiptReadTs';
import { getSafeLocalStorage, removeStorageItemSafe } from '../../lib/safeLocalStorage';
import { isClientClosed, onClientClose } from './closeClient';
import { dropRoomsForgottenElsewhere } from './roomsForgottenElsewhere';
import { keepBundledEditsInTheirRoom } from './bundledEditRoom';
import { keepNewerEditsOnMappedCopies } from './mappedCopyEdits';
import { keepRedactionsInSavedSync } from './savedSyncRedactions';
import { keepThreadReplyCounts } from './threadReplyCounts';
import { relistThreadsAfterGaps } from './threadListGaps';
import { keepUnopenedThreadEditsShown } from './unopenedThreadEdits';
import { keepEncryptedRoomCounts } from './encryptedRoomCounts';
import { keepSyncedEdits } from './syncedEdits';
import { emptySupersededJobsState } from './supersededJobsState';
import { keepUnsentMessages } from './unsentMessages';
import { recordRecentLiveEvents } from './recentLiveEvents';

// How the client syncs. The startup orchestrator (src/app/account/lifecycle/initMatrix.ts) creates
// the client and its stores; the app shell (src/app/shell/ClientRoot.tsx) then calls `startClient`
// here. This module imports neither.

/** Timeline events per room in a /sync response: enough for previews and the first screen. */
export const STARTUP_SYNC_TIMELINE_LIMIT = 20;

/**
 * Timeline events per room the IndexedDB sync store (`web-sync-store`) keeps between sessions.
 * Deep room and thread history is persisted on disk in `mindroom-cache`, so `web-sync-store` only
 * needs recent startup events. Keeping `2 * STARTUP_SYNC_TIMELINE_LIMIT` (40) gives a full
 * 20-event sync page of headroom above a loaded 20-event room so `SyncAccumulator` does not
 * collapse 20 events down to 1 on the first incremental event.
 */
export const SYNC_ARCHIVE_TIMELINE_LIMIT = STARTUP_SYNC_TIMELINE_LIMIT * 2;

/** Room ephemeral events to receive: typing, receipts, MindRoom's reply, sub-agent and workflow frames. */
export const SYNC_EPHEMERAL_TYPES = [
  'm.typing',
  'm.receipt',
  'io.mindroom.live',
  'io.mindroom.subagents',
  'io.mindroom.workflow',
];

type ServerVersionsClient = MatrixClient & { serverVersionsPromise?: Promise<unknown> };

/**
 * Hands the SDK the `/versions` answer this account cached last time, so starting does not wait
 * for the request and works offline. The SDK asks the server again later on its own.
 */
const seedCachedServerVersions = async (mx: MatrixClient): Promise<void> => {
  const userId = mx.getUserId();
  const client = mx as ServerVersionsClient;
  if (!userId || client.serverVersionsPromise) return;
  const cached = readCachedSpecVersions(mx.baseUrl, userId);
  if (!cached) return;
  const versions = { versions: cached.versions, unstable_features: cached.unstable_features ?? {} };
  client.serverVersionsPromise = Promise.resolve(versions);
  mx.canSupport = await buildFeatureSupportMap(versions);
};

/** The sync filter: short timelines, lazy-loaded members, the ephemeral events above. */
export const buildSyncFilter = (mx: MatrixClient): Filter => {
  const filter = new Filter(mx.getUserId());
  filter.setDefinition({
    room: {
      timeline: { limit: STARTUP_SYNC_TIMELINE_LIMIT },
      state: { lazy_load_members: true },
      ephemeral: { types: SYNC_EPHEMERAL_TYPES },
    },
  });
  // Per-thread unread counts, unless the server says it cannot send them.
  if (mx.canSupport?.get(Feature.ThreadUnreadNotifications) !== ServerSupport.Unsupported) {
    filter.setUnreadThreadNotifications(true);
  }
  return filter;
};

/**
 * Forgets the IDs of an account's sync filters, which the SDK keeps in localStorage under the
 * account's Matrix ID, for when the account leaves this browser.
 */
export const clearSyncFilterIds = (userId: string): void => {
  const storage = getSafeLocalStorage();
  [`FILTER_SYNC_${userId}`, `FILTER_SYNC_${userId}_LEFT_ROOMS`].forEach((filterName) =>
    removeStorageItemSafe(storage, `mxjssdk_memory_filter_${filterName}`)
  );
};

const countedClients = new WeakSet<MatrixClient>();

/** Starts syncing: bounded timelines, lazy-loaded members, threads and live reply frames. */
export const startClient = async (
  mx: MatrixClient,
  isNavigationMotionActive?: () => boolean,
  isInteractionActive?: () => boolean
): Promise<void> => {
  await seedCachedServerVersions(mx);
  if (isClientClosed(mx)) return;
  // Before the saved sync is replayed, which brings thread roots together with their replies
  // and edits, bundled ones among them. Only an SDK client has rooms whose threads count replies
  // and hold edits. A deleted message is saved at once, so the next replay does not bring it back.
  // Messages the last page left unsent come back as Not sent rows once the rooms are known.
  if (mx instanceof MatrixClient && !countedClients.has(mx)) {
    countedClients.add(mx);
    keepBundledEditsInTheirRoom(mx);
    keepNewerEditsOnMappedCopies(mx);
    keepThreadReplyCounts(mx);
    keepUnopenedThreadEditsShown(mx);
    onClientClose(mx, relistThreadsAfterGaps(mx));
    // These saves listen to the page as well (it may be hidden while one waits), which would keep
    // a closed client in memory and save its store once more.
    onClientClose(mx, keepRedactionsInSavedSync(mx, isNavigationMotionActive, isInteractionActive));
    dropRoomsForgottenElsewhere(mx);
    keepSyncedEdits(mx);
    emptySupersededJobsState(mx);
    keepUnthreadedReceiptEvents(mx);
    keepEncryptedRoomCounts(mx);
    // Unsent messages listen for beforeunload on globalThis.
    onClientClose(mx, keepUnsentMessages(mx));
    // Before the first sync, whose rings may come before the pages that watch for them load.
    recordRecentLiveEvents(mx);
    // A saved sync whose replay threw shows in the next diagnostics export.
    mx.on(ClientEvent.SyncUnexpectedError, (error, fromCache) => {
      if (fromCache) recordSavedReplayFailure(error);
    });
  }
  await mx.startClient({
    threadSupport: true,
    lazyLoadMembers: true,
    initialSyncLimit: STARTUP_SYNC_TIMELINE_LIMIT,
    filter: buildSyncFilter(mx),
  });
};
