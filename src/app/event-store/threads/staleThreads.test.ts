import { expect, it, vi } from 'vitest';
import { classifyStaleThreads } from './staleThreads';
import { DAY_MS } from './threadTimeFilter';
import type { ThreadQuietInput } from './threadWorkflow';
import type { ThreadRecord, ThreadStatusSnapshot } from './types';

const now = Date.UTC(2026, 10, 29);
const cutoffTs = now - 30 * DAY_MS;
const pinnedIds = new Set<string>();

const makeRecord = (
  threadRootId: string,
  status: Partial<ThreadStatusSnapshot> = {},
  absoluteIndex = 0
): ThreadRecord => ({
  roomId: '!room:example.org',
  threadRootId,
  rootEventId: threadRootId,
  presentation: {
    summaryInfo: undefined,
    summaryText: undefined,
    rootPreviewText: undefined,
    latestReplyPreviewText: undefined,
    lastSenderId: undefined,
    lastSenderDisplayName: undefined,
    messageCount: 0,
    participantIds: [],
    replyParticipantIds: [],
    primarySummaryText: undefined,
    recentThreadSummaryText: undefined,
  },
  status: {
    isKnownThreadRoot: true,
    replyCount: 0,
    isResolved: false,
    isUnread: false,
    isStreaming: false,
    scheduledTaskCount: 0,
    lastActivityTs: cutoffTs,
    tags: [],
    ...status,
  },
  cache: { eventCount: 0, relationSnapshotComplete: false, tailLoaded: false },
  absoluteIndex,
});

it.each<[14 | 30 | 60 | undefined]>([[undefined], [14], [30], [60]])(
  'uses an inclusive cutoff with cutoffDays=%s',
  (cutoffDays) => {
    const edgeTs = now - (cutoffDays ?? 30) * DAY_MS;
    const edge = makeRecord('$edge', { lastActivityTs: edgeTs, replyCount: 3 });
    const newer = makeRecord('$newer', { lastActivityTs: edgeTs + 1 });
    const result = classifyStaleThreads({ records: [newer, edge], pinnedIds, now, cutoffDays });
    expect(result.cutoffTs).toBe(edgeTs);
    expect(result.eligible).toEqual([{ record: edge, lastActivityTs: edgeTs }]);
    expect(result.eligibleIds).toEqual(new Set(['$edge']));
    expect(result.skipped).toEqual([]);
    expect(result.nextWakeTs).toBe(now + 1);
  }
);

it.each([cutoffTs, cutoffTs + 1])(
  'omits resolved, ignored, unconfirmed, and undated records (activity time %s)',
  (lastActivityTs) => {
    const records = [
      makeRecord('$resolved', { isResolved: true, lastActivityTs }),
      makeRecord('$ignored', { isIgnored: true, lastActivityTs }),
      makeRecord('~pending', { lastActivityTs }),
      makeRecord('$undated', { lastActivityTs: undefined }),
    ];
    const result = classifyStaleThreads({ records, pinnedIds, now });
    expect(result.eligible).toEqual([]);
    expect(result.skipped).toEqual([]);
    expect(result.nextWakeTs).toBeUndefined();
  }
);

it('only reads signals for threads with a known base time at or before the cutoff', () => {
  const signalsOf = vi.fn(() => undefined);
  const records = [
    makeRecord('$recent', { lastActivityTs: cutoffTs + 1 }),
    makeRecord('$undated', { lastActivityTs: undefined }),
    makeRecord('$woke-recently', { snoozedUntilTs: cutoffTs + 1 }),
    makeRecord('$woke-long-ago', { lastActivityTs: undefined, snoozedUntilTs: cutoffTs }),
    makeRecord('$stale'),
  ];
  const { eligibleIds } = classifyStaleThreads({ records, pinnedIds, now, signalsOf });
  expect(signalsOf.mock.calls).toEqual([['$woke-long-ago'], ['$stale']]);
  expect(eligibleIds).toEqual(new Set(['$woke-long-ago', '$stale']));
});

