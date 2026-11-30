import type { IEvent, MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import {
  isBackgroundImageAttachment,
  type BackgroundAttachmentTier,
  collectEventAttachments,
} from '../../matrix/protocol/eventAttachments';
import type { PrefetchEventAttachmentsOptions } from '../cache/attachmentRepository';
import { isCacheWritable } from '../cache/cacheHealth';
import {
  createPreferLiveEventMapper,
  decryptWithoutCacheWriteThrough,
} from '../cache/eventRepository';
import type { BackfillScheduler } from './backfillScheduler';
import {
  isBackgroundInteractionBusy,
  waitForInteractionIdle,
} from '../../navigation/interactionIdle';
import {
  collectSpaceRoomIds,
  hasReachedRoomRunawayGuard,
  isRoomEligibleForBackgroundPrefetch,
  rankBackgroundPrefetchRooms,
  readDirectRoomIds,
  ROOM_AUTO_PREFETCH_MAX_TEXT_BYTES,
} from './backgroundPrefetchPolicy';
import type { OfflineConnection } from './offlineConnection';
import type { PrefetchScope } from './prefetchPolicy';

export type BackgroundPrefetchPhase = 'idle' | 'recent' | 'history' | 'attachments';

type Progress = { exhausted?: boolean; nextToken?: string | null; savedEvents?: number };
type Admit = () => Promise<boolean>;
type AttachmentBatchResult = 'done' | 'paused' | 'text-cap';
type AttachmentWriter = (
  events: MatrixEvent[],
  options: PrefetchEventAttachmentsOptions
) => Promise<void>;

export const createBackgroundPrefetchSweep = ({
  mx,
  scheduler,
  connection,
  isRunning,
  hasActiveForegroundOfflineWork,
  getScope,
  getFocusedRoom,
  isExcluded,
  storageGate,
  readProgress,
  readTextBytes,
  warmTimeline,
  fetchPage,
  readMissingEventIds,
  readEvents,
  attachmentWriter,
}: {
  mx: MatrixClient;
  scheduler: BackfillScheduler;
  connection: OfflineConnection;
  isRunning: () => boolean;
  hasActiveForegroundOfflineWork: () => boolean;
  getScope: () => PrefetchScope;
  getFocusedRoom: () => string | undefined;
  isExcluded: (roomId: string) => boolean;
  storageGate: {
    canContinue: Admit;
    hasCachedHeadroom?: () => boolean;
    noteWrittenBytes?: (bytes: number) => void;
  };
  readProgress: (roomId: string) => Promise<Progress>;
  readTextBytes: (roomId: string) => Promise<number>;
  warmTimeline: (room: Room) => Promise<MatrixEvent[]>;
  fetchPage: (
    room: Room,
    current: () => boolean,
    admit: Admit
  ) => Promise<MatrixEvent[] | undefined>;
  readMissingEventIds: (roomId: string, tier: BackgroundAttachmentTier) => Promise<string[]>;
  readEvents: (roomId: string, ids: string[]) => Promise<Map<string, Partial<IEvent>>>;
  attachmentWriter: (roomId: string) => AttachmentWriter;
}) => {
  const failed = new Set<string>();
  const visitedThisRound = new Set<string>();
  const attempted: Record<BackgroundAttachmentTier, Map<string, Set<string>>> = {
    essential: new Map(),
    images: new Map(),
  };
  let activeSpaceId: string | undefined;
  let pendingBodies: { room: Room; events: MatrixEvent[] } | undefined;
  let active: AbortController | undefined;
  let requested = false;
  let phase: BackgroundPrefetchPhase = 'idle';

  const roomAllowed = (room: Room, includeFocused: boolean, directIds = readDirectRoomIds(mx)) =>
    !isExcluded(room.roomId) &&
    !failed.has(room.roomId) &&
    (getFocusedRoom() === room.roomId
      ? includeFocused && isRoomEligibleForBackgroundPrefetch(room, 'all-rooms', directIds)
      : isRoomEligibleForBackgroundPrefetch(room, getScope(), directIds));

  const canWork = (signal: AbortSignal) => {
    const { connected, unmetered } = connection.getSnapshot();
    return (
      !signal.aborted &&
      isRunning() &&
      !globalThis.document?.hidden &&
      connected &&
      unmetered &&
      isCacheWritable()
    );
  };
  const isIdle = (signal: AbortSignal) =>
    canWork(signal) && !hasActiveForegroundOfflineWork() && !isBackgroundInteractionBusy();

  const loadEvents = async (room: Room, ids: string[]) => {
    const cached = await readEvents(room.roomId, ids);
    const map = createPreferLiveEventMapper(
      room,
      mx.getEventMapper({ decrypt: false, preventReEmit: true })
    );
    return Promise.all(
      [...cached.values()].map(async (raw) => {
        const event = map(raw);
        await decryptWithoutCacheWriteThrough(mx, event);
        const replacement = event.replacingEvent();
        if (replacement) await decryptWithoutCacheWriteThrough(mx, replacement);
        return event;
      })
    );
  };
  const saveAttachments = (
    room: Room,
    events: MatrixEvent[],
    tier: BackgroundAttachmentTier,
    admit: Admit,
    isRoomAllowed: () => boolean
  ): Promise<AttachmentBatchResult> => {
    if (!events.length) return Promise.resolve('done');
    const prefetch = attachmentWriter(room.roomId);
    return scheduler.enqueue({
      roomId: room.roomId,
      kind: 'room-attachments',
      priority: 4,
      execute: async (signal) => {
        if (!(await admit()) || signal.aborted) return 'paused';
        const essential = tier === 'essential';
        let estimatedRoomTextBytes: number | undefined;
        let result: AttachmentBatchResult = 'done';
        const canDownloadNow = () => isIdle(signal) && isRoomAllowed();
        await prefetch(events, {
          tier,
          skipEvictionCheck: true,
          signal,
          onDownloaded: (bytes) => {
            if (estimatedRoomTextBytes !== undefined) estimatedRoomTextBytes += bytes;
            storageGate.noteWrittenBytes?.(bytes);
          },
          canDownload: async () => {
            if (result !== 'done' || signal.aborted) return false;
            if (!canDownloadNow()) {
              result = 'paused';
              return false;
            }
            if (
              essential &&
              (estimatedRoomTextBytes === undefined ||
                estimatedRoomTextBytes >= ROOM_AUTO_PREFETCH_MAX_TEXT_BYTES)
            ) {
              // Seed once on demand, then recheck only if a shared blob may have tipped the estimate.
              estimatedRoomTextBytes = await readTextBytes(room.roomId);
              if (!canDownloadNow()) result = 'paused';
              else if (estimatedRoomTextBytes >= ROOM_AUTO_PREFETCH_MAX_TEXT_BYTES)
                result = 'text-cap';
              if (result !== 'done') return false;
            }
            if (storageGate.hasCachedHeadroom?.() || ((await admit()) && !signal.aborted))
              return true;
            result = 'paused';
            return false;
          },
        });
        return result;
      },
    });
  };

  const run = async (signal: AbortSignal) => {
    const hasSpace = async () =>
      isIdle(signal) && (await storageGate.canContinue()) && isIdle(signal);
    const admitWhile =
      (ok: () => boolean): Admit =>
      async () =>
        ok() && (await hasSpace()) && ok();
    const firstPageChecked = new Set<string>();
    const textComplete = new Set<string>();
    const checked: Record<BackgroundAttachmentTier, Set<string>> = {
      essential: new Set(),
      images: new Set(),
    };
    const attempt = async (room: Room, work: () => Promise<boolean>) => {
      try {
        return await work();
      } catch (error) {
        if (
          !(error instanceof Error && error.name === 'AbortError') &&
          canWork(signal) &&
          !isExcluded(room.roomId)
        )
          failed.add(room.roomId);
        if (pendingBodies?.room === room) pendingBodies = undefined;
        return true;
      }
    };
    const savePage = async (room: Room, first: boolean) => {
      const current = () => canWork(signal) && roomAllowed(room, false);
      const admit = admitWhile(current);
      if (!(await admit()) || signal.aborted) return;
      phase = first ? 'recent' : 'history';
      const recent = first ? await warmTimeline(room) : [];
      const events = await fetchPage(room, current, admit);
      if (events) {
        firstPageChecked.add(room.roomId);
        if (!first) visitedThisRound.add(room.roomId);
      }
      if (!signal.aborted && (recent.length || events?.length))
        pendingBodies = { room, events: [...recent, ...(events ?? [])] };
    };

    const scanMissing = async (rooms: Room[], tier: BackgroundAttachmentTier) => {
      const attempts = attempted[tier];
      for (const room of rooms) {
        if (signal.aborted) return false;
        if (checked[tier].has(room.roomId)) continue;
        phase = 'attachments';
        const advanced = await attempt(room, async () => {
          const attemptedIds = attempts.get(room.roomId) ?? new Set<string>();
          attempts.set(room.roomId, attemptedIds);
          const ids = (await readMissingEventIds(room.roomId, tier)).filter(
            (id) => !attemptedIds.has(id)
          );
          const ok = () => !signal.aborted && roomAllowed(room, true);
          const admit = admitWhile(ok);
          for (let offset = 0; offset < ids.length; offset += 50) {
            if (!(await admit())) return true;
            const batch = ids.slice(offset, offset + 50);
            const events = await loadEvents(room, batch);
            const result = await saveAttachments(room, events, tier, admit, ok);
            if (result === 'paused') return true;
            if (result === 'text-cap') break;
            batch.forEach((id) => attemptedIds.add(id));
          }
          checked[tier].add(room.roomId);
          return ids.length > 0;
        });
        if (advanced) return true;
      }
      return false;
    };

    while (canWork(signal) && !hasActiveForegroundOfflineWork()) {
      await waitForInteractionIdle(signal, isBackgroundInteractionBusy);
      if (!(await hasSpace())) {
        if (isBackgroundInteractionBusy()) continue;
        return;
      }
      if (signal.aborted) return;
      if (pendingBodies) {
        const { room, events } = pendingBodies;
        if (!roomAllowed(room, false)) {
          pendingBodies = undefined;
        } else {
          phase = 'attachments';
          await attempt(room, async () => {
            const ok = () => !signal.aborted && roomAllowed(room, false);
            const result = await saveAttachments(room, events, 'essential', admitWhile(ok), ok);
            if (result !== 'paused') pendingBodies = undefined;
            return result !== 'paused';
          });
          continue;
        }
      }

      const directIds = readDirectRoomIds(mx);
      const ranked = rankBackgroundPrefetchRooms(
        (mx.getRooms?.() ?? []).filter((room) => roomAllowed(room, true, directIds)),
        collectSpaceRoomIds(mx, activeSpaceId)
      );
      const textRooms = ranked.filter((room) => room.roomId !== getFocusedRoom());
      const needsFirst = textRooms.filter((room) => !firstPageChecked.has(room.roomId));
      let advanced = false;
      for (const room of needsFirst) {
        advanced = await attempt(room, async () => {
          const progress = await readProgress(room.roomId);
          if (progress.exhausted || progress.nextToken != null || (progress.savedEvents ?? 0) > 0) {
            firstPageChecked.add(room.roomId);
            return false;
          }
          await savePage(room, true);
          return true;
        });
        if (advanced) break;
      }
      if (advanced) continue;

      const needsText = textRooms.filter((room) => !textComplete.has(room.roomId));
      for (const room of needsText) {
        if (visitedThisRound.has(room.roomId)) continue;
        advanced = await attempt(room, async () => {
          const progress = await readProgress(room.roomId);
          if (
            progress.exhausted ||
            hasReachedRoomRunawayGuard(progress.savedEvents ?? 0, await readTextBytes(room.roomId))
          ) {
            textComplete.add(room.roomId);
            return false;
          }
          await savePage(room, false);
          return true;
        });
        if (advanced) break;
      }
      if (advanced) continue;
      if (needsText.some((room) => visitedThisRound.has(room.roomId))) {
        visitedThisRound.clear();
        continue;
      }

      // Retry durable bodies (including from previous sweeps) before downloading optional media.
      if ((await scanMissing(ranked, 'essential')) || (await scanMissing(ranked, 'images')))
        continue;
      return;
    }
  };

  const kick = () => {
    requested = true;
    if (active || !isRunning()) return;
    requested = false;
    const controller = new AbortController();
    active = controller;
    void Promise.resolve()
      .then(() => run(controller.signal))
      .catch(() => undefined)
      .finally(() => {
        phase = 'idle';
        active = undefined;
        if (requested) kick();
      });
  };
  return {
    getPhase: () => phase,
    kick,
    stop: () => {
      requested = false;
      active?.abort();
      phase = 'idle';
      pendingBodies = undefined;
      visitedThisRound.clear();
    },
    setActiveSpace: (spaceId: string | undefined) => {
      if (spaceId === activeSpaceId) return;
      activeSpaceId = spaceId;
      kick();
    },
    observeLiveImages: (roomId: string, events: MatrixEvent[]) => {
      const { connected, unmetered } = connection.getSnapshot();
      if (!isRunning() || !connected || !unmetered) return;
      const ids = collectEventAttachments(events)
        .filter((owner) => owner.attachments.some(isBackgroundImageAttachment))
        .map((owner) => owner.eventId);
      if (!ids.length) return;
      const room = mx.getRoom(roomId);
      if (!room || !roomAllowed(room, true)) return;
      // An in-flight scan must not mark the newer event revision as already attempted.
      const attemptedIds = attempted.images.get(roomId);
      if (attemptedIds) {
        const remaining = new Set(attemptedIds);
        ids.forEach((id) => remaining.delete(id));
        attempted.images.set(roomId, remaining);
      }
      kick();
    },
    resetSweepRetries: () => {
      attempted.essential.clear();
      attempted.images.clear();
      failed.clear();
    },
  };
};
