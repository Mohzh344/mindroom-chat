import type { MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { collectEventAttachments } from '../../matrix/protocol/eventAttachments';
import {
  getAttachmentDownloadMaxBytes,
  prefetchEventAttachments,
} from '../cache/attachmentRepository';
import { isCacheWritable } from '../cache/cacheHealth';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  clearRoomCachedContent,
  readRoomAttachmentStorage,
  setRoomAttachmentPinned,
  runCacheEvictionIfOverBudget,
  loadRoomTailDiscontinuity,
  loadCachedEventsAcrossRoomScopes,
  setEvictionDownloadingRoomIds,
  getCacheStoreByteBudget,
  readRoomTextBytes,
  readSessionTotalCachedBytes,
  readSessionCachedByteBreakdown,
  type CacheStoreWriteLease,
} from '../cache/db';
import { readRoomOfflineProgress, updateRoomOfflineProgress } from '../cache/db/cacheStoreMeta';
import { loadRoomOfflineEventBatch } from '../cache/db/cacheStoreEvents';
import { readRoomMissingAttachmentEventIds } from '../cache/db/cacheStoreAttachments';
import { persistRoomChunkWithPreferLive } from '../cache/eventRepository';
import { clearRoomThreadOpenSeedSnapshots } from '../cache/threadOpenSeedCache';
import { enqueueRoomDeepHistoryJob } from './deepHistoryJob';
import { createOfflineConnection, type OfflineConnection } from './offlineConnection';
import { CURRENT_ROOM_DEEP_HISTORY_TARGET, type PrefetchConfig } from './prefetchPolicy';
import type { BackfillScheduler } from './backfillScheduler';
import { createBackgroundPrefetchSweep } from './backgroundPrefetchSweep';
import { createBackgroundStorageGate } from './backgroundStorageGate';
import {
  isRoomEligibleForBackgroundPrefetch,
  readDirectRoomIds,
  ROOM_AUTO_PREFETCH_MAX_TEXT_BYTES,
} from './backgroundPrefetchPolicy';
import {
  createOfflineRoomRegistry,
  initialSnapshot,
  summarizeOfflineHistory,
  type OfflineRoomController,
  type OfflineRoomStatus,
  type RoomIntent,
} from './roomOfflineState';

export type {
  OfflineRoomController,
  OfflineRoomSnapshot,
  OfflineRoomStatus,
} from './roomOfflineState';

const recentLiveEvents = (room: Room) => room.getLiveTimeline?.()?.getEvents?.().slice(-200) ?? [];

const attachmentOptions = (intent: RoomIntent | undefined) => ({
  tier: intent?.explicit ? undefined : ('essential' as const),
  includeAllMedia: intent?.includeAllMedia,
});

const selectEligibleAttachmentEvents = (
  events: MatrixEvent[],
  intent: RoomIntent | undefined
): MatrixEvent[] => {
  if (!events.length) return [];
  const owners = new Map(collectEventAttachments(events).map((owner) => [owner.eventId, owner]));
  const essential = (event: MatrixEvent) =>
    owners.get(event.getId()!)?.attachments.some((item) => item.essential);
  const options = attachmentOptions(intent);
  return events
    .filter((event) =>
      owners
        .get(event.getId()!)
        ?.attachments.some(
          (attachment) => getAttachmentDownloadMaxBytes(attachment, options) !== false
        )
    )
    .sort((a, b) => Number(essential(b)) - Number(essential(a)));
};

