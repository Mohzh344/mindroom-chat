import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { overlayCrossRoomTriggers } from '../../event-store/threads/threadWorkflowOverlay';
import { isRestingLater } from '../../event-store/threads/threadWorkflow';
import { parseRoomTriggersResponse } from '../../triggers/roomTriggersApi';
import { triggerRowJson } from '../../triggers/useRoomTriggers.test.shared';
import { buildCrossRoomThreadIndexEntry } from '../cross-room/crossRoomThreadIndex';
import {
  mergeMultiRoomThreadEntries,
  scanStandaloneThreadEntries,
} from './standaloneThreadEntries';
import { expect, it, vi } from 'vitest';
import {
  applyThreadSearchQuery,
  createDefaultThreadFilterState,
  type ThreadFilterState,
  type ThreadTimeFilter,
} from '../../event-store/threads/roomThreadOverviewModel';
import type { ThreadSearchRoom } from './crossRoomThreadMatch';
import { makeSpaceThreadEntry } from './allThreads.test.shared';
import { filterAndSortMultiRoomThreads } from './allThreadsModel';
import { makeFakeRoom } from './test-utils/fakeRoom';

it('does not turn an undecrypted room audit into a zero-reply thread in All Threads', () => {
  const roomId = '!garden:example.org';
  const sender = '@sample:example.org';
  const encrypted = (id: string, flag: string) =>
    new MatrixEvent({
      event_id: id,
      room_id: roomId,
      sender,
      origin_server_ts: Date.now(),
      type: 'm.room.encrypted',
      content: { ciphertext: 'sample', [flag]: true },
    });
  const room = makeFakeRoom(roomId, 'Garden', {
    timelineEvents: [
      encrypted('$silent-audit', 'io.mindroom.silent_scheduled'),
      encrypted('$quiet-message', 'io.mindroom.suppress_push'),
    ],
  });
  expect(
    scanStandaloneThreadEntries(room, sender).entries.map((entry) => entry.threadRootId)
  ).toEqual(['$quiet-message']);
});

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
  expect(answered.sections).toEqual([
    { id: 'needsYou', rootIds: [] },
    { id: 'later', rootIds: [entry.key] },
  ]);
  expect(answered.entryByKey.get(entry.key)).toBe(entry);

  const snoozedEntry = makeSpaceThreadEntry({ ...entryOptions, snoozedUntilTs: NOW + DAY });
  const snoozed = run(true, snoozedEntry);
  expect(snoozed.sections).toEqual(answered.sections);
  expect(snoozed.entryByKey.get(snoozedEntry.key)).toBe(snoozedEntry);
});

