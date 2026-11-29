import { expect, it } from 'vitest';
import {
  applyThreadSearchQuery,
  createDefaultThreadFilterState,
  type ThreadFilterState,
  type ThreadTimeFilter,
} from '../../event-store/threads/roomThreadOverviewModel';
import type { ThreadSearchRoom } from './crossRoomThreadMatch';
import { makeSpaceThreadEntry } from './allThreads.test.shared';
import { filterAndSortMultiRoomThreads, resolveComposerTargetRoom } from './allThreadsModel';

it('keeps catalog counts for the picker but returns no cards or scoped counts when no rooms survive', () => {
  const entry = makeSpaceThreadEntry({ roomId: '!sample', threadRootId: '$sample' });
  const result = filterAndSortMultiRoomThreads({
    entries: [entry],
    roomsById: new Map([[entry.roomId, { name: 'Sample' }]]),
    allowedRoomIds: new Set(),
    filterState: { ...createDefaultThreadFilterState(), scope: { include: ['room:!gone'] } },
    snoozeNow: 0,
    hasMindroomAgents: false,
  });
  expect(result.roomCounts.get(entry.roomId)).toBe(1);
  expect(result.scopedTotalCount).toBe(0);
  expect(result.orderedKeys).toEqual([]);
  expect(result.effectiveFilterState.scope).toEqual({ include: ['room:!gone'] });
});

it('counts ignored threads separately and hides them even when pinned in grouped view', () => {
  const roomId = '!garden:example.org';
  const hidden = makeSpaceThreadEntry({
    roomId,
    threadRootId: '$potatoes',
    tags: ['beds'],
    isUnread: true,
  });
  const shown = makeSpaceThreadEntry({ roomId, threadRootId: '$sage', tags: ['herbs'] });
  const run = (filterState: ThreadFilterState) =>
    filterAndSortMultiRoomThreads({
      entries: [hidden, shown],
      roomsById: new Map([[roomId, { name: 'Garden' }]]),
      allowedRoomIds: new Set([roomId]),
      filterState,
      snoozeNow: 0,
      hasMindroomAgents: true,
      groupSections: true,
      pinnedKeys: [hidden.key],
      isThreadIgnored: (entry) => entry === hidden,
    });
  const defaults = createDefaultThreadFilterState();
  const active = run(defaults);
  expect(active).toMatchObject({
    ignoredCount: 1,
    scopedTotalCount: 1,
    tagCounts: { herbs: 1 },
    statusCounts: { unread: 0 },
    orderedKeys: [shown.key],
  });
  expect(active.tagCounts).not.toHaveProperty('beds');
  expect(active.roomCounts.get(roomId)).toBe(1);
  expect(active.sections.flatMap(({ rootIds }) => rootIds)).toEqual([shown.key]);

  const only = run({ ...defaults, ignored: 'include' });
  expect(only.orderedKeys).toEqual([hidden.key]);
  expect(only.entryByKey.get(hidden.key)?.threadRecord.status.isIgnored).toBe(true);
  expect(only.roomCounts.get(roomId)).toBe(2);
  expect(hidden.threadRecord.status.isIgnored).toBeUndefined();
});

it('never picks an out-of-scope room when no allowed room is sendable or when a draft is parked', () => {
  const activeRoomIds = ['!active'];
  const currentTargetRoomId = '!excluded';
  expect(
    resolveComposerTargetRoom({
      activeRoomIds,
      sendableRoomIds: [currentTargetRoomId],
      hasDraft: false,
    })
  ).toEqual({ targetRoomId: undefined, destinationRoomIds: [] });
  const options = {
    activeRoomIds,
    currentTargetRoomId,
    sendableRoomIds: [currentTargetRoomId, '!active'],
  };
  expect(resolveComposerTargetRoom({ ...options, hasDraft: true })).toEqual({
    targetRoomId: undefined,
    destinationRoomIds: activeRoomIds,
  });
  expect(resolveComposerTargetRoom({ ...options, hasDraft: false })).toEqual({
    targetRoomId: '!active',
    destinationRoomIds: activeRoomIds,
  });
});

it('parks a draft when its room is still in scope but stops allowing posts', () => {
  expect(
    resolveComposerTargetRoom({
      activeRoomIds: ['!original', '!alternative'],
      currentTargetRoomId: '!original',
      sendableRoomIds: ['!alternative'],
      hasDraft: true,
    })
  ).toEqual({ targetRoomId: undefined, destinationRoomIds: ['!alternative'] });
});

const NOW = new Date(2026, 4, 20, 15, 23).getTime();
const DAY = 86400e3;

