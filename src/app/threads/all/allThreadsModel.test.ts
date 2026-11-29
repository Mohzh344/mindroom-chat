import { expect, it } from 'vitest';
import {
  applyThreadSearchQuery,
  createDefaultThreadFilterState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import type { ThreadWorkflowTab } from '../../event-store/threads/threadWorkflow';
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
    simpleMode: true,
    snoozeNow: 0,
    hasMindroomAgents: false,
  });
  expect(result.roomCounts.get(entry.roomId)).toBe(1);
  expect(result.scopedTotalCount).toBe(0);
  expect(result.orderedKeys).toEqual([]);
  expect(result.effectiveFilterState.scope).toEqual({ include: ['room:!gone'] });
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
  const run = (waiting: boolean, tab: ThreadWorkflowTab, thread = entry) =>
    filterAndSortMultiRoomThreads({
      entries: [thread],
      roomsById: new Map([[roomId, { name: 'Paper' }]]),
      allowedRoomIds: new Set([roomId]),
      filterState: { ...createDefaultThreadFilterState(), tab },
      simpleMode: false,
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

  const waiting = run(true, 'needsYou');
  expect(waiting.bucketCounts).toMatchObject({ needsYou: 1, later: 0 });
  expect(waiting.orderedKeys).toEqual([entry.key]);
  expect(waiting.sections).toEqual([{ id: 'needsYou', rootIds: [entry.key] }]);
  expect(waiting.nextFilterWakeTs).toBe(NOW + DAY);
  expect(run(true, 'later').orderedKeys).toEqual([]);
  const promoted = waiting.entryByKey.get(entry.key);
  expect(promoted?.threadRecord.status.hasWaitingSignal).toBe(true);
  expect(promoted?.threadRootId).toBe(entryOptions.threadRootId);
  expect(promoted?.threadRecord.threadRootId).toBe(entryOptions.threadRootId);
  expect(entry.threadRecord.status.hasWaitingSignal).toBeUndefined();

  const answered = run(false, 'later');
  expect(answered.bucketCounts).toMatchObject({ later: 1, needsYou: 0 });
  expect(answered.orderedKeys).toEqual([entry.key]);
  expect(answered.sections).toEqual([{ id: 'later', rootIds: [entry.key] }]);
  expect(answered.entryByKey.get(entry.key)).toBe(entry);

  const snoozedEntry = makeSpaceThreadEntry({ ...entryOptions, snoozedUntilTs: NOW + DAY });
  const snoozed = run(true, 'later', snoozedEntry);
  expect(snoozed.bucketCounts).toMatchObject({ later: 1, needsYou: 0 });
  expect(snoozed.sections).toEqual([{ id: 'later', rootIds: [entry.key] }]);
  expect(snoozed.entryByKey.get(snoozedEntry.key)).toBe(snoozedEntry);
});

it('uses local midnight for Today and inclusive activity cutoffs for rolling recency', () => {
  const start = new Date(2026, 4, 20).getTime();
  const roomId = '!paper:example.org';
  const entries = [
    ['$today', start],
    ['$yesterday', start - 1],
    ['$week', NOW - 7 * DAY],
    ['$month', NOW - 30 * DAY],
    ['$older', NOW - 30 * DAY - 1],
  ].map(([id, ts]) =>
    makeSpaceThreadEntry({ roomId, threadRootId: String(id), lastActivityTs: Number(ts) })
  );
  const run = (recency: 'today' | '7d' | '30d') =>
    filterAndSortMultiRoomThreads({
      entries,
      roomsById: new Map([[roomId, { name: 'Paper' }]]),
      allowedRoomIds: new Set([roomId]),
      filterState: { ...createDefaultThreadFilterState(), recency },
      simpleMode: true,
      snoozeNow: NOW,
      hasMindroomAgents: false,
    });
  const roots = (result: ReturnType<typeof run>) =>
    result.orderedKeys.map((key) => result.entryByKey.get(key)?.threadRootId);
  expect(roots(run('today'))).toEqual(['$today']);
  expect(run('today').nextFilterWakeTs).toBe(new Date(2026, 4, 21).getTime());
  expect(roots(run('7d'))).toEqual(['$today', '$yesterday', '$week']);
  expect(run('7d').nextFilterWakeTs).toBe(NOW + 1);
  expect(roots(run('30d'))).toEqual(['$today', '$yesterday', '$week', '$month']);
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
      simpleMode: true,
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