export const createRoomOfflineController = ({
  mx,
  sessionId,
  scheduler,
  connection = createOfflineConnection(),
  getPrefetchConfig,
  isLive = () => true,
  onChanged,
  onPolicyChange,
}: {
  mx: MatrixClient;
  sessionId: string;
  scheduler: BackfillScheduler;
  connection?: OfflineConnection;
  getPrefetchConfig: () => PrefetchConfig;
  isLive?: () => boolean;
  onChanged: (roomId: string, events?: readonly MatrixEvent[]) => void;
  onPolicyChange?: () => void;
}) => {
  const { rooms, state, publish, subscribe, isObserved } = createOfflineRoomRegistry();
  let focused: string | undefined;
  let started = false;
  let unsubscribe: (() => void) | undefined;
  // Eviction frees whole unprotected rooms; a requested download must not be one.
  const protectDownloads = () =>
    setEvictionDownloadingRoomIds(
      sessionId,
      [...rooms].filter(([, intent]) => intent.explicit).map(([roomId]) => roomId)
    );
  const isForegroundRoom = (roomId: string) =>
    focused === roomId || rooms.get(roomId)?.explicit === true;
  const eligible = (roomId: string) => {
    if (rooms.get(roomId)?.canceled) return false;
    if (isForegroundRoom(roomId)) return true;
    const scope = getPrefetchConfig().scope;
    return (
      scope === 'all-rooms' ||
      (scope === 'private-and-agent-rooms' &&
        connection.getSnapshot().unmetered &&
        isRoomEligibleForBackgroundPrefetch(mx.getRoom(roomId), scope, readDirectRoomIds(mx)))
    );
  };
  const pauseReason = (roomId: string, checkAllowance = true): OfflineRoomStatus | undefined => {
    const intent = rooms.get(roomId);
    if (!started || !eligible(roomId)) return 'idle';
    if (globalThis.document?.hidden || globalThis.document?.visibilityState === 'hidden')
      return 'hidden';
    if (!connection.getSnapshot().connected) return 'offline';
    if (!isCacheWritable()) return 'read-only';
    if (checkAllowance && !intent?.explicit && (intent?.used ?? 0) >= historyBudget())
      return 'limited';
    return undefined;
  };
  const historyBudget = () =>
    connection.getSnapshot().unmetered ? CURRENT_ROOM_DEEP_HISTORY_TARGET : 200;
  // Focused history and limited-sync gaps share a per-visit allowance.
  const allowance = (roomId: string) => {
    if (pauseReason(roomId)) return 0;
    const intent = state(roomId);
    return intent.explicit
      ? 200
      : Math.max(0, Math.min(200, historyBudget() - intent.used - intent.reserved));
  };
  const reservePage = (roomId: string) => {
    const limit = allowance(roomId);
    if (!limit) return undefined;
    const intent = state(roomId);
    const visit = intent.visit;
    const lease = captureCacheStoreWriteLease(sessionId, roomId);
    intent.reserved += limit;
    return {
      limit,
      settle: (count: number) => {
        if (intent.visit !== visit) return;
        intent.reserved -= limit;
        if (isCacheStoreWriteLeaseCurrent(lease)) intent.used += count;
      },
    };
  };
  const refresh = async (
    roomId: string,
    lease = captureCacheStoreWriteLease(sessionId, roomId)
  ) => {
    try {
      const [progress, attachments, gap] = await Promise.all([
        readProgress(roomId),
        readRoomAttachmentStorage(sessionId, roomId),
        loadRoomTailDiscontinuity(sessionId, roomId),
      ]);
      if (!isCacheStoreWriteLeaseCurrent(lease)) return;
      publish(roomId, {
        ...attachments,
        loaded: true,
        ...summarizeOfflineHistory(progress, !!gap),
      });
    } catch {
      if (isCacheStoreWriteLeaseCurrent(lease))
        publish(roomId, { loaded: true, storageAvailable: false, status: 'unavailable' });
    }
  };
  const bodyBatch = async (
    roomId: string,
    events: MatrixEvent[],
    lease: CacheStoreWriteLease,
    { live = false, onSpace }: { live?: boolean; onSpace?: (roomId: string) => void } = {}
  ) => {
    const intent = state(roomId);
    const current = () => !pauseReason(roomId, false) && isCacheStoreWriteLeaseCurrent(lease);
    if (!events.length || !current()) return;
    const priority = live && isForegroundRoom(roomId) ? 1 : 4;
    const canSave = async () =>
      (!live ||
        isForegroundRoom(roomId) ||
        (await readRoomTextBytes(sessionId, roomId)) < ROOM_AUTO_PREFETCH_MAX_TEXT_BYTES) &&
      admitRoomWrite(roomId, lease, onSpace);
    const ordered = selectEligibleAttachmentEvents(events, intent);
    if (!ordered.length) return;
    for (const event of ordered) {
      if (!current()) return;
      let admitted = true;
      // A newer live revision cannot join the older revision's in-flight download.
      if (live) scheduler.abort(roomId, event.getId(), 'room-attachments');
      await scheduler
        .enqueue({
          roomId,
          threadId: live ? event.getId() : undefined,
          kind: 'room-attachments',
          priority,
          execute: async (signal) => {
            if (!current()) return;
            await prefetchEventAttachments(mx, [event], {
              ...attachmentOptions(intent),
              signal,
              writeLease: lease,
              skipEvictionCheck: !isForegroundRoom(roomId),
              onDownloaded: (bytes) => storageGate.noteWrittenBytes(bytes),
              canDownload: async () => {
                admitted = await canSave();
                return admitted && current();
              },
            });
          },
        })
        .catch((error: unknown) => {
          if (!live || !(error instanceof Error) || error.name !== 'AbortError') throw error;
        });
      if (!admitted) return false;
    }
    return true;
  };
  const publishSpace = (roomId: string) => publish(roomId, { status: 'space' });
  const canSavePage = async (
    roomId: string,
    lease = captureCacheStoreWriteLease(sessionId, roomId),
    onSpace = publishSpace
  ) => {
    const pressure = (await runCacheEvictionIfOverBudget(sessionId)).underPressure;
    if (!isCacheStoreWriteLeaseCurrent(lease)) return false;
    if (pressure) onSpace(roomId);
    return !pressure;
  };
  const readProgress = (roomId: string) => readRoomOfflineProgress(sessionId, roomId);
  const missingAttachmentIds = (roomId: string) =>
    readRoomMissingAttachmentEventIds(sessionId, roomId);
  const saveRecent = async (
    room: Room,
    recent: MatrixEvent[],
    lease: CacheStoreWriteLease,
    skipEvictionCheck = false
  ) =>
    persistRoomChunkWithPreferLive({
      mx,
      sessionId,
      room,
      chunk: recent.map((event) => event.event),
      mappedEvents: recent,
      roomTailLoaded: !(await loadRoomTailDiscontinuity(sessionId, room.roomId)),
      writeLease: lease,
      skipEvictionCheck,
    });
  const storageGate = createBackgroundStorageGate({
    readTotalBytes: () => readSessionTotalCachedBytes(sessionId),
    getBudget: getCacheStoreByteBudget,
  });
  const admitRoomWrite = async (
    roomId: string,
    lease?: CacheStoreWriteLease,
    onSpace = publishSpace
  ) => {
    if (pauseReason(roomId, false)) return false;
    if (isForegroundRoom(roomId)) return canSavePage(roomId, lease, onSpace);
    const admitted = await storageGate.canContinue();
    if (!admitted && isObserved(roomId)) onSpace(roomId);
    return admitted && !pauseReason(roomId, false);
  };
  const hasActiveForegroundOfflineWork = () =>
    [...rooms].some(([id, intent]) => intent.running && !intent.canceled && isForegroundRoom(id));
  const background = createBackgroundPrefetchSweep({
    mx,
    scheduler,
    connection,
    isRunning: () => started && isLive(),
    hasActiveForegroundOfflineWork,
    getScope: () => getPrefetchConfig().scope,
    getFocusedRoom: () => focused,
    isExcluded: (id) => !!(rooms.get(id)?.canceled || rooms.get(id)?.explicit),
    storageGate,
    readProgress,
    readTextBytes: (id) => readRoomTextBytes(sessionId, id),
    warmTimeline: async (room) => {
      const lease = captureCacheStoreWriteLease(sessionId, room.roomId);
      const recent = recentLiveEvents(room);
      return recent.length ? ((await saveRecent(room, recent, lease, true))?.events ?? []) : [];
    },
    fetchPage: async (room, canRun, admitPage) => {
      const roomId = room.roomId;
      const lease = captureCacheStoreWriteLease(sessionId, roomId);
      const page = await enqueueRoomDeepHistoryJob({
        mx,
        sessionId,
        scheduler,
        roomId,
        writeLease: lease,
        canRun,
        admitPage,
        reservePage: () => ({ limit: 200, settle: () => undefined }),
        skipEvictionCheck: true,
        markOpened: false,
      });
      if (page) {
        if (isObserved(roomId)) await refresh(roomId, lease);
        if (isCacheStoreWriteLeaseCurrent(lease)) onChanged(roomId, page.events);
      }
      return page?.events;
    },
    readMissingEventIds: (id, tier) =>
      readRoomMissingAttachmentEventIds(sessionId, id, tier === 'essential'),
    readEvents: (id, ids) => loadCachedEventsAcrossRoomScopes(sessionId, id, ids),
    attachmentWriter: (roomId) => {
      const writeLease = captureCacheStoreWriteLease(sessionId, roomId);
      return async (events, options) => {
        await prefetchEventAttachments(mx, events, { ...options, writeLease });
        if (isObserved(roomId)) await refresh(roomId, writeLease);
      };
    },
  });
  const loadPendingRetryBatch = async (
    roomId: string,
    ids: string[],
    after: string | undefined
  ) => {
    const next = ids.filter((id) => !after || id > after).slice(0, 200);
    const roomScopeIds = new Set<string>();
    const loaded = await loadCachedEventsAcrossRoomScopes(sessionId, roomId, next, roomScopeIds);
    return {
      events: next.map((id) => loaded.get(id)).filter((event) => event !== undefined),
      roomScopeIds,
      nextEventId: ids.some((id) => id > (next.at(-1) ?? after ?? '')) ? next.at(-1) : undefined,
    };
  };
  const run = async (roomId: string): Promise<void> => {
    const intent = state(roomId);
    if (intent.running) {
      intent.dirty = true;
      return;
    }
    intent.running = true;
    intent.dirty = false;
    const lease = captureCacheStoreWriteLease(sessionId, roomId);
    const current = () =>
      started &&
      isCacheStoreWriteLeaseCurrent(lease) &&
      !intent.canceled &&
      isForegroundRoom(roomId);
    const pause = (checkAllowance?: boolean) => pauseReason(roomId, checkAllowance);
    const update = (patch: Parameters<typeof updateRoomOfflineProgress>[2]) =>
      updateRoomOfflineProgress(sessionId, roomId, patch, lease);
    let terminalStatus: OfflineRoomStatus | undefined;
    const onSpace = () => {
      terminalStatus = 'space';
    };
    try {
      await refresh(roomId, lease);
      if (!current() || !intent.snapshot.storageAvailable) return;
      const room = mx.getRoom(roomId);
      if (!room) return;
      const reason = pause();
      if (reason) {
        terminalStatus = reason;
        return;
      }
      // Eviction clears the progress too; a previously warmed room can come back empty.
      const evictedSinceWarm = !intent.snapshot.opened;
      if (!(await update({ opened: true }))) {
        terminalStatus = isCacheWritable() ? 'error' : 'read-only';
        return;
      }
      publish(roomId, { status: 'saving' });
      const recent = recentLiveEvents(room);
      if ((!intent.warmed || evictedSinceWarm) && recent.length) {
        const saved = await saveRecent(room, recent, lease);
        if (saved && (await bodyBatch(roomId, saved.events, lease, { onSpace })) === false) {
          await refresh(roomId, lease);
          return;
        }
      }
      intent.warmed = true;

      // Explicit downloads also repair old retained data skipped by automatic continuation.
      const progress = await readProgress(roomId);
      let after = intent.explicit ? undefined : (progress.retryAfterEventId ?? undefined);
      const pendingIds = intent.explicit
        ? []
        : [
            ...new Set([
              ...(await missingAttachmentIds(roomId)),
              ...(progress.undecryptedEventIds ?? []),
              ...Object.keys(progress.unresolvedRelations ?? {}),
            ]),
          ].sort();
      intent.fullScanPending = false;
      let retried = 0;
      do {
        if (!current() || pause()) break;
        const batch = intent.explicit
          ? await loadRoomOfflineEventBatch(sessionId, roomId, after)
          : await loadPendingRetryBatch(roomId, pendingIds, after);
        const saved = await persistRoomChunkWithPreferLive({
          mx,
          sessionId,
          room,
          chunk: batch.events,
          roomScopeEventIds: batch.roomScopeIds,
          roomTailLoaded: false,
          writeLease: lease,
        });
        if (saved && (await bodyBatch(roomId, saved.events, lease, { onSpace })) === false) {
          await refresh(roomId, lease);
          return;
        }
        if (!current() || pause(false)) return;
        after = batch.nextEventId;
        if (!(await update({ retryAfterEventId: after ?? null })) || intent.fullScanPending) return;
        retried += batch.events.length;
      } while (after && (intent.explicit || retried < historyBudget()));

      while (current() && !pause()) {
        if (!(await canSavePage(roomId, lease, onSpace))) return;
        const page = await enqueueRoomDeepHistoryJob({
          mx,
          sessionId,
          scheduler,
          roomId,
          writeLease: lease,
          reservePage,
          canRun: () => current() && !pause(),
        });
        if (!current()) return;
        if (!page) {
          // A gap page can hold the allowance; keep the active status until it settles.
          await Promise.allSettled(
            scheduler
              .pendingJobs()
              .filter((job) => job.roomId === roomId && job.kind === 'gap-fill')
              .map((job) => job.promise)
          );
          if (current()) terminalStatus = pause() ?? 'idle';
          return;
        }
        const bodiesAdmitted = await bodyBatch(roomId, page.events, lease, { onSpace });
        await refresh(roomId, lease);
        if (isCacheStoreWriteLeaseCurrent(lease)) onChanged(roomId, page.events);
        if (bodiesAdmitted === false || intent.fullScanPending) return;
        if (page.exhausted) {
          if (!(await canSavePage(roomId, lease, onSpace)) || !current() || intent.fullScanPending)
            return;
          intent.explicit = intent.explicit && intent.snapshot.hasGap;
          protectDownloads();
          terminalStatus = 'ready';
          return;
        }
      }
      if (current()) terminalStatus = pause() ?? 'idle';
    } catch (error) {
      if (current())
        terminalStatus =
          pause() ?? (error instanceof Error && error.name === 'AbortError' ? 'idle' : 'error');
    } finally {
      // Discovery checks the running intent synchronously when it receives a terminal status.
      intent.running = false;
      if (intent.dirty && current() && !pause()) void run(roomId);
      else if (terminalStatus || intent.snapshot.status === 'saving')
        publish(roomId, { status: terminalStatus ?? pause() ?? 'idle' });
      background.kick();
    }
  };
  const abortOfflineJobs = (roomId: string, all = false) => {
    for (const job of scheduler.pendingJobs()) {
      if (
        job.roomId === roomId &&
        (all || ['room-deep-history', 'room-attachments', 'gap-fill'].includes(job.kind))
      )
        scheduler.abort(roomId, job.threadId, job.kind);
    }
  };
  const recheck = () => {
    rooms.forEach((intent, roomId) => {
      const pause = pauseReason(roomId);
      if (pause) {
        abortOfflineJobs(roomId);
        publish(roomId, { status: pause });
      } else if (roomId === focused || intent.explicit) void run(roomId);
    });
    onPolicyChange?.();
    background.kick();
  };
  const recheckPolicy = () => {
    background.resetSweepRetries();
    recheck();
  };
  const abortRoomBackfill = (roomId: string) => {
    scheduler.abort(roomId, undefined, 'room-deep-history');
    scheduler.abort(roomId, undefined, 'room-attachments');
  };
  const controller: OfflineRoomController = {
    readStorageStatus: async () => {
      const [breakdown, budget] = await Promise.all([
        readSessionCachedByteBreakdown(sessionId).catch(() => null),
        storageGate.readStatus(),
      ]);
      const { scope } = getPrefetchConfig();
      let eligibleRooms = 0;
      let cachedRooms = 0;
      if (breakdown && scope !== 'current-room-only') {
        const directIds = readDirectRoomIds(mx);
        // Scope coverage includes focused and explicitly saved rooms, not just sweep candidates.
        for (const room of mx.getRooms?.() ?? []) {
          if (!isRoomEligibleForBackgroundPrefetch(room, scope, directIds)) continue;
          eligibleRooms += 1;
          if (breakdown.cachedRoomIds.has(room.roomId)) cachedRooms += 1;
        }
      }
      return {
        available: breakdown !== null,
        writable: isCacheWritable(),
        textBytes: breakdown?.textBytes ?? 0,
        mediaBytes: breakdown?.mediaBytes ?? 0,
        configuredBudgetBytes: budget.configuredBudget,
        effectiveBudgetBytes: budget.effectiveBudget,
        quotaCapped: budget.quotaCapped,
        scope,
        live: started && isLive(),
        ...connection.getSnapshot(),
        storagePaused: budget.paused,
        foregroundActive: hasActiveForegroundOfflineWork(),
        phase: background.getPhase(),
        cachedRooms,
        eligibleRooms,
      };
    },
    isHistoryDownloadActive: (roomId) =>
      rooms.get(roomId)?.running === true && isForegroundRoom(roomId) && !pauseReason(roomId),
    getSnapshot: (roomId) => state(roomId).snapshot,
    subscribe: (roomId, listener) => {
      const unsubscribeRoom = subscribe(roomId, listener);
      void refresh(roomId).catch(() => undefined);
      return unsubscribeRoom;
    },
    download: (roomId, options) => {
      const intent = state(roomId);
      if (!intent.running && !intent.explicit && focused !== roomId) abortRoomBackfill(roomId);
      intent.explicit = true;
      intent.fullScanPending = true;
      intent.canceled = false;
      intent.includeAllMedia = options?.includeAllMedia === true;
      protectDownloads();
      onPolicyChange?.();
      void run(roomId);
    },
    cancel: (roomId) => {
      const intent = state(roomId);
      intent.explicit = false;
      intent.fullScanPending = false;
      intent.canceled = true;
      intent.dirty = false;
      protectDownloads();
      abortOfflineJobs(roomId);
      publish(roomId, { status: 'idle' });
    },
    setPinned: async (roomId, pinned) => {
      await setRoomAttachmentPinned(sessionId, roomId, pinned);
      await refresh(roomId);
    },
    clear: async (roomId) => {
      controller.cancel(roomId);
      state(roomId).warmed = false;
      abortOfflineJobs(roomId, true);
      await clearRoomCachedContent(sessionId, roomId);
      const room = mx.getRoom(roomId);
      if (room) clearRoomThreadOpenSeedSnapshots(room);
      publish(roomId, {
        ...initialSnapshot(),
        loaded: true,
        storageAvailable: state(roomId).snapshot.storageAvailable,
        status: isCacheWritable() ? 'idle' : 'read-only',
      });
      onChanged(roomId);
      background.resetSweepRetries();
      onPolicyChange?.();
      background.kick();
    },
  };
  return {
    controller,
    allowance,
    canSavePage,
    canSaveForGapFill: admitRoomWrite,
    isForegroundRoom,
    reservePage,
    recheck,
    recheckPolicy,
    setActiveSpace: background.setActiveSpace,
    focus: (roomId: string) => {
      if (focused === roomId) return;
      const previous = focused;
      focused = roomId;
      const intent = state(roomId);
      if (!intent.running && !intent.explicit) abortRoomBackfill(roomId);
      intent.used = 0;
      intent.reserved = 0;
      intent.visit += 1;
      if (previous && !state(previous).explicit) abortRoomBackfill(previous);
      void run(roomId);
    },
    blur: (roomId: string) => {
      if (focused === roomId) {
        focused = undefined;
        recheck();
      }
    },
    observe: async (
      events: MatrixEvent[],
      roomId: string,
      lease = captureCacheStoreWriteLease(sessionId, roomId)
    ): Promise<void> => {
      try {
        const current = () =>
          started && isCacheStoreWriteLeaseCurrent(lease) && !rooms.get(roomId)?.canceled;
        if (!current()) return;
        background.observeLiveImages(roomId, events);
        if (
          !isObserved(roomId) &&
          (pauseReason(roomId, false) ||
            !selectEligibleAttachmentEvents(events, rooms.get(roomId)).length)
        )
          return;
        const { opened, exhausted, savedEvents } = await readProgress(roomId);
        const warmed =
          opened === true ||
          (connection.getSnapshot().unmetered && ((savedEvents ?? 0) > 0 || exhausted === true));
        if (!warmed || !current()) return;
        await bodyBatch(roomId, events, lease, { live: true });
        if (isObserved(roomId)) await refresh(roomId, lease);
      } catch {
        // Attachment warming must not interrupt live sync.
      }
    },
    start: () => {
      started = true;
      protectDownloads();
      unsubscribe = connection.subscribe(recheckPolicy);
      background.kick();
      void globalThis.navigator?.storage?.persist?.().catch(() => undefined);
    },
    stop: () => {
      started = false;
      background.stop();
      setEvictionDownloadingRoomIds(sessionId, []);
      unsubscribe?.();
      unsubscribe = undefined;
    },
  };
};