it('moves a read scheduled thread from Later to Needs you until its question is answered, unless snoozed', () => {
  const roomId = '!paper:example.org';
  const entryOptions = {
    roomId,
    threadRootId: '$paper',
    lastActivityTs: NOW - 6 * DAY,
    scheduledTaskCount: 1,
    nextScheduledTs: NOW + DAY,
  };
  const entry = makeSpaceThreadEntry(entryOptions);
  const question = {
    eventId: '$question',
    senderId: '@mindroom_paper:example.org',
    text: 'Use this draft?',
    options: [{ key: '👍', label: 'Yes' }],
  };
  const run = (waiting: boolean, thread = entry) =>
    filterAndSortMultiRoomThreads({
      entries: [thread],
      roomsById: new Map([[roomId, { name: 'Paper' }]]),
      allowedRoomIds: new Set([roomId]),
      filterState: createDefaultThreadFilterState(),
      hasMindroomAgents: true,
      groupSections: true,
      snoozeNow: NOW,
      signalsOf: () => ({
        mentionedMe: false,
        newCount: 0,
        newSenderIds: [],
        automation: false,
        pendingQuestion: waiting ? question : undefined,
        waitsUntil: waiting ? NOW + DAY : undefined,
      }),
    });

  const waiting = run(true);
  expect(waiting.orderedKeys).toEqual([entry.key]);
  expect(waiting.sections).toEqual([{ id: 'needsYou', rootIds: [entry.key] }]);
  expect(waiting.nextFilterWakeTs).toBe(NOW + DAY);
  const promoted = waiting.entryByKey.get(entry.key);
  expect(promoted?.threadRecord.status.hasWaitingSignal).toBe(true);
  expect(promoted?.threadRootId).toBe(entryOptions.threadRootId);
  expect(promoted?.threadRecord.threadRootId).toBe(entryOptions.threadRootId);
  expect(entry.threadRecord.status.hasWaitingSignal).toBeUndefined();

  const answered = run(false);
  expect(answered.orderedKeys).toEqual([entry.key]);
  expect(answered.sections).toEqual([{ id: 'later', rootIds: [entry.key] }]);
  expect(answered.entryByKey.get(entry.key)).toBe(entry);

  const snoozedEntry = makeSpaceThreadEntry({ ...entryOptions, snoozedUntilTs: NOW + DAY });
  const snoozed = run(true, snoozedEntry);
  expect(snoozed.sections).toEqual([{ id: 'later', rootIds: [entry.key] }]);
  expect(snoozed.entryByKey.get(snoozedEntry.key)).toBe(snoozedEntry);
});

it('matches rolling Time filters at their inclusive and exclusive activity cutoffs', () => {
  const roomId = '!paper:example.org';
  const entries = [
    ['$today', NOW - DAY],
    ['$olderThanToday', NOW - DAY - 1],
    ['$week', NOW - 7 * DAY],
    ['$month', NOW - 30 * DAY],
    ['$older', NOW - 30 * DAY - 1],
  ].map(([id, ts]) =>
    makeSpaceThreadEntry({ roomId, threadRootId: String(id), lastActivityTs: Number(ts) })
  );
  const run = (time: ThreadTimeFilter, filterNow = NOW) => {
    const result = filterAndSortMultiRoomThreads({
      entries,
      roomsById: new Map([[roomId, { name: 'Paper' }]]),
      allowedRoomIds: new Set([roomId]),
      filterState: { ...createDefaultThreadFilterState(), time },
      snoozeNow: NOW,
      filterNow,
      hasMindroomAgents: false,
    });
    return result.orderedKeys.map((key) => result.entryByKey.get(key)?.threadRootId);
  };
  expect(run({ kind: 'within', days: 1 })).toEqual(['$today']);
  expect(run({ kind: 'within', days: 1 }, NOW + 1)).toEqual([]);
  expect(run({ kind: 'within', days: 7 })).toEqual(['$today', '$olderThanToday', '$week']);
  expect(run({ kind: 'within', days: 30 })).toEqual([
    '$today',
    '$olderThanToday',
    '$week',
    '$month',
  ]);
  expect(run({ kind: 'olderThan', days: 7 })).toEqual(['$month', '$older']);
  expect(run({ kind: 'olderThan', days: 7 }, NOW + 1)).toEqual(['$week', '$month', '$older']);
});

it('lifts List exclusions in groups without changing the stored visibility or Time', () => {
  const roomId = '!paper:example.org';
  const entries = [
    makeSpaceThreadEntry({
      roomId,
      threadRootId: '$done',
      isResolved: true,
      lastActivityTs: NOW - 1,
    }),
    makeSpaceThreadEntry({
      roomId,
      threadRootId: '$later',
      snoozedUntilTs: NOW + DAY,
      lastActivityTs: NOW - 2,
    }),
    makeSpaceThreadEntry({
      roomId,
      threadRootId: '$old',
      isResolved: true,
      lastActivityTs: NOW - 8 * DAY,
    }),
  ];
  const filterState: ThreadFilterState = {
    ...createDefaultThreadFilterState(),
    resolved: 'exclude',
    snoozed: 'exclude',
    time: { kind: 'within', days: 7 },
  };
  const options = {
    entries,
    roomsById: new Map([[roomId, { name: 'Paper' }]]),
    allowedRoomIds: new Set([roomId]),
    filterState,
    snoozeNow: NOW,
    hasMindroomAgents: true,
  };
  expect(filterAndSortMultiRoomThreads(options).orderedKeys).toEqual([]);
  const grouped = filterAndSortMultiRoomThreads({ ...options, groupSections: true });
  expect(grouped.effectiveFilterState).toBe(filterState);
  expect(grouped.sections).toEqual([
    { id: 'later', rootIds: [entries[1]!.key] },
    { id: 'done', rootIds: [entries[0]!.key] },
  ]);
});

