import { describe, expect, it } from 'vitest';
import type { ThreadFilterState, ThreadSortFreezeState } from './roomThreadOverviewModel';
import type { ThreadRecord } from './types';
import {
  computeThreadRecordStatusCounts,
  computeThreadRecordTagCounts,
  computeThreadWorkflowCounts,
  matchesThreadRecordFilterState,
  resolveThreadRecordOverviewRootIds,
} from './threadRecordOverview';

const makeResolvedRecord = (threadRootId: string): ThreadRecord => {
  const record = makeRecord(threadRootId);
  return { ...record, status: { ...record.status, isResolved: true } };
};

describe('pinned announcement ordering', () => {
  it('keeps pins above filtered threads in pin order without duplicates', () => {
    const recordMap = new Map([
      ['$old', makeResolvedRecord('$old')],
      ['$new', makeResolvedRecord('$new')],
      ['$normal', makeRecord('$normal')],
    ]);
    const result = resolveThreadRecordOverviewRootIds({
      threadRootIds: ['$normal', '$old', '$new'],
      pinnedThreadRootIds: ['$new', '$old', '$missing', '$new'],
      threadFilterState: makeDefaultState({ resolved: 'include' }),
      searchQuery: '',
      recordMap,
      threadSortFreezeState: { controlSignature: 'frozen', orderedRootIds: ['$old', '$new'] },
      threadSortControlSignature: 'frozen',
    });
    expect(result.filteredIds).toEqual(['$new', '$old']);
    expect(result.displayOrderedIds).toEqual(['$new', '$old']);
  });

  it('shows a pin only when the filters and the search keep it, like any other thread', () => {
    const recordMap = new Map([
      ['$pinned-open', makeRecord('$pinned-open')],
      ['$pinned-done', makeResolvedRecord('$pinned-done')],
      ['$open', makeRecord('$open')],
      ['$done', makeResolvedRecord('$done')],
    ]);
    const resolve = (state: ThreadFilterState, searchQuery = '') =>
      resolveThreadRecordOverviewRootIds({
        threadRootIds: ['$open', '$done', '$pinned-done', '$pinned-open'],
        pinnedThreadRootIds: ['$pinned-open', '$pinned-done'],
        threadFilterState: state,
        searchQuery,
        recordMap,
        threadSortFreezeState: null,
        threadSortControlSignature: 'live',
      });

    // Resolved-only filter: the resolved pin comes first.
    const archived = resolve(makeDefaultState({ resolved: 'include' }));
    expect(archived.filteredIds).toEqual(['$pinned-done', '$done']);
    expect(archived.liveOrderedIds).toEqual(['$pinned-done', '$done']);
    expect(archived.displayOrderedIds).toEqual(['$pinned-done', '$done']);
    // Unresolved-only filter.
    expect(resolve(makeDefaultState({ resolved: 'exclude' })).displayOrderedIds).toEqual([
      '$pinned-open',
      '$open',
    ]);
    // A filter nothing matches leaves no pin behind.
    expect(resolve(makeDefaultState({ streaming: 'include' })).displayOrderedIds).toEqual([]);
    // The search applies to pins too.
    recordMap.set('$open', {
      ...makeRecord('$open'),
      presentation: { ...makeRecord('$open').presentation, rootPreviewText: 'Deploy keys' },
    });
    expect(resolve(makeDefaultState(), 'deploy').displayOrderedIds).toEqual(['$open']);
    // No filter: every pin first, in pin order.
    expect(resolve(makeDefaultState()).displayOrderedIds).toEqual([
      '$pinned-open',
      '$pinned-done',
      '$open',
      '$done',
    ]);
  });
});

const makeDefaultState = (overrides: Partial<ThreadFilterState> = {}): ThreadFilterState => ({
  resolved: 'any',
  snoozed: 'any',
  streaming: 'any',
  scheduled: 'any',
  unread: 'any',
  idle: 'any',
  sortBy: 'natural',
  sortDirection: 'desc',
  tags: new Map(),
  freeText: '',
  unsupportedQuery: '',
  statusMode: 'and',
  ...overrides,
});

const makeRecord = (threadRootId: string, overrides: Partial<ThreadRecord> = {}): ThreadRecord => ({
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
  },
  cache: {
    eventCount: 0,
    relationSnapshotComplete: false,
    tailLoaded: false,
  },
  absoluteIndex: 0,
  ...overrides,
});

