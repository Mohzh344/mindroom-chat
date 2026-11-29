import { useMemo, useRef } from 'react';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import {
  indexThreadTriggers,
  type ThreadTrigger,
} from '../../event-store/threads/threadTriggerIndex';
import { getCurrentThreadIgnoreEntry } from '../../event-store/threads/threadIgnoreLookup';
import { isRestingLater } from '../../event-store/threads/threadWorkflow';
import {
  applyThreadWorkflowOverlay,
  collectWorkflowWakeTimes,
} from '../../event-store/threads/threadWorkflowOverlay';
import type { ThreadRecord } from '../../event-store/threads/types';
import type { ThreadBackgroundState } from '../../matrix/protocol/threadBackgroundJobs';
import type { IgnoredThreadEntry } from '../../preferences/roamingIgnoredThreads';
import { useSnoozeNow } from '../tags/useSnoozeNow';
import { useWaitingThreadIds } from './useWaitingSignals';

const NO_CANDIDATES: readonly string[] = [];
const NO_WAKE_TIMES: readonly number[] = [];

type RecordMap = Map<string, ThreadRecord>;
const overlayMap = (
  records: RecordMap,
  overlay: (record: ThreadRecord, id: string) => ThreadRecord
): RecordMap => {
  let next = records;
  for (const [id, record] of records) {
    const overlaid = overlay(record, id);
    if (overlaid === record) continue;
    if (next === records) next = new Map(records);
    next.set(id, overlaid);
  }
  return next;
};

/** Keep live status out of the reusable room records (or shared cross-room index). */
export function useRoomWorkflowOverlay({
  room,
  mx,
  userId,
  records,
  compactRecords = records,
  triggers,
  roomIgnored,
  activeRunThreads,
  jobStates,
  refreshVersion,
  disabled = false,
}: {
  room: Room;
  mx: MatrixClient;
  userId: string | undefined;
  records: RecordMap;
  compactRecords?: RecordMap;
  triggers: readonly ThreadTrigger[];
  roomIgnored: Readonly<Record<string, IgnoredThreadEntry>>;
  activeRunThreads?: ReadonlySet<string>;
  jobStates?: ReadonlyMap<string, ThreadBackgroundState>;
  refreshVersion?: number;
  disabled?: boolean;
}) {
  const wakeTimes = useMemo(() => {
    if (disabled) return NO_WAKE_TIMES;
    const statuses = Array.from(records.values(), (record) => record.status);
    if (compactRecords !== records) {
      for (const record of compactRecords.values()) statuses.push(record.status);
    }
    return collectWorkflowWakeTimes(statuses, new Map([[room.roomId, triggers]]));
  }, [disabled, records, compactRecords, triggers, room.roomId]);
  const snoozeNow = useSnoozeNow(wakeTimes);

  // Weak keys retain unchanged overlays without retaining old record/history snapshots.
  const liveOverlays = useRef<WeakMap<ThreadRecord, ThreadRecord> | undefined>(undefined);
  const unpromoted = useMemo(() => {
    if (disabled) return { records, compactRecords, candidates: NO_CANDIDATES };
    // A concrete wake may appear in mutable SDK state before the preference patch arrives.
    void refreshVersion;
    const cache = (liveOverlays.current ??= new WeakMap());
    const triggerStates = indexThreadTriggers(triggers, room.roomId, snoozeNow);
    const candidates = new Set<string>();
    const overlay = (record: ThreadRecord, id: string) => {
      const next = applyThreadWorkflowOverlay(
        record,
        {
          isStreaming: activeRunThreads?.has(id),
          ...(jobStates && { background: jobStates.get(id) }),
          triggerState: triggerStates.get(id),
          isIgnored: !!getCurrentThreadIgnoreEntry(room, id, userId, roomIgnored[id], record),
        },
        cache
      );
      if (isRestingLater(next.status, snoozeNow)) candidates.add(id);
      return next;
    };
    const normal = overlayMap(records, overlay);
    return {
      records: normal,
      compactRecords: compactRecords === records ? normal : overlayMap(compactRecords, overlay),
      candidates: candidates.size ? [...candidates] : NO_CANDIDATES,
    };
  }, [
    disabled,
    records,
    compactRecords,
    triggers,
    room,
    snoozeNow,
    activeRunThreads,
    jobStates,
    roomIgnored,
    userId,
    refreshVersion,
  ]);
  const waitingIds = useWaitingThreadIds(room, mx, userId, unpromoted.candidates);
  return useMemo(() => {
    const { records, compactRecords } = unpromoted;
    if (disabled || !waitingIds.size) return { records, compactRecords, snoozeNow };
    const promote = (input: RecordMap) => {
      let next = input;
      for (const id of waitingIds) {
        const record = input.get(id);
        if (!record || !isRestingLater(record.status, snoozeNow)) continue;
        if (next === input) next = new Map(input);
        next.set(
          id,
          applyThreadWorkflowOverlay(record, { hasWaitingSignal: true }, liveOverlays.current)
        );
      }
      return next;
    };
    const normal = promote(records);
    return {
      records: normal,
      compactRecords: compactRecords === records ? normal : promote(compactRecords),
      snoozeNow,
    };
  }, [disabled, unpromoted, waitingIds, snoozeNow]);
}