it('intersects symbolic room and sender terms with DM, waiting and agent predicates', () => {
  const dm = '!dm:example.org';
  const agentDm = '!agent-dm:example.org';
  const room = '!paper:example.org';
  const me = '@reader:example.org';
  const peer = '@peer:example.org';
  const entries = [
    makeSpaceThreadEntry({
      roomId: dm,
      threadRootId: '$dm',
      rootSenderId: peer,
      participantIds: [me],
      lastActivityTs: NOW + 1,
    }),
    makeSpaceThreadEntry({
      roomId: agentDm,
      threadRootId: '$agentDm',
      rootSenderId: me,
      lastActivityTs: NOW + 2,
    }),
    makeSpaceThreadEntry({
      roomId: room,
      threadRootId: '$agent',
      rootSenderId: '@mindroom_paper:example.org',
      lastActivityTs: NOW + 3,
    }),
    makeSpaceThreadEntry({
      roomId: room,
      threadRootId: '$foreign',
      rootSenderId: '@mindroom_paper:elsewhere.test',
      lastActivityTs: NOW + 4,
    }),
  ];
  const withApproval = entries[1]!;
  withApproval.threadRecord.status.hasBackgroundApproval = true;
  const catalog = new Map<string, ThreadSearchRoom>([
    [dm, { name: 'Notebook Pal', kind: 'dm' }],
    [agentDm, { name: 'Paper Helper', kind: 'agent-dm' }],
    [
      room,
      { name: 'Sketches', kind: 'room', searchNames: ['Paper Workshop', '#drafts:example.org'] },
    ],
  ]);
  const select = (query: string, extra?: Partial<ThreadFilterState>) => {
    const filterState = {
      ...applyThreadSearchQuery(createDefaultThreadFilterState(), query, false, {
        crossRoom: true,
      }),
      ...extra,
    };
    const result = filterAndSortMultiRoomThreads({
      entries,
      roomsById: catalog,
      allowedRoomIds: new Set(catalog.keys()),
      filterState,
      hasMindroomAgents: false,
      snoozeNow: NOW,
      viewerUserId: me,
      userDisplayName: (id) => (id === peer ? 'Sample Person' : undefined),
    });
    return result.orderedKeys.map((key) => result.entryByKey.get(key)?.threadRootId);
  };
  expect(select('is:dm from:me from:"Sample Person" -in:"Paper Helper"')).toEqual(['$dm']);
  expect(select('in:"Paper Workshop" in:#drafts -from:elsewhere.test')).toEqual(['$agent']);
  expect(select('in:!paper:example.org -is:dm')).toEqual(['$foreign', '$agent']);
  expect(select('is:dm is:waiting')).toEqual(['$agentDm']);
  expect(select('is:dm -is:waiting')).toEqual(['$dm']);
  expect(select('', { agent: 'include' })).toEqual(['$agent', '$agentDm']);
  expect(select('', { agent: 'exclude' })).toEqual(['$foreign', '$dm']);
});

it('returns needsYouActivityTs for grouped sections regardless of List sort direction', () => {
  const roomId = '!garden:example.org';
  const olderTs = NOW - 2 * 24 * 60 * 60 * 1000;
  const recentTs = NOW - 60_000;
  const entries = [
    makeSpaceThreadEntry({
      roomId,
      threadRootId: '$older',
      isUnread: true,
      lastActivityTs: olderTs,
    }),
    makeSpaceThreadEntry({
      roomId,
      threadRootId: '$recent',
      isUnread: true,
      lastActivityTs: recentTs,
    }),
  ];
  const roomsById = new Map<string, ThreadSearchRoom>([[roomId, { name: 'Garden', kind: 'room' }]]);
  const result = filterAndSortMultiRoomThreads({
    entries,
    roomsById,
    allowedRoomIds: new Set([roomId]),
    filterState: { ...createDefaultThreadFilterState(), sortDirection: 'asc' },
    hasMindroomAgents: true,
    groupSections: true,
    snoozeNow: NOW,
  });
  expect(result.needsYouActivityTs).toEqual(
    new Map([
      [entries[0]!.key, olderTs],
      [entries[1]!.key, recentTs],
    ])
  );
});