const records = new Map<string, ThreadRecord>([
  [
    '$resolved-idle',
    makeRecord('$resolved-idle', {
      status: {
        isKnownThreadRoot: true,
        replyCount: 0,
        isResolved: true,
        isUnread: false,
        isStreaming: false,
        scheduledTaskCount: 0,
        lastActivityTs: 100,
        tags: ['resolved', 'priority'],
      },
      absoluteIndex: 0,
      presentation: {
        ...makeRecord('$resolved-idle').presentation,
        summaryText: 'Done summary',
        rootPreviewText: 'Original question',
      },
    }),
  ],
  [
    '$unresolved-unread',
    makeRecord('$unresolved-unread', {
      status: {
        isKnownThreadRoot: true,
        replyCount: 2,
        isResolved: false,
        isUnread: true,
        isStreaming: false,
        scheduledTaskCount: 0,
        lastActivityTs: 200,
        tags: ['blocked'],
      },
      absoluteIndex: 1,
      presentation: {
        ...makeRecord('$unresolved-unread').presentation,
        summaryText: 'Deploy pipeline',
        rootPreviewText: 'Build failed',
      },
    }),
  ],
  [
    '$streaming',
    makeRecord('$streaming', {
      status: {
        isKnownThreadRoot: true,
        replyCount: 1,
        isResolved: false,
        isUnread: false,
        isStreaming: true,
        scheduledTaskCount: 0,
        lastActivityTs: 300,
        tags: [],
      },
      absoluteIndex: 2,
      presentation: {
        ...makeRecord('$streaming').presentation,
        summaryText: 'Agent is working',
      },
    }),
  ],
  [
    '$scheduled',
    makeRecord('$scheduled', {
      status: {
        isKnownThreadRoot: true,
        replyCount: 1,
        isResolved: false,
        isUnread: false,
        isStreaming: false,
        scheduledTaskCount: 2,
        lastActivityTs: 150,
        tags: ['priority'],
      },
      absoluteIndex: 3,
    }),
  ],
]);

describe('threadRecordOverview selectors', () => {
  it('filters, searches, sorts, and applies frozen order from ThreadRecord', () => {
    const threadRootIds = ['$resolved-idle', '$unresolved-unread', '$streaming', '$scheduled'];
    const frozenState: ThreadSortFreezeState = {
      controlSignature: 'same-controls',
      orderedRootIds: ['$streaming', '$unresolved-unread'],
    };

    expect(
      resolveThreadRecordOverviewRootIds({
        threadRootIds,
        threadFilterState: makeDefaultState({
          resolved: 'exclude',
          streaming: 'include',
          scheduled: 'include',
          unread: 'include',
          statusMode: 'or',
          sortBy: 'lastReply',
        }),
        searchQuery: '',
        recordMap: records,
        threadSortFreezeState: frozenState,
        threadSortControlSignature: 'same-controls',
      })
    ).toEqual({
      filteredIds: ['$unresolved-unread', '$streaming', '$scheduled'],
      liveOrderedIds: ['$streaming', '$unresolved-unread', '$scheduled'],
      displayOrderedIds: ['$streaming', '$unresolved-unread', '$scheduled'],
    });

    expect(
      resolveThreadRecordOverviewRootIds({
        threadRootIds,
        threadFilterState: makeDefaultState({ tags: new Map([['priority', 'include']]) }),
        searchQuery: 'question',
        recordMap: records,
        threadSortFreezeState: null,
        threadSortControlSignature: 'changed',
      }).filteredIds
    ).toEqual(['$resolved-idle']);
  });

  it('counts a resolved and snoozed thread as resolved, not snoozed', () => {
    const base = makeRecord('$both');
    const record: ThreadRecord = {
      ...base,
      status: { ...base.status, isResolved: true, snoozedUntilTs: 2000 },
    };
    expect(
      matchesThreadRecordFilterState(record, makeDefaultState({ snoozed: 'include' }), 1000)
    ).toBe(false);
    expect(
      computeThreadRecordStatusCounts(['$both'], new Map([['$both', record]]), 1000)
    ).toMatchObject({ snoozed: 0, resolved: 1 });
  });

  it('matches the snoozed dimension by the clock', () => {
    const base = makeRecord('$snoozed');
    const record: ThreadRecord = { ...base, status: { ...base.status, snoozedUntilTs: 2000 } };
    const exclude = makeDefaultState({ snoozed: 'exclude' });
    const include = makeDefaultState({ snoozed: 'include' });

    expect(matchesThreadRecordFilterState(record, exclude, 1000)).toBe(false);
    expect(matchesThreadRecordFilterState(record, exclude, 2000)).toBe(true);
    expect(matchesThreadRecordFilterState(record, include, 1000)).toBe(true);
    expect(matchesThreadRecordFilterState(record, include, 2000)).toBe(false);
    expect(matchesThreadRecordFilterState(makeRecord('$open'), exclude, 1000)).toBe(true);
    expect(
      computeThreadRecordStatusCounts(['$snoozed'], new Map([['$snoozed', record]]), 1000)
    ).toMatchObject({ snoozed: 1 });
    expect(
      computeThreadRecordStatusCounts(['$snoozed'], new Map([['$snoozed', record]]), 2000)
    ).toMatchObject({ snoozed: 0 });
    expect(
      resolveThreadRecordOverviewRootIds({
        threadRootIds: ['$snoozed'],
        threadFilterState: exclude,
        searchQuery: '',
        recordMap: new Map([['$snoozed', record]]),
        threadSortFreezeState: null,
        threadSortControlSignature: 'live',
        now: 1000,
      }).filteredIds
    ).toEqual([]);
  });

  it('computes status and tag counts from ThreadRecord status snapshots', () => {
    const threadRootIds = ['$resolved-idle', '$unresolved-unread', '$streaming', '$scheduled'];

    expect(computeThreadRecordStatusCounts(threadRootIds, records)).toEqual({
      resolved: 1,
      snoozed: 0,
      streaming: 1,
      scheduled: 1,
      unread: 1,
      idle: 1,
    });
    expect(computeThreadRecordTagCounts(threadRootIds, records)).toEqual({
      resolved: 1,
      priority: 2,
      blocked: 1,
    });
  });

  it('applies OR status filters, hard exclusions, and tag filters from ThreadRecord', () => {
    expect(
      matchesThreadRecordFilterState(
        makeRecord('$streaming-priority', {
          status: {
            isKnownThreadRoot: true,
            replyCount: 1,
            isResolved: false,
            isUnread: false,
            isStreaming: true,
            scheduledTaskCount: 0,
            tags: ['priority'],
          },
        }),
        makeDefaultState({
          streaming: 'include',
          scheduled: 'include',
          resolved: 'exclude',
          tags: new Map([['priority', 'include']]),
          statusMode: 'or',
        })
      )
    ).toBe(true);

    expect(
      matchesThreadRecordFilterState(
        makeRecord('$resolved-streaming-priority', {
          status: {
            isKnownThreadRoot: true,
            replyCount: 1,
            isResolved: true,
            isUnread: false,
            isStreaming: true,
            scheduledTaskCount: 0,
            tags: ['priority'],
          },
        }),
        makeDefaultState({
          streaming: 'include',
          scheduled: 'include',
          resolved: 'exclude',
          tags: new Map([['priority', 'include']]),
          statusMode: 'or',
        })
      )
    ).toBe(false);

    expect(
      matchesThreadRecordFilterState(
        makeRecord('$streaming-no-tag', {
          status: {
            isKnownThreadRoot: true,
            replyCount: 1,
            isResolved: false,
            isUnread: false,
            isStreaming: true,
            scheduledTaskCount: 0,
            tags: [],
          },
        }),
        makeDefaultState({
          streaming: 'include',
          scheduled: 'include',
          tags: new Map([['priority', 'include']]),
          statusMode: 'or',
        })
      )
    ).toBe(false);
  });
});