it('treats triggers as Later, not scheduled, for indexed and zero-reply roots alike', () => {
  const roomId = '!workshop:example.org';
  const opts = { roomId, lastActivityTs: NOW };
  const indexed = makeSpaceThreadEntry({ ...opts, threadRootId: '$indexed' });
  const unread = makeSpaceThreadEntry({ ...opts, threadRootId: '$unread', isUnread: true });
  const standalone = makeSpaceThreadEntry({ ...opts, threadRootId: '$standalone', replyCount: 0 });
  const room = { roomId } as Room;
  const raw = mergeMultiRoomThreadEntries(
    new Map([
      [indexed.key, indexed],
      [unread.key, unread],
    ]),
    new Map([[roomId, { room, entries: [standalone] }]]),
    new Map([[roomId, room]])
  );
  const expiresAt = NOW + 500;
  const triggers = new Map([
    [
      roomId,
      parseRoomTriggersResponse({
        triggers: raw.map(({ threadRootId }) =>
          triggerRowJson({
            target_room_id: roomId,
            target_thread_id: threadRootId,
            expires_at: expiresAt,
          })
        ),
      })!,
    ],
  ]);
  const all = overlayCrossRoomTriggers(raw, triggers, NOW);
  // A trigger can make a room eligible for signal subscriptions with no schedules at all.
  expect(
    all.filter(({ threadRecord }) => isRestingLater(threadRecord.status, NOW)).map(({ key }) => key)
  ).toEqual([indexed.key, standalone.key]);
  const run = (now: number, waiting = false, filterState = createDefaultThreadFilterState()) =>
    filterAndSortMultiRoomThreads({
      entries: overlayCrossRoomTriggers(raw, triggers, now),
      roomsById: new Map([[roomId, { name: 'Workshop' }]]),
      allowedRoomIds: new Set([roomId]),
      filterState,
      hasMindroomAgents: true,
      groupSections: true,
      snoozeNow: now,
      signalsOf: (entry) => ({
        mentionedMe: false,
        newCount: 0,
        newSenderIds: [],
        automation: false,
        pendingQuestion:
          waiting && entry.key === indexed.key
            ? {
                eventId: '$question',
                senderId: '@mindroom_helper:example.org',
                text: 'Continue?',
                options: [],
              }
            : undefined,
      }),
    });
  const resting = run(NOW);
  expect(resting.sections.find(({ id }) => id === 'later')?.rootIds).toEqual([
    indexed.key,
    standalone.key,
  ]);
  expect(resting.sections.find(({ id }) => id === 'needsYou')?.rootIds).toEqual([unread.key]);
  expect(resting.entryByKey.get(standalone.key)?.threadRecord.status).toMatchObject({
    activeTriggerCount: 1,
    activeTriggerDescriptions: ['Design triage'],
    scheduledTaskCount: 0,
  });
  expect(
    run(NOW, false, { ...createDefaultThreadFilterState(), scheduled: 'include' }).orderedKeys
  ).toEqual([]);
  const waiting = run(NOW, true);
  expect(waiting.sections.find(({ id }) => id === 'later')?.rootIds).toEqual([standalone.key]);
  expect(waiting.sections.find(({ id }) => id === 'needsYou')?.rootIds).toContain(indexed.key);
  expect(
    run(NOW, true, { ...createDefaultThreadFilterState(), waiting: 'include' }).orderedKeys
  ).toEqual([indexed.key]);
  expect(run(expiresAt).sections.find(({ id }) => id === 'later')).toBeUndefined();
  expect(run(expiresAt).entryByKey.get(indexed.key)).toBe(indexed);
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
    { id: 'needsYou', rootIds: [] },
    { id: 'later', rootIds: [entries[1]!.key] },
    { id: 'done', rootIds: [entries[0]!.key] },
  ]);
  const runGrouped = (filters: Partial<ThreadFilterState>) =>
    filterAndSortMultiRoomThreads({
      ...options,
      groupSections: true,
      filterState: { ...filterState, ...filters },
    });
  expect(runGrouped({ resolved: 'include' }).sections).toEqual([grouped.sections[2]]);
  expect(runGrouped({ freeText: 'no match' })).toMatchObject({ orderedKeys: [], sections: [] });
});

