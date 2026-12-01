import { getThreadRecordActivityTs } from './threadRecordOverview';
import { isConfirmedMatrixEventId } from './threadRouteUtils';
import { isSnoozedAt } from './threadSnooze';
import { DAY_MS } from './threadTimeFilter';
import {
  hasForegroundWaitingSignal,
  threadQuietActivityTs,
  type ThreadQuietInput,
} from './threadWorkflow';
import type { ThreadRecord } from './types';

export const DEFAULT_STALE_THREAD_DAYS = 30;
export const STALE_THREAD_CUTOFF_OPTIONS = [14, 30, 60] as const;
export type StaleThreadCutoffDays = (typeof STALE_THREAD_CUTOFF_OPTIONS)[number];
export type StaleThreadSkipReason =
  'pinned' | 'snoozed' | 'trigger' | 'scheduled' | 'active' | 'waiting' | 'unread';

type Signals =
  | (ThreadQuietInput['signals'] & {
      hasUnansweredQuestion?: boolean;
      hasPendingApproval?: boolean;
    })
  | undefined;
type StaleThread = { record: ThreadRecord; lastActivityTs: number };
type SkippedThread = StaleThread & { reason: StaleThreadSkipReason };

function protection(
  status: ThreadRecord['status'],
  pinned: boolean,
  signals: Signals,
  now: number
): StaleThreadSkipReason | undefined {
  if (pinned) return 'pinned';
  if (isSnoozedAt(status.snoozedUntilTs, now)) return 'snoozed';
  if ((status.activeTriggerCount ?? 0) > 0) return 'trigger';
  if (status.scheduledTaskCount > 0) return 'scheduled';
  if (
    status.isStreaming ||
    status.hasBackgroundJob ||
    status.hasPendingSend ||
    status.hasFailedSend
  )
    return 'active';
  if (
    status.hasBackgroundApproval ||
    status.hasWaitingSignal ||
    signals?.hasPendingApproval ||
    signals?.hasUnansweredQuestion ||
    hasForegroundWaitingSignal(signals)
  )
    return 'waiting';
  if (status.isUnread || (signals?.newCount ?? 0) > 0 || signals?.mentionedMe) return 'unread';
  return undefined;
}

const oldestFirst = (a: StaleThread, b: StaleThread) =>
  a.lastActivityTs - b.lastActivityTs || a.record.absoluteIndex - b.record.absoluteIndex;

export function classifyStaleThreads({
  records,
  pinnedIds,
  signalsOf,
  hasUnreadNotifications,
  now,
  cutoffDays = DEFAULT_STALE_THREAD_DAYS,
}: {
  records: Iterable<ThreadRecord>;
  pinnedIds: ReadonlySet<string>;
  signalsOf?: (threadRootId: string) => Signals;
  hasUnreadNotifications?: (threadRootId: string) => boolean;
  now: number;
  cutoffDays?: StaleThreadCutoffDays;
}) {
  const cutoffMs = cutoffDays * DAY_MS;
  const cutoffTs = now - cutoffMs;
  let nextWakeTs: number | undefined;
  const eligible: StaleThread[] = [];
  const eligibleIds = new Set<string>();
  const skipped: SkippedThread[] = [];
  const skippedCounts: Record<StaleThreadSkipReason, number> = {
    pinned: 0,
    snoozed: 0,
    trigger: 0,
    scheduled: 0,
    active: 0,
    waiting: 0,
    unread: 0,
  };
  for (const record of records) {
    const { status, threadRootId } = record;
    if (status.isResolved || status.isIgnored || !isConfirmedMatrixEventId(threadRootId)) continue;
    const baseActivityTs = threadQuietActivityTs({
      lastActivityTs: getThreadRecordActivityTs(record),
      snoozedUntilTs: status.snoozedUntilTs,
      now,
    });
    // Signals can only move a known activity time forward, so defer reading them until due.
    if (!(baseActivityTs > 0)) continue;
    const signals = baseActivityTs <= cutoffTs ? signalsOf?.(threadRootId) : undefined;
    const lastActivityTs = signals
      ? Math.max(
          baseActivityTs,
          signals.outcome?.ts ?? 0,
          status.isStreaming ? 0 : (signals.newsTs ?? 0)
        )
      : baseActivityTs;
    if (!(lastActivityTs <= cutoffTs)) {
      if (lastActivityTs > cutoffTs)
        nextWakeTs = Math.min(nextWakeTs ?? Infinity, lastActivityTs + cutoffMs);
      continue;
    }
    const reason =
      protection(status, pinnedIds.has(threadRootId), signals, now) ??
      (hasUnreadNotifications?.(threadRootId) ? 'unread' : undefined);
    if (reason) {
      skipped.push({ record, lastActivityTs, reason });
      skippedCounts[reason] += 1;
    } else {
      eligible.push({ record, lastActivityTs });
      eligibleIds.add(threadRootId);
    }
  }
  return {
    cutoffTs,
    nextWakeTs,
    eligible: eligible.sort(oldestFirst),
    eligibleIds,
    skipped: skipped.sort(oldestFirst),
    skippedCounts,
  };
}
