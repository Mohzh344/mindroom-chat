import type { ThreadBackgroundState } from '../../matrix/protocol/threadBackgroundJobs';
import {
  activeThreadTriggerExpiryTimes,
  indexThreadTriggers,
  sameThreadTriggerState,
  type ThreadTrigger,
  type ThreadTriggerState,
} from './threadTriggerIndex';
import { hasForegroundWaitingSignal, isRestingLater } from './threadWorkflow';
import type { ThreadRecord, ThreadStatusSnapshot } from './types';

type WorkflowOverlay = {
  isStreaming?: boolean;
  background?: ThreadBackgroundState;
  triggerState?: ThreadTriggerState;
  hasWaitingSignal?: boolean;
  isIgnored?: boolean;
};

/** Omitted sources leave the base alone; a supplied but missing source clears its fields. */
export const applyThreadWorkflowOverlay = (
  record: ThreadRecord,
  overlay: WorkflowOverlay,
  cache?: WeakMap<ThreadRecord, ThreadRecord>
): ThreadRecord => {
  const { status } = record;
  const isStreaming = overlay.isStreaming ?? status.isStreaming;
  const hasBackgroundJob =
    'background' in overlay ? overlay.background?.hasBackgroundJob : status.hasBackgroundJob;
  const hasBackgroundApproval =
    'background' in overlay
      ? overlay.background?.hasBackgroundApproval
      : status.hasBackgroundApproval;
  const trigger = 'triggerState' in overlay ? overlay.triggerState : status;
  const hasWaitingSignal =
    'hasWaitingSignal' in overlay ? overlay.hasWaitingSignal || undefined : status.hasWaitingSignal;
  const isIgnored = 'isIgnored' in overlay ? overlay.isIgnored || undefined : status.isIgnored;
  const matches = (other: ThreadStatusSnapshot) =>
    other.isStreaming === isStreaming &&
    other.hasBackgroundJob === hasBackgroundJob &&
    other.hasBackgroundApproval === hasBackgroundApproval &&
    sameThreadTriggerState(other, trigger) &&
    other.hasWaitingSignal === hasWaitingSignal &&
    other.isIgnored === isIgnored;
  if (matches(status)) return record;
  const cached = cache?.get(record);
  if (cached && matches(cached.status)) return cached;
  const next = {
    ...record,
    status: {
      ...status,
      isStreaming,
      hasBackgroundJob,
      hasBackgroundApproval,
      activeTriggerCount: trigger?.activeTriggerCount,
      activeTriggerDescriptions: trigger?.activeTriggerDescriptions,
      hasWaitingSignal,
      isIgnored,
    },
  };
  cache?.set(record, next);
  return next;
};

type WorkflowEntry = { threadRecord: ThreadRecord };
type WaitingSignal = { pendingApproval?: unknown; pendingQuestion?: unknown; waitsUntil?: number };

const withRecord = <Entry extends WorkflowEntry>(
  entry: Entry,
  threadRecord: ThreadRecord
): Entry => (threadRecord === entry.threadRecord ? entry : { ...entry, threadRecord });

export const overlayCrossRoomEntryWorkflow = <Entry extends WorkflowEntry>(
  entry: Entry,
  {
    now,
    readSignals,
    ...overlay
  }: Pick<WorkflowOverlay, 'triggerState' | 'isIgnored'> & {
    now: number;
    readSignals?: (entry: Entry) => WaitingSignal | undefined;
  }
): { entry: Entry; waitsUntil?: number } => {
  const base = applyThreadWorkflowOverlay(entry.threadRecord, {
    ...overlay,
    hasWaitingSignal: undefined,
  });
  const unpromoted = withRecord(entry, base);
  if (!readSignals || !isRestingLater(base.status, now)) return { entry: unpromoted };
  const signals = readSignals(unpromoted);
  if (!hasForegroundWaitingSignal(signals)) return { entry: unpromoted };
  return {
    entry: withRecord(unpromoted, applyThreadWorkflowOverlay(base, { hasWaitingSignal: true })),
    waitsUntil: signals?.waitsUntil,
  };
};

export type TriggersByRoom = ReadonlyMap<string, readonly ThreadTrigger[]>;

/** Apply triggers before picking which rooms need signal subscriptions. */
export const overlayCrossRoomTriggers = <
  Entry extends WorkflowEntry & { roomId: string; threadRootId: string },
>(
  entries: readonly Entry[],
  triggers: TriggersByRoom,
  now: number
): readonly Entry[] => {
  if (!triggers.size) return entries;
  const states = new Map<string, Map<string, ThreadTriggerState>>();
  return entries.map((entry) => {
    const rows = triggers.get(entry.roomId);
    if (!rows) return entry;
    let state = states.get(entry.roomId);
    if (!state) {
      state = indexThreadTriggers(rows, entry.roomId, now);
      states.set(entry.roomId, state);
    }
    return withRecord(
      entry,
      applyThreadWorkflowOverlay(entry.threadRecord, {
        triggerState: state.get(entry.threadRootId),
      })
    );
  });
};

export const collectWorkflowWakeTimes = (
  statuses: Iterable<{ snoozedUntilTs?: number }>,
  triggers?: TriggersByRoom
): (number | undefined)[] => {
  const times = Array.from(statuses, ({ snoozedUntilTs }) => snoozedUntilTs);
  triggers?.forEach((rows, roomId) => {
    for (const expiry of activeThreadTriggerExpiryTimes(rows, roomId)) times.push(expiry);
  });
  return times;
};
