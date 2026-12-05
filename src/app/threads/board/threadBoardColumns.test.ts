import { describe, expect, it } from 'vitest';
import type { ThreadRecord, ThreadStatusSnapshot } from '../../event-store/threads/types';
import { groupThreadBoard, threadBoardColumn, type ThreadBoardColumn } from './threadBoardColumns';

const NOW = Date.parse('2026-11-16T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;

const makeRecord = (
  threadRootId: string,
  status: Partial<ThreadStatusSnapshot> = {}
): ThreadRecord => ({
  roomId: '!room:server',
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
    lastActivityTs: 0,
    tags: [],
    ...status,
  },
  cache: { eventCount: 0, relationSnapshotComplete: false, tailLoaded: false },
  absoluteIndex: 0,
});

const working = { isStreaming: true, hasBackgroundJob: true };
const resolved = { isResolved: true };
const snoozed = { snoozedUntilTs: NOW + HOUR };
const approval = { hasBackgroundApproval: true };
const scheduled = { scheduledTaskCount: 1 };
const trigger = { activeTriggerCount: 1 };

describe('threadBoardColumn', () => {
  it.each<[string, Partial<ThreadStatusSnapshot>, ThreadBoardColumn]>([
    ['plain', {}, 'open'],
    ['resolved despite snooze and work', { ...resolved, ...snoozed, ...working }, 'done'],
    ['approval despite snooze and work', { ...snoozed, ...approval, ...working }, 'open'],
    ['work despite snooze', { ...snoozed, ...working }, 'working'],
    ['approval despite work and a schedule', { ...approval, ...working, ...scheduled }, 'open'],
    ['streaming despite a schedule', { isStreaming: true, ...scheduled }, 'working'],
    ['a running job despite unread', { hasBackgroundJob: true, isUnread: true }, 'working'],
    ['a schedule', scheduled, 'later'],
    ['a trigger', trigger, 'later'],
    ['a trigger and unread replies', { ...trigger, isUnread: true }, 'open'],
    ['a trigger and a foreground request', { ...trigger, hasWaitingSignal: true }, 'open'],
    ['an elapsed snooze', { snoozedUntilTs: NOW }, 'open'],
  ])('uses shared workflow precedence for %s', (_name, status, column) => {
    expect(threadBoardColumn(makeRecord('$t', status), NOW)).toBe(column);
  });
});

type Thread = [string, Partial<ThreadStatusSnapshot>];
const board = (entries: Thread[]) =>
  groupThreadBoard(new Map(entries.map(([id, status]) => [id, makeRecord(id, status)])), NOW);

describe('groupThreadBoard', () => {
  it('puts each non-ignored thread in exactly one column', () => {
    expect(
      board([
        ['$open', {}],
        ['$done', resolved],
        ['$later', snoozed],
        ['$working', working],
        ['$ignored', { isIgnored: true }],
      ])
    ).toEqual({
      working: ['$working'],
      later: ['$later'],
      open: ['$open'],
      done: ['$done'],
    });
  });

  it('orders Working and Done by newest activity first', () => {
    const columns = board([
      ['$w-old', { ...working, lastActivityTs: 1 }],
      ['$d-old', { ...resolved, lastActivityTs: 2 }],
      ['$w-new', { ...working, lastActivityTs: 3 }],
      ['$d-new', { ...resolved, lastActivityTs: 4 }],
    ]);
    expect(columns.working).toEqual(['$w-new', '$w-old']);
    expect(columns.done).toEqual(['$d-new', '$d-old']);
  });

  it('puts unread threads first in Open, each part newest first', () => {
    const columns = board([
      ['$read-new', { lastActivityTs: 4 }],
      ['$unread-old', { isUnread: true, lastActivityTs: 1 }],
      ['$read-old', { lastActivityTs: 2 }],
      ['$unread-new', { isUnread: true, lastActivityTs: 3 }],
    ]);
    expect(columns.open).toEqual(['$unread-new', '$unread-old', '$read-new', '$read-old']);
  });

  it('orders Later by active snooze end, otherwise the next run, then unknown by activity', () => {
    const columns = board([
      ['$snooze-late', { snoozedUntilTs: NOW + 3 * HOUR }],
      ['$cron', { ...scheduled, lastActivityTs: 2 }],
      ['$trigger', { ...trigger, lastActivityTs: 3 }],
      ['$run-soon', { ...scheduled, nextScheduledTs: NOW + 2 * HOUR }],
      ['$snooze-soon', snoozed],
      [
        '$both',
        {
          ...scheduled,
          snoozedUntilTs: NOW + 5 * HOUR,
          nextScheduledTs: NOW + 2.5 * HOUR,
        },
      ],
    ]);
    expect(columns.later).toEqual([
      '$snooze-soon',
      '$run-soon',
      '$snooze-late',
      '$both',
      '$trigger',
      '$cron',
    ]);
  });
});