it('uses exclusive workflow buckets for filtering and counts within people/tag/text filters', () => {
  const working = makeRecord('$working');
  working.status.hasBackgroundJob = true;
  const approval = makeRecord('$approval');
  approval.status.hasBackgroundApproval = true;
  approval.status.isStreaming = true;
  const done = makeResolvedRecord('$done');
  const records = new Map([working, approval, done].map((record) => [record.threadRootId, record]));
  const state = makeDefaultState({ tab: 'working' });
  expect(matchesThreadRecordFilterState(working, state, 100)).toBe(true);
  expect(matchesThreadRecordFilterState(approval, state, 100)).toBe(false);
  expect(computeThreadWorkflowCounts([...records.keys()], records, state, 100)).toEqual({
    needsYou: 1,
    working: 1,
    later: 0,
    done: 1,
    all: 3,
  });
  working.status.tags = ['review'];
  expect(
    computeThreadWorkflowCounts(
      [...records.keys()],
      records,
      { ...state, tags: new Map([['review', 'include']]) },
      100
    )
  ).toEqual({ needsYou: 0, working: 1, later: 0, done: 0, all: 1 });
});

it('moves unread trigger and scheduled threads to Needs you without changing the legacy scheduled filter', () => {
  const trigger = makeRecord('$trigger');
  const scheduled = makeRecord('$scheduled');
  trigger.status.activeTriggerCount = 1;
  scheduled.status.scheduledTaskCount = 1;
  const ids = [trigger.threadRootId, scheduled.threadRootId];
  const map = new Map([
    [trigger.threadRootId, trigger],
    [scheduled.threadRootId, scheduled],
  ]);
  const later = makeDefaultState({ tab: 'later' });
  const counts = () => computeThreadWorkflowCounts(ids, map, later, 100);
  expect(counts()).toMatchObject({ later: 2, needsYou: 0 });
  trigger.status.isUnread = true;
  scheduled.status.isUnread = true;
  expect(counts()).toMatchObject({ later: 0, needsYou: 2 });
  expect(matchesThreadRecordFilterState(trigger, later, 100)).toBe(false);
  expect(
    matchesThreadRecordFilterState(scheduled, makeDefaultState({ scheduled: 'include' }), 100)
  ).toBe(true);
});