it('matches free text in the room and thread before reading waiting signals', () => {
  const roomId = '!sketches:example.org';
  const hit = makeSpaceThreadEntry({ roomId, threadRootId: '$hit', searchableText: 'release' });
  const miss = makeSpaceThreadEntry({ roomId, threadRootId: '$miss', searchableText: 'draft' });
  const signalsOf = vi.fn(() => undefined);
  const result = filterAndSortMultiRoomThreads({
    entries: [hit, miss],
    roomsById: new Map([[roomId, { name: 'Sketch book' }]]),
    allowedRoomIds: new Set([roomId]),
    filterState: {
      ...createDefaultThreadFilterState(),
      freeText: '  Sketch   RELEASE  ',
      waiting: 'exclude',
    },
    hasMindroomAgents: false,
    snoozeNow: NOW,
    signalsOf,
  });
  expect(result.orderedKeys).toEqual([hit.key]);
  expect(signalsOf.mock.calls).toEqual([[hit]]);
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
  expect(select('from:@mindroom_paper:example.org')).toEqual(['$agent']);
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

it('intersects extended free text with structured All Threads filters', () => {
  const roomId = '!garden:example.org';
  const hit = makeSpaceThreadEntry({
    roomId,
    threadRootId: '$hit',
    isUnread: true,
    latestReplyPreviewText: 'Latest itinerary',
    tags: ['one', 'two', 'three', 'overflow-tag'],
    rootSenderId: '@root:example.org',
    participantIds: ['@alice:example.org'],
  });
  const other = makeSpaceThreadEntry({ ...hit, threadRootId: '$other', isUnread: false });
  const filterState = applyThreadSearchQuery(
    createDefaultThreadFilterState(),
    'is:unread in:garden itinerary Overflow-tag root alice wanderer',
    true,
    { crossRoom: true }
  );
  expect(filterState.freeText).toBe('itinerary Overflow-tag root alice wanderer');
  const result = filterAndSortMultiRoomThreads({
    entries: [other, hit],
    roomsById: new Map([[roomId, { name: 'Garden' }]]),
    allowedRoomIds: new Set([roomId]),
    filterState,
    hasMindroomAgents: true,
    snoozeNow: NOW,
    userDisplayName: (id) => (id === '@alice:example.org' ? 'Alice Wanderer' : undefined),
  });
  expect(result.orderedKeys).toEqual([hit.key]);
});

it.each([
  ['SDK', 'Sam (@sam:example.org)', 'Sam (@colleague:example.org)'],
  ['MindRoom', 'Sam (\u2066@sam:example.org\u2069)', 'Sam (\u2066@colleague:example.org\u2069)'],
])('keeps suffixes out of free text, not from: (%s)', (_format, samName, colleagueName) => {
  const roomId = '!garden:example.org';
  const sam = makeSpaceThreadEntry({
    roomId,
    threadRootId: '$sam',
    rootSenderId: '@sam:example.org',
    lastSenderDisplayName: samName,
  });
  const colleague = makeSpaceThreadEntry({
    roomId,
    threadRootId: '$colleague',
    rootSenderId: '@colleague:example.org',
  });
  const search = (query: string) =>
    new Set(
      filterAndSortMultiRoomThreads({
        entries: [sam, colleague],
        roomsById: new Map([[roomId, { name: 'Garden' }]]),
        allowedRoomIds: new Set([roomId]),
        filterState: applyThreadSearchQuery(createDefaultThreadFilterState(), query, false, {
          crossRoom: true,
        }),
        hasMindroomAgents: false,
        snoozeNow: NOW,
        userDisplayName: (id) => (id === colleague.rootSenderId ? colleagueName : undefined),
      }).orderedKeys
    );
  expect(search('example.org')).toEqual(new Set());
  expect(search('Sam')).toEqual(new Set([sam.key, colleague.key]));
  expect(search('sam')).toEqual(new Set([sam.key, colleague.key]));
  expect(search(`from:"${samName}"`)).toEqual(new Set([sam.key]));
  expect(search('from:@sam:example.org')).toEqual(new Set([sam.key]));
});

it('searches newly hydrated names in previews without rebuilding the thread index', () => {
  const roomId = '!garden:example.org';
  const viewer = '@me:example.org';
  const mentioned = '@u123:remote.example';
  const room = new Room(
    roomId,
    createClient({ baseUrl: 'https://example.org', userId: viewer }),
    viewer
  );
  const root = new MatrixEvent({
    event_id: '$root',
    room_id: roomId,
    sender: '@author:example.org',
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: `Ask ${mentioned}.` },
  });
  const entry = buildCrossRoomThreadIndexEntry({
    room,
    threadRootId: '$root',
    threadRootEvent: root,
  })!;
  expect(entry.searchableText).toContain(mentioned);
  expect(entry.threadRecord.presentation.peopleIds).not.toContain(mentioned);

  const search = (freeText: string) =>
    filterAndSortMultiRoomThreads({
      entries: [entry],
      roomsById: new Map([[roomId, { name: 'Garden', room }]]),
      allowedRoomIds: new Set([roomId]),
      filterState: { ...createDefaultThreadFilterState(), freeText },
      hasMindroomAgents: false,
      snoozeNow: NOW,
    }).orderedKeys;
  expect(search('Alice')).toEqual([]);
  expect(search('remote.example')).toEqual([entry.key]);

  room.currentState.setStateEvents([
    new MatrixEvent({
      room_id: roomId,
      type: 'm.room.member',
      state_key: mentioned,
      sender: mentioned,
      content: { membership: 'join', displayname: 'Alice' },
    }),
  ]);
  expect(search('Alice')).toEqual([entry.key]);
  expect(search('remote.example')).toEqual([]);
});

it('keeps a non-member mention searchable by MXID even when a global profile is known', () => {
  const roomId = '!garden:example.org';
  const mentioned = '@u123:remote.example';
  const entry = makeSpaceThreadEntry({
    roomId,
    threadRootId: '$mention',
    rootSenderId: '@author:example.org',
    rootPreviewText: `Ask ${mentioned}.`,
  });
  const room = { getMember: () => null } as unknown as Room;
  const search = (freeText: string) =>
    filterAndSortMultiRoomThreads({
      entries: [entry],
      roomsById: new Map([[roomId, { name: 'Garden', room }]]),
      allowedRoomIds: new Set([roomId]),
      filterState: { ...createDefaultThreadFilterState(), freeText },
      hasMindroomAgents: false,
      snoozeNow: NOW,
      userDisplayName: (id) => (id === mentioned ? 'Alice' : undefined),
    }).orderedKeys;
  expect(search('u123')).toEqual([entry.key]);
  expect(search('Alice')).toEqual([]);
});
