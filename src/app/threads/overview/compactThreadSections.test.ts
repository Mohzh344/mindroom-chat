import { describe, expect, it } from 'vitest';
import {
  applyThreadSearchQuery,
  createDefaultRoomThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { filterThreadRecordRootIds } from '../../event-store/threads/threadRecordOverview';
import type { ThreadRecord, ThreadStatusSnapshot } from '../../event-store/threads/types';
import { QUIET_AFTER_MS } from '../../event-store/threads/threadWorkflow';
import type { CrossRoomThreadIndexEntry } from '../cross-room/crossRoomThreadIndex';
import type { ThreadSignals } from '../cross-room/threadSignals';
import {
  buildCompactThreadSections,
  isNeedsYouEmptyFiltered,
  KEEP_EMPTY_NEEDS_YOU,
  shouldKeepEmptyNeedsYou,
} from './compactThreadSections';

const NOW = 1_000;

const record = (
  rootId: string,
  status: Partial<ThreadStatusSnapshot> = {},
  oldestTs?: number
): ThreadRecord =>
  ({
    roomId: '!room:x',
    threadRootId: rootId,
    status: { isStreaming: false, isResolved: false, scheduledTaskCount: 0, tags: [], ...status },
    cache: oldestTs === undefined ? {} : { oldestTs },
  }) as ThreadRecord;

const recordsOf = (...records: ThreadRecord[]) =>
  new Map(records.map((item) => [item.threadRootId, item] as const));

const build = ({
  threadRootIds,
  records,
  entries = new Map<string, Partial<CrossRoomThreadIndexEntry>>(),
  signals = new Map<string, Partial<ThreadSignals>>(),
  pinnedRootIds = [],
}: {
  threadRootIds: string[];
  records: Map<string, ThreadRecord>;
  entries?: Map<string, Partial<CrossRoomThreadIndexEntry>>;
  signals?: Map<string, Partial<ThreadSignals>>;
  pinnedRootIds?: string[];
}) =>
  buildCompactThreadSections({
    threadRootIds,
    recordMap: records,
    entryOf: (rootId) => entries.get(rootId) as CrossRoomThreadIndexEntry | undefined,
    signalsOf: (entry) => signals.get(entry.threadRootId) as ThreadSignals | undefined,
    pinnedRootIds,
    now: NOW,
  }).sections.map(({ id, rootIds }) => [id, rootIds]);

/** One thread of each kind the workflow classifier tells apart. */
const everyKind = recordsOf(
  record('$streaming', { isStreaming: true }),
  record('$job', { hasBackgroundJob: true }),
  record('$approval', { hasBackgroundJob: true, hasBackgroundApproval: true }),
  record('$scheduled', { scheduledTaskCount: 1, nextScheduledTs: NOW + 10 }),
  record('$snoozed', { snoozedUntilTs: NOW + 50 }),
  record('$resolved', { isResolved: true, isStreaming: true }),
  record('$sending', { hasPendingSend: true }),
  record('$read')
);
const everyKindIds = [...everyKind.keys()];

describe('buildCompactThreadSections', () => {
  it('puts the cards in Needs you, Working, Later and Done, by workflow bucket', () => {
    expect(build({ threadRootIds: everyKindIds, records: everyKind })).toEqual([
      ['needsYou', ['$approval', '$sending', '$read']],
      ['working', ['$streaming', '$job']],
      ['later', ['$scheduled', '$snoozed']],
      ['done', ['$resolved']],
    ]);
  });

  it('leaves out empty sections', () => {
    expect(build({ threadRootIds: ['$read'], records: everyKind })).toEqual([
      ['needsYou', ['$read']],
    ]);
  });

  it('keeps requested empty sections in saved order only alongside listed records', () => {
    const sections = (threadRootIds: string[]) =>
      buildCompactThreadSections({
        threadRootIds,
        recordMap: everyKind,
        entryOf: () => undefined,
        signalsOf: () => undefined,
        pinnedRootIds: [],
        now: NOW,
        sectionOrder: ['working', 'needsYou'],
        keepEmpty: KEEP_EMPTY_NEEDS_YOU,
      }).sections;
    expect(sections(['$job', '$resolved'])).toEqual([
      { id: 'working', rootIds: ['$job'] },
      { id: 'needsYou', rootIds: [] },
      { id: 'done', rootIds: ['$resolved'] },
    ]);
    expect(sections([])).toEqual([]);
    expect(sections(['$unknown'])).toEqual([]);
  });

  it.each([
    {
      query: 'is:scheduled',
      status: { scheduledTaskCount: 1, isUnread: false },
      waiting: 'hasWaitingSignal',
      destination: 'later',
    },
    {
      query: 'is:streaming',
      status: { isStreaming: true, hasBackgroundJob: true },
      waiting: 'hasBackgroundApproval',
      destination: 'working',
    },
  ])(
    'keeps Needs you visible under $query when a waiting thread moves to $destination',
    ({ query, status, waiting, destination }) => {
      const filter = applyThreadSearchQuery(
        createDefaultRoomThreadFilterState('compact'),
        query,
        true
      );
      const sections = (isWaiting: boolean) => {
        const recordMap = recordsOf(record('$job', { ...status, [waiting]: isWaiting }));
        return buildCompactThreadSections({
          threadRootIds: filterThreadRecordRootIds(['$job'], filter, recordMap, NOW),
          recordMap,
          entryOf: () => undefined,
          signalsOf: () => undefined,
          pinnedRootIds: [],
          now: NOW,
          keepEmpty: shouldKeepEmptyNeedsYou(filter) ? KEEP_EMPTY_NEEDS_YOU : undefined,
        }).sections;
      };
      expect(sections(true)).toEqual([{ id: 'needsYou', rootIds: ['$job'] }]);
      expect(sections(false)).toEqual([
        { id: 'needsYou', rootIds: [] },
        { id: destination, rootIds: ['$job'] },
      ]);
    }
  );

  it('moves a thread out of Working once its record carries no live job', () => {
    expect(
      build({
        threadRootIds: ['$job'],
        records: recordsOf(record('$job', { hasBackgroundJob: true })),
      })
    ).toEqual([['working', ['$job']]]);
    expect(build({ threadRootIds: ['$job'], records: recordsOf(record('$job')) })).toEqual([
      ['needsYou', ['$job']],
    ]);
  });

  it('moves a snoozed thread to Needs you once its snooze has ended', () => {
    const records = recordsOf(record('$woke', { snoozedUntilTs: NOW - 1 }));

    expect(build({ threadRootIds: ['$woke'], records })).toEqual([['needsYou', ['$woke']]]);
  });

  it('exports the exact Needs you ordering timestamps, including expired snoozes', () => {
    const records = recordsOf(
      record('$woke', { lastActivityTs: 100, snoozedUntilTs: 900 }),
      record('$replied', { lastActivityTs: 700 }),
      record('$unknown'),
      record('$done', { isResolved: true, lastActivityTs: 950 })
    );
    const { sections, needsYouActivityTs } = buildCompactThreadSections({
      threadRootIds: [...records.keys()],
      recordMap: records,
      entryOf: () => undefined,
      signalsOf: () => undefined,
      pinnedRootIds: [],
      now: NOW,
    });
    expect(sections[0]?.rootIds).toEqual(['$woke', '$replied', '$unknown']);
    expect([...needsYouActivityTs]).toEqual([
      ['$woke', 900],
      ['$replied', 700],
      ['$unknown', 0],
    ]);
  });

  it('uses the waiting flag from the index and never reads signals for an active snooze', () => {
    const snoozed = record('$snoozed', { snoozedUntilTs: NOW + 1, activeTriggerCount: 1 });
    const trigger = record('$trigger', {
      activeTriggerCount: 1,
      hasWaitingSignal: true,
      lastActivityTs: NOW,
    });
    const reads: string[] = [];
    const { sections } = buildCompactThreadSections({
      threadRootIds: [snoozed.threadRootId, trigger.threadRootId],
      recordMap: recordsOf(snoozed, trigger),
      entryOf: (threadRootId) => ({ threadRootId }) as CrossRoomThreadIndexEntry,
      signalsOf: ({ threadRootId }) => {
        reads.push(threadRootId);
        return undefined;
      },
      pinnedRootIds: [],
      now: NOW,
      quietNow: NOW + QUIET_AFTER_MS,
    });
    expect(reads).toEqual(['$trigger']);
    expect(sections).toEqual([
      { id: 'needsYou', rootIds: ['$trigger'] },
      { id: 'later', rootIds: ['$snoozed'] },
    ]);
  });

  it('orders Working by when each thread started, from the index entry or the cache', () => {
    const records = recordsOf(
      record('$old', { isStreaming: true, lastActivityTs: 900 }),
      record('$new', { isStreaming: true, lastActivityTs: 100 }, 50)
    );
    const entries = new Map([['$old', { rootTs: 10 }]]);

    expect(build({ threadRootIds: ['$old', '$new'], records, entries })).toEqual([
      ['working', ['$new', '$old']],
    ]);
  });

  it('orders Needs you by when the last run finished or the newest message came', () => {
    const records = recordsOf(
      record('$ran-late', { lastActivityTs: 100 }),
      record('$wrote-late', { lastActivityTs: 100 }),
      record('$quiet', { lastActivityTs: 300 })
    );
    const entries = new Map(
      ['$ran-late', '$wrote-late'].map((rootId) => [rootId, { threadRootId: rootId }])
    );
    const signals = new Map([
      ['$ran-late', { outcome: { kind: 'finished', senderId: '@a:x', ts: 500, durationMs: 1 } }],
      ['$wrote-late', { newsTs: 400 }],
    ] as const);

    expect(
      build({ threadRootIds: ['$quiet', '$wrote-late', '$ran-late'], records, entries, signals })
    ).toEqual([['needsYou', ['$ran-late', '$wrote-late', '$quiet']]]);
  });

  it('keeps a Needs you thread in place while an agent streams in it', () => {
    // Its background job waits on an approval, so it needs you, while an agent streams a reply.
    const streamingRecords = recordsOf(
      record('$approval', {
        isStreaming: true,
        hasBackgroundJob: true,
        hasBackgroundApproval: true,
        lastActivityTs: 100,
      }),
      record('$other', { lastActivityTs: 200 })
    );
    const entries = new Map(['$approval', '$other'].map((id) => [id, { threadRootId: id }]));
    const orderAt = (newsTs: number, records = streamingRecords) =>
      build({
        threadRootIds: ['$approval', '$other'],
        records,
        entries,
        signals: new Map([['$approval', { newsTs }]]),
      });

    // Each streamed chunk is a newer edit: none moves the thread.
    expect(orderAt(300)).toEqual([['needsYou', ['$other', '$approval']]]);
    expect(orderAt(400)).toEqual([['needsYou', ['$other', '$approval']]]);

    // Once the stream ends, its newest message counts.
    const finished = recordsOf(
      record('$approval', {
        hasBackgroundJob: true,
        hasBackgroundApproval: true,
        lastActivityTs: 100,
      }),
      record('$other', { lastActivityTs: 200 })
    );
    expect(orderAt(400, finished)).toEqual([['needsYou', ['$approval', '$other']]]);
  });

  it('orders Later by when each thread comes back, soonest first, unknown times last', () => {
    const records = recordsOf(
      record('$unknown', { activeTriggerCount: 1 }),
      record('$snoozed-late', { snoozedUntilTs: NOW + 90, nextScheduledTs: NOW + 5 }),
      record('$scheduled-soon', { scheduledTaskCount: 2, nextScheduledTs: NOW + 20 }),
      record('$snoozed-soon', { snoozedUntilTs: NOW + 10 })
    );

    expect(
      build({
        threadRootIds: ['$unknown', '$snoozed-late', '$scheduled-soon', '$snoozed-soon'],
        records,
      })
    ).toEqual([['later', ['$snoozed-soon', '$scheduled-soon', '$snoozed-late', '$unknown']]]);
  });

  it('orders Done by when it was resolved, and ties in the list order', () => {
    const records = recordsOf(
      record('$a', { isResolved: true }),
      record('$b', { isResolved: true }),
      record('$c', { isResolved: true })
    );
    const entries = new Map([
      ['$a', { resolvedTs: 5 }],
      ['$b', { resolvedTs: 9 }],
      ['$c', { resolvedTs: 5 }],
    ]);

    expect(build({ threadRootIds: ['$c', '$a', '$b'], records, entries })).toEqual([
      ['done', ['$b', '$c', '$a']],
    ]);
  });

  it('leads each section with its pinned threads, in pin order', () => {
    const records = recordsOf(
      record('$plain', { lastActivityTs: 900 }),
      record('$pin-2', { lastActivityTs: 1 }),
      record('$pin-1', { lastActivityTs: 2 }),
      record('$later', { snoozedUntilTs: NOW + 1 }),
      record('$later-pin', { snoozedUntilTs: NOW + 99 })
    );

    expect(
      build({
        threadRootIds: ['$plain', '$pin-2', '$pin-1', '$later', '$later-pin'],
        records,
        pinnedRootIds: ['$pin-1', '$later-pin', '$pin-2'],
      })
    ).toEqual([
      ['needsYou', ['$pin-1', '$pin-2', '$plain']],
      ['later', ['$later-pin', '$later']],
    ]);
  });

  it('leaves out a listed thread it has no record of, as the cards do', () => {
    expect(
      build({ threadRootIds: ['$gone', '$here'], records: recordsOf(record('$here')) })
    ).toEqual([['needsYou', ['$here']]]);
  });

  it('splits read 5-day inactive Needs you threads into Quiet before Done and keeps pinned/unread/waiting in Needs you', () => {
    const now = 10 * QUIET_AFTER_MS;
    const stale = now - QUIET_AFTER_MS;
    const records = recordsOf(
      record('$active', { lastActivityTs: stale + 100 }),
      record('$pinned-old', { lastActivityTs: stale - 500 }),
      record('$unread-old', { lastActivityTs: stale - 500, isUnread: true }),
      record('$waiting-old', { lastActivityTs: stale - 500, replyCount: 1 }),
      record('$working', { isStreaming: true }),
      record('$later', { snoozedUntilTs: now + 100 }),
      record('$quiet-older', { lastActivityTs: stale - 200 }),
      record('$quiet-newer', { lastActivityTs: stale - 50 }),
      record('$done', { isResolved: true })
    );
    const entries = new Map([['$waiting-old', { threadRootId: '$waiting-old' }]]);
    let signalReads = 0;
    const result = buildCompactThreadSections({
      threadRootIds: [...records.keys()],
      recordMap: records,
      entryOf: (rootId) => entries.get(rootId) as CrossRoomThreadIndexEntry | undefined,
      signalsOf: (entry) => {
        signalReads += 1;
        return entry.threadRootId === '$waiting-old'
          ? ({
              pendingQuestion: {},
              waitsUntil: now + 50,
              newCount: 0,
              mentionedMe: false,
            } as ThreadSignals)
          : undefined;
      },
      pinnedRootIds: ['$pinned-old'],
      now,
    });

    expect(result.sections.map(({ id, rootIds }) => [id, rootIds])).toEqual([
      ['needsYou', ['$pinned-old', '$active', '$unread-old', '$waiting-old']],
      ['working', ['$working']],
      ['later', ['$later']],
      ['quiet', ['$quiet-newer', '$quiet-older']],
      ['done', ['$done']],
    ]);
    expect(result.nextQuietWakeTs).toBe(now + 50);
    expect(signalReads).toBe(1);
  });

  it('orders non-empty sections by custom sectionOrder and appends any omitted buckets', () => {
    const custom = buildCompactThreadSections({
      threadRootIds: everyKindIds,
      recordMap: everyKind,
      entryOf: () => undefined,
      signalsOf: () => undefined,
      pinnedRootIds: [],
      now: NOW,
      sectionOrder: ['done', 'working'],
    });
    expect(custom.sections.map(({ id }) => id)).toEqual(['done', 'working', 'needsYou', 'later']);
  });
});

it('keeps empty Needs you unless every allowed status is in other sections', () => {
  const defaults = createDefaultRoomThreadFilterState('compact');
  const resolved = { ...defaults, resolved: 'include', unread: 'include' } as const;
  expect(shouldKeepEmptyNeedsYou(undefined)).toBe(true);
  expect(shouldKeepEmptyNeedsYou({ ...defaults, statusMode: 'or' })).toBe(true);
  expect(shouldKeepEmptyNeedsYou(resolved)).toBe(false);
  expect(shouldKeepEmptyNeedsYou({ ...resolved, statusMode: 'or' })).toBe(true);
  expect(shouldKeepEmptyNeedsYou({ ...resolved, statusMode: 'or', unread: 'any' })).toBe(false);
  const streaming = applyThreadSearchQuery(defaults, 'is:resolved OR is:streaming', true);
  expect(shouldKeepEmptyNeedsYou(streaming)).toBe(true);
});

it('uses filtered empty copy only for restrictions applied to grouped cards', () => {
  const defaults = createDefaultRoomThreadFilterState('compact');
  expect(isNeedsYouEmptyFiltered(undefined)).toBe(false);
  expect(isNeedsYouEmptyFiltered(defaults)).toBe(false);
  expect(isNeedsYouEmptyFiltered({ ...defaults, unsupportedQuery: 'is:unknown' })).toBe(false);
  expect(isNeedsYouEmptyFiltered({ ...defaults, freeText: 'notes' })).toBe(true);
});