it('uses cache fallback and the latest wake, outcome, or news, then sorts by age and index', () => {
  const older = makeRecord('$older', { lastActivityTs: undefined, replyCount: 2 }, 9);
  older.cache.oldestTs = cutoffTs - 3;
  const woke = makeRecord('$woke', { lastActivityTs: cutoffTs - 5, snoozedUntilTs: cutoffTs }, 1);
  const outcome = makeRecord('$outcome', { lastActivityTs: cutoffTs - 2 }, 2);
  const news = makeRecord('$news', { lastActivityTs: cutoffTs - 5 }, 0);
  const justWoke = makeRecord('$just-woke', { snoozedUntilTs: now });
  const recentNews = makeRecord('$recent-news');
  const signals = new Map<string, ThreadQuietInput['signals']>([
    ['$news', { newsTs: cutoffTs, outcome: { ts: cutoffTs - 1 } }],
    ['$outcome', { outcome: { ts: cutoffTs - 1 } }],
    ['$recent-news', { newsTs: cutoffTs + 1 }],
  ]);
  const result = classifyStaleThreads({
    records: new Set([woke, outcome, news, older, justWoke, recentNews]),
    pinnedIds,
    signalsOf: (id) => signals.get(id),
    now,
  });
  expect(result.eligible).toEqual([
    { record: older, lastActivityTs: cutoffTs - 3 },
    { record: outcome, lastActivityTs: cutoffTs - 1 },
    { record: news, lastActivityTs: cutoffTs },
    { record: woke, lastActivityTs: cutoffTs },
  ]);
  expect(result.skipped).toEqual([]);
  expect(result.nextWakeTs).toBe(now + 1);
});

it('keeps streaming news from resetting age while still using the outcome', () => {
  const record = makeRecord('$streaming', { isStreaming: true, lastActivityTs: cutoffTs - 1 });
  const result = classifyStaleThreads({
    records: [record],
    pinnedIds,
    signalsOf: () => ({ newsTs: now, outcome: { ts: cutoffTs } }),
    now,
  });
  expect(result.skipped).toEqual([{ record, lastActivityTs: cutoffTs, reason: 'active' }]);
});

it('counts each stale blocker once', () => {
  const cases: [string, Partial<ThreadStatusSnapshot>, ThreadQuietInput['signals']?][] = [
    ['pinned', {}],
    ['snoozed', { snoozedUntilTs: now + 1 }],
    ['trigger', { activeTriggerCount: 1 }],
    ['scheduled', { scheduledTaskCount: 1 }],
    ['active', { isStreaming: true }],
    ['active', { hasBackgroundJob: true }],
    ['active', { hasPendingSend: true }],
    ['active', { hasFailedSend: true }],
    ['waiting', { hasBackgroundApproval: true }],
    ['waiting', { hasWaitingSignal: true }],
    ['waiting', {}, { pendingApproval: {} }],
    ['waiting', {}, { pendingQuestion: {} }],
    ['unread', { isUnread: true }],
    ['unread', {}, { newCount: 1 }],
    ['unread', {}, { mentionedMe: true }],
  ];
  const records = cases.map(([, status], index) => makeRecord(`$${index}`, status, index));
  const signals = new Map(records.map((record, index) => [record.threadRootId, cases[index]?.[2]]));
  const result = classifyStaleThreads({
    records,
    pinnedIds: new Set(['$0']),
    signalsOf: (id) => signals.get(id),
    now,
  });
  expect(result.eligibleIds.size).toBe(0);
  expect(result.skipped.map(({ reason }) => reason)).toEqual(cases.map(([reason]) => reason));
  expect(result.skippedCounts).toEqual({
    pinned: 1,
    snoozed: 1,
    trigger: 1,
    scheduled: 1,
    active: 4,
    waiting: 4,
    unread: 3,
  });
});

it('uses the highest-priority reason when blockers overlap', () => {
  const priority: [string, Partial<ThreadStatusSnapshot>][] = [
    ['unread', { isUnread: true }],
    ['waiting', { hasWaitingSignal: true }],
    ['active', { hasBackgroundJob: true }],
    ['scheduled', { scheduledTaskCount: 1 }],
    ['trigger', { activeTriggerCount: 1 }],
    ['snoozed', { snoozedUntilTs: now + 1 }],
    ['pinned', {}],
  ];
  let status: Partial<ThreadStatusSnapshot> = {};
  for (const [reason, blocker] of priority) {
    status = { ...status, ...blocker };
    const result = classifyStaleThreads({
      records: [makeRecord('$root', status)],
      pinnedIds: reason === 'pinned' ? new Set(['$root']) : pinnedIds,
      now,
    });
    expect(result.skipped.map((row) => row.reason)).toEqual([reason]);
  }
});
