import { RoomMember } from 'matrix-js-sdk';
import { describe, expect, it } from 'vitest';
import type { ThreadFilterState, ThreadSortFreezeState } from './roomThreadOverviewModel';
import type { ThreadRecord } from './types';
import {
  computeThreadRecordStatusCounts,
  computeThreadRecordTagCounts,
  countIgnoredThreadRecords,
  filterThreadRecordRootIds,
  filterThreadRecordsBySearch,
  matchesThreadRecordFilterState,
  getThreadRecordActivityTs,
  matchesThreadTimeFilter,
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

describe('thread time filtering', () => {
  const day = 86_400_000;
  const now = 100 * day;
  const cutoff = now - day;
  const within = { kind: 'within', days: 1 } as const;
  const olderThan = { kind: 'olderThan', days: 1 } as const;
  const recordAt = (id: string, activity?: number, oldest?: number) => {
    const record = makeRecord(id);
    return {
      ...record,
      status: { ...record.status, lastActivityTs: activity },
      cache: { ...record.cache, oldestTs: oldest },
    };
  };

  it.each([
    [recordAt('$boundary', cutoff), true, false],
    [recordAt('$older', cutoff - 1), false, true],
    [recordAt('$fallback', undefined, cutoff), true, false],
    [recordAt('$live-wins', cutoff, cutoff - 1), true, false],
    [recordAt('$unknown'), false, false],
  ] as const)('compares timestamps (%j)', (record, recent, old) => {
    expect(matchesThreadTimeFilter(getThreadRecordActivityTs(record), undefined, now)).toBe(true);
    expect(matchesThreadTimeFilter(getThreadRecordActivityTs(record), within, now)).toBe(recent);
    expect(matchesThreadTimeFilter(getThreadRecordActivityTs(record), olderThan, now)).toBe(old);
  });

  it('filters by time alone and requires it even with OR statuses', () => {
    const old = makeResolvedRecord('$old');
    const recent = recordAt('$recent', cutoff);
    const recordMap = new Map([
      [old.threadRootId, old],
      [recent.threadRootId, recent],
    ]);
    expect(
      filterThreadRecordRootIds(
        [...recordMap.keys()],
        makeDefaultState({ time: within }),
        recordMap,
        now
      )
    ).toEqual(['$recent']);
    expect(
      filterThreadRecordRootIds(
        [...recordMap.keys()],
        makeDefaultState({ time: within, resolved: 'include', statusMode: 'or' }),
        recordMap,
        now
      )
    ).toEqual([]);
  });
});

it('hides ignored threads ahead of status OR, including with no other filters', () => {
  const herbs = makeRecord('$herbs');
  herbs.status.isUnread = true;
  herbs.status.isIgnored = true;
  const pottery = makeResolvedRecord('$pottery');
  const ids = [herbs.threadRootId, pottery.threadRootId];
  const records = new Map([
    [herbs.threadRootId, herbs],
    [pottery.threadRootId, pottery],
  ]);
  const status = makeDefaultState({ unread: 'include', resolved: 'include', statusMode: 'or' });
  expect(countIgnoredThreadRecords(ids, records)).toBe(1);
  expect(filterThreadRecordRootIds(ids, makeDefaultState(), records)).toEqual(['$pottery']);
  expect(filterThreadRecordRootIds(ids, status, records)).toEqual(['$pottery']);
  expect(filterThreadRecordRootIds(ids, { ...status, ignored: 'any' }, records)).toEqual(ids);
  expect(filterThreadRecordRootIds(ids, makeDefaultState({ ignored: 'include' }), records)).toEqual(
    ['$herbs']
  );
});

it('searches latest replies, all tags and participant names/localparts, requiring every free-text term', () => {
  const hit = makeRecord('$hit');
  hit.presentation.latestReplyPreviewText = 'Latest itinerary';
  hit.presentation.peopleIds = ['@alice:example.org'];
  hit.status.tags = ['todo', 'some', 'more', 'backlog-secret'];
  const other = makeRecord('$other');
  other.presentation.latestReplyPreviewText = hit.presentation.latestReplyPreviewText;
  const records = new Map([
    [hit.threadRootId, hit],
    [other.threadRootId, other],
  ]);
  const displayName = (id: string) => (id === '@alice:example.org' ? 'Alice Wanderer' : undefined);
  expect(
    filterThreadRecordsBySearch(
      ['$other', '$hit'],
      'itinerary BACKLOG wanderer alice',
      records,
      displayName
    )
  ).toEqual(['$hit']);
  expect(
    filterThreadRecordsBySearch(['$other', '$hit'], 'itinerary missing', records, displayName)
  ).toEqual([]);
});

it('matches a participant localpart or display name, not the homeserver domain', () => {
  const thread = makeRecord('$thread');
  thread.presentation.peopleIds = ['@alice:example.org'];
  thread.presentation.lastSenderId = '@alice:example.org';
  thread.presentation.lastSenderDisplayName = 'Team Lead';
  const records = new Map([[thread.threadRootId, thread]]);
  const search = (text: string) =>
    filterThreadRecordsBySearch([thread.threadRootId], text, records);
  expect(search('example')).toEqual([]);
  expect(search('alice')).toEqual([thread.threadRootId]);
  expect(search('Team Lead')).toEqual([thread.threadRootId]);
});

it('ignores raw Matrix IDs supplied as member names or cached last-sender names', () => {
  const thread = makeRecord('$thread');
  const member = new RoomMember(thread.roomId, '@alice:example.org');
  const { userId } = member;
  thread.presentation.peopleIds = [userId];
  thread.presentation.lastSenderId = userId;
  const records = new Map([[thread.threadRootId, thread]]);
  const search = (text: string, displayName?: (id: string) => string | undefined) =>
    filterThreadRecordsBySearch([thread.threadRootId], text, records, displayName);

  const getMemberName = (id: string) => (id === userId ? member.name : undefined);
  expect(member.name).toBe(userId);
  expect(search('example', getMemberName)).toEqual([]);
  expect(search('alice', getMemberName)).toEqual([thread.threadRootId]);

  thread.presentation.lastSenderDisplayName = userId;
  expect(search('example')).toEqual([]);
  expect(search('alice')).toEqual([thread.threadRootId]);
});

it.each([
  ['SDK', 'Sam (@sam:example.org)', 'Sam (@colleague:example.org)'],
  ['MindRoom', 'Sam (\u2066@sam:example.org\u2069)', 'Sam (\u2066@colleague:example.org\u2069)'],
])('matches duplicate names, not their domains (%s)', (_format, samName, colleagueName) => {
  const sam = makeRecord('$sam');
  sam.presentation.peopleIds = ['@sam:example.org'];
  sam.presentation.lastSenderId = '@sam:example.org';
  sam.presentation.lastSenderDisplayName = samName;
  const colleague = makeRecord('$colleague');
  colleague.presentation.peopleIds = ['@colleague:example.org'];
  const records = new Map([
    ['$sam', sam],
    ['$colleague', colleague],
  ]);
  const search = (text: string) =>
    filterThreadRecordsBySearch(['$sam', '$colleague'], text, records, (id) =>
      id === '@colleague:example.org' ? colleagueName : undefined
    );
  expect(search('example.org')).toEqual([]);
  expect(search('Sam')).toEqual(['$sam', '$colleague']);
  expect(search('sam')).toEqual(['$sam', '$colleague']);
});

it.each(['Alice', 'Alice (@u123:remote.example)', 'Alice (\u2066@u123:remote.example\u2069)'])(
  'searches the rendered preview names with resolver label %s',
  (name) => {
    const record = makeRecord('$root');
    record.presentation.summaryText = 'Summary by @u123:remote.example';
    record.presentation.primarySummaryText = 'Primary from @u123:remote.example';
    record.presentation.recentThreadSummaryText = 'Recent for @u123:remote.example';
    record.presentation.rootPreviewText = 'Ask @u123:remote.example, please';
    record.presentation.latestReplyPreviewText = 'Reply to @unknown:other.example';
    const records = new Map([['$root', record]]);
    const search = (query: string) =>
      filterThreadRecordsBySearch(['$root'], query, records, (id) =>
        id === '@u123:remote.example' ? name : undefined
      );
    expect(search('alice')).toEqual(['$root']);
    expect(search('@unknown:other.example')).toEqual(['$root']);
    expect(search('u123')).toEqual([]);
    expect(search('remote.example')).toEqual([]);
  }
);
