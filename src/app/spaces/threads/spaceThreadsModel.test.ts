import { describe, expect, it, vi } from 'vitest';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { MINDROOM_THREAD_TAGS_EVENT } from '../../event-store/threads/threadTags';
import { MINDROOM_SCHEDULED_TASK_EVENT } from '../../matrix/protocol/scheduledTaskContract';
import { MINDROOM_ACTIVE_RUNS_EVENT } from '../../matrix/protocol/activeRunsContract';
import {
  createDefaultThreadFilterState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { QUIET_AFTER_MS } from '../../event-store/threads/threadWorkflow';
import { getOrderedSpaceEntries } from '../../navigation/spaceRoomSections';
import { filterAndSortMultiRoomThreads } from '../../threads/all/allThreadsModel';
import {
  makeSpaceThreadEntry,
  SPACE_THREADS_TEST_NOW as NOW,
} from '../../threads/all/allThreads.test.shared';
import { getRoomAccentColor } from '../../threads/all/roomAccent';
import {
  mergeMultiRoomThreadEntries,
  scanStandaloneThreadEntries,
} from '../../threads/all/standaloneThreadEntries';
import { makeFakeRoom } from '../../threads/all/test-utils/fakeRoom';
import type { CrossRoomThreadIndexEntry } from '../../threads/cross-room/crossRoomThreadIndex';
import type { CompactThreadSectionId } from '../../threads/overview/compactThreadSections';

const collectSpaceThreadEntries = (
  indexed: ReadonlyMap<string, CrossRoomThreadIndexEntry>,
  rooms: readonly Room[],
  userId: string,
  ignored?: ReadonlySet<string>
) => {
  const standalone = new Map(
    rooms.map((room) => [room.roomId, { room, entries: scanStandaloneThreadEntries(room, userId) }])
  );
  return mergeMultiRoomThreadEntries(indexed, standalone, standalone, ignored);
};

const ROOM_A = '!alpha:example.org';
const ROOM_B = '!beta:example.org';
const ROOM_OUTSIDE = '!outside:example.org';

const roomsById = new Map([
  [ROOM_A, { name: 'Engineering' }],
  [ROOM_B, { name: 'Design' }],
]);

const runFilter = (
  entries: CrossRoomThreadIndexEntry[],
  overrides: {
    selectedRoomIds?: ReadonlySet<string>;
    filterState?: Partial<ThreadFilterState>;
    hasMindroomAgents?: boolean;
    groupSections?: boolean;
    sectionOrder?: readonly CompactThreadSectionId[];
    pinnedKeys?: readonly string[];
  } = {}
) =>
  filterAndSortMultiRoomThreads({
    entries,
    roomsById,
    allowedRoomIds: overrides.selectedRoomIds ?? new Set(roomsById.keys()),
    filterState: { ...createDefaultThreadFilterState(), ...overrides.filterState },
    snoozeNow: NOW,
    hasMindroomAgents: overrides.hasMindroomAgents ?? true,
    groupSections: overrides.groupSections ?? false,
    sectionOrder: overrides.sectionOrder,
    pinnedKeys: overrides.pinnedKeys,
  });

const rootIdsOf = (result: ReturnType<typeof runFilter>) =>
  result.orderedKeys.map((key) => result.entryByKey.get(key)?.threadRootId);

const makeEvent = (id: string, body: string, sender = '@alice:example.org') => ({
  getId: () => id,
  getType: () => 'm.room.message',
  getContent: () => ({ msgtype: 'm.text', body }),
  getSender: () => sender,
  getTs: () => NOW,
  getRelation: () => undefined,
  getUnsigned: () => ({}),
  replacingEvent: () => null,
  isRedacted: () => false,
});

describe('spaceThreadsModel', () => {
  it('keeps 0-reply roots, counts rooms, and supports 1-room downselect', () => {
    const entries = [
      makeSpaceThreadEntry({
        roomId: ROOM_A,
        threadRootId: '$a1',
        replyCount: 0,
        lastActivityTs: NOW - 10,
      }),
      makeSpaceThreadEntry({
        roomId: ROOM_A,
        threadRootId: '$a2',
        replyCount: 3,
        lastActivityTs: NOW - 30,
      }),
      makeSpaceThreadEntry({
        roomId: ROOM_B,
        threadRootId: '$b1',
        replyCount: 2,
        lastActivityTs: NOW - 20,
      }),
    ];

    const all = runFilter(entries);
    expect(rootIdsOf(all)).toEqual(['$a1', '$b1', '$a2']);
    expect(all.scopedTotalCount).toBe(3);
    expect(all.scopedRecords.size).toBe(3);
    expect(all.effectiveFilterState.scope).toBeUndefined();
    expect(all.roomCounts.get(ROOM_A)).toBe(2);
    expect(all.roomCounts.get(ROOM_B)).toBe(1);
    expect(all.roomCounts.has(ROOM_OUTSIDE)).toBe(false);

    const scope = { include: [`room:${ROOM_B}` as const] };
    const onlyB = runFilter(entries, {
      selectedRoomIds: new Set([ROOM_B]),
      filterState: { scope },
    });
    expect(rootIdsOf(onlyB)).toEqual(['$b1']);
    expect(onlyB.scopedTotalCount).toBe(1);
    expect(onlyB.scopedRecords.size).toBe(1);
    expect(onlyB.effectiveFilterState.scope).toEqual(scope);
    expect(onlyB.roomCounts.get(ROOM_A)).toBe(2);
  });

  it('filters by status, tags, forMe, people, and search across text and room name', () => {
    const entries = [
      makeSpaceThreadEntry({
        roomId: ROOM_A,
        threadRootId: '$needs',
        summaryText: 'Fix CI pipeline',
        tags: ['urgent'],
        isForUser: true,
        rootSenderId: '@alice:example.org',
        participantIds: ['@alice:example.org'],
        lastActivityTs: NOW - 5,
      }),
      makeSpaceThreadEntry({
        roomId: ROOM_A,
        threadRootId: '$working',
        summaryText: 'Generate release notes',
        isStreaming: true,
        tags: ['release'],
        rootSenderId: '@bob:example.org',
        participantIds: ['@bob:example.org'],
        lastActivityTs: NOW - 15,
      }),
      makeSpaceThreadEntry({
        roomId: ROOM_B,
        threadRootId: '$later',
        summaryText: 'Logo review',
        snoozedUntilTs: NOW + 60_000,
        rootSenderId: '@carol:example.org',
        participantIds: ['@carol:example.org'],
        lastActivityTs: NOW - 25,
      }),
      makeSpaceThreadEntry({
        roomId: ROOM_B,
        threadRootId: '$done',
        summaryText: 'Icon export',
        isResolved: true,
        tags: ['urgent'],
        rootSenderId: '@alice:example.org',
        participantIds: ['@alice:example.org'],
        lastActivityTs: NOW - 35,
      }),
    ];

    const baseline = runFilter(entries);
    expect(baseline.tagCounts).toEqual({ urgent: 2, release: 1 });

    expect(rootIdsOf(runFilter(entries, { filterState: { streaming: 'include' } }))).toEqual([
      '$working',
    ]);
    expect(
      rootIdsOf(runFilter(entries, { filterState: { tags: new Map([['urgent', 'include']]) } }))
    ).toEqual(['$needs', '$done']);
    expect(rootIdsOf(runFilter(entries, { filterState: { forMe: true } }))).toEqual(['$needs']);
    expect(
      rootIdsOf(runFilter(entries, { filterState: { people: ['@bob:example.org'] } }))
    ).toEqual(['$working']);
    // Search matches room name + thread text together.
    expect(rootIdsOf(runFilter(entries, { filterState: { freeText: 'design logo' } }))).toEqual([
      '$later',
    ]);
    expect(
      rootIdsOf(runFilter(entries, { filterState: { resolved: 'include', freeText: 'icon' } }))
    ).toEqual(['$done']);
  });

  it('keeps duplicate roots room-scoped when grouping pins and forwards the next Quiet wake', () => {
    const staleTs = NOW - QUIET_AFTER_MS - 1_000;
    const shared = { threadRootId: '$shared', replyCount: 0, lastActivityTs: staleTs };
    const pinned = makeSpaceThreadEntry({ roomId: ROOM_A, ...shared });
    const unpinned = makeSpaceThreadEntry({ roomId: ROOM_B, ...shared });
    const recent = makeSpaceThreadEntry({
      roomId: ROOM_A,
      threadRootId: '$recent',
      replyCount: 0,
      lastActivityTs: NOW - 1_000,
    });

    const grouped = runFilter([pinned, unpinned, recent], {
      groupSections: true,
      pinnedKeys: [pinned.key],
      sectionOrder: ['quiet', 'needsYou'],
    });
    expect(grouped.sections).toEqual([
      { id: 'quiet', rootIds: [unpinned.key] },
      { id: 'needsYou', rootIds: [pinned.key, recent.key] },
    ]);
    expect(grouped.nextQuietWakeTs).toBe(recent.lastActivityTs + QUIET_AFTER_MS);
  });

  it('sorts ascending across multiple surviving entries and excludes resolved threads', () => {
    const entries = [
      makeSpaceThreadEntry({ roomId: ROOM_A, threadRootId: '$newer', lastActivityTs: NOW - 50 }),
      makeSpaceThreadEntry({ roomId: ROOM_B, threadRootId: '$older', lastActivityTs: NOW - 200 }),
      makeSpaceThreadEntry({
        roomId: ROOM_B,
        threadRootId: '$resolved',
        lastActivityTs: NOW,
        isResolved: true,
      }),
    ];

    const asc = runFilter(entries, {
      filterState: { sortDirection: 'asc', resolved: 'exclude' },
    });
    expect(rootIdsOf(asc)).toEqual(['$older', '$newer']);
  });

  it('returns deterministic accent colors, scopes to space rooms, and merges 0-reply live roots once', () => {
    expect(getRoomAccentColor(ROOM_A)).toBe(getRoomAccentColor(ROOM_A));
    expect(getRoomAccentColor(ROOM_A)).toMatch(/^#[0-9a-f]{6}$/i);

    const indexedEntry = makeSpaceThreadEntry({ roomId: ROOM_A, threadRootId: '$existing' });
    const outsideEntry = makeSpaceThreadEntry({ roomId: ROOM_OUTSIDE, threadRootId: '$x1' });
    const fakeRoom = makeFakeRoom(ROOM_A, 'Engineering', {
      timelineEvents: [makeEvent('$existing', 'Already indexed'), makeEvent('$fresh', 'Brand new')],
    });

    const merged = collectSpaceThreadEntries(
      new Map([
        [indexedEntry.key, indexedEntry],
        [outsideEntry.key, outsideEntry],
      ]),
      [fakeRoom],
      '@alice:example.org'
    );
    expect(merged.map((e) => e.threadRootId)).toEqual(['$existing', '$fresh']);
  });

  it('reads tag, scheduled, and active-run state once per room for standalone roots and preserves metadata', () => {
    const now = Date.now();
    const agentId = '@mindroom_bot:example.org';
    const userId = '@alice:example.org';
    const liveStateEvents = vi.fn((type: string, stateKey?: string): unknown => {
      if (stateKey !== undefined) return null;
      return type === MINDROOM_THREAD_TAGS_EVENT
        ? [
            {
              getSender: () => userId,
              getStateKey: () => '$s1',
              getTs: () => NOW,
              isRedacted: () => false,
              getContent: () => ({ tags: { urgent: { set_by: userId, set_at: NOW } } }),
            },
          ]
        : [];
    });
    const currentStateEvents = vi.fn((type: string, stateKey?: string): unknown => {
      if (stateKey !== undefined) return null;
      if (type === MINDROOM_SCHEDULED_TASK_EVENT) {
        return [
          {
            getSender: () => agentId,
            getStateKey: () => 'task-1',
            getContent: () => ({
              status: 'pending',
              thread_id: '$s2',
              execute_at: '2099-01-01T00:00:00Z',
            }),
          },
        ];
      }
      if (type === MINDROOM_ACTIVE_RUNS_EVENT) {
        return [
          {
            getSender: () => agentId,
            getStateKey: () => agentId,
            getTs: () => now,
            isRedacted: () => false,
            getContent: () => ({ version: 1, updated_at: now, threads: [{ thread_id: '$s3' }] }),
          },
        ];
      }
      return [];
    });
    const makeStatefulRoom = (
      roomId: string,
      events: unknown[],
      liveSpy: typeof liveStateEvents,
      currentSpy: typeof currentStateEvents
    ): Room =>
      ({
        roomId,
        name: roomId,
        myUserId: userId,
        getMember: () => null,
        getLiveTimeline: () => ({
          getEvents: () => events,
          getState: () => ({ getStateEvents: liveSpy }),
        }),
        getThread: () => undefined,
        findEventById: () => undefined,
        getUnfilteredTimelineSet: () => undefined,
        currentState: { getStateEvents: currentSpy },
      }) as unknown as Room;

    const standaloneEvents = ['$s0', '$s1', '$s2', '$s3', '$s4'].map((id) => makeEvent(id, id));
    const roomWithStandalones = makeStatefulRoom(
      ROOM_A,
      standaloneEvents,
      liveStateEvents,
      currentStateEvents
    );
    const idleLiveSpy = vi.fn(() => []);
    const idleCurrentSpy = vi.fn(() => []);
    const alreadyIndexed = makeSpaceThreadEntry({ roomId: ROOM_B, threadRootId: '$indexed' });
    const roomWithoutStandalones = makeStatefulRoom(ROOM_B, [], idleLiveSpy, idleCurrentSpy);

    const collected = collectSpaceThreadEntries(
      new Map([[alreadyIndexed.key, alreadyIndexed]]),
      [roomWithStandalones, roomWithoutStandalones],
      userId
    );
    const byId = new Map(collected.map((entry) => [entry.threadRootId, entry]));

    expect(
      liveStateEvents.mock.calls.filter(([t]) => t === MINDROOM_THREAD_TAGS_EVENT)
    ).toHaveLength(1);
    expect(
      currentStateEvents.mock.calls.filter(([t]) => t === MINDROOM_SCHEDULED_TASK_EVENT)
    ).toHaveLength(1);
    expect(
      currentStateEvents.mock.calls.filter(([t]) => t === MINDROOM_ACTIVE_RUNS_EVENT)
    ).toHaveLength(1);
    expect(idleLiveSpy).not.toHaveBeenCalled();
    expect(idleCurrentSpy).not.toHaveBeenCalled();

    expect(byId.get('$s0')?.tags).toEqual([]);
    expect(byId.get('$s0')?.threadRecord.status.scheduledTaskCount).toBe(0);
    expect(byId.get('$s0')?.threadRecord.status.isStreaming).toBe(false);
    expect(byId.get('$s1')?.tags).toEqual(['urgent']);
    expect(byId.get('$s2')?.threadRecord.status.scheduledTaskCount).toBe(1);
    expect(byId.get('$s2')?.hasAttention).toBe(true);
    expect(byId.get('$s3')?.threadRecord.status.isStreaming).toBe(true);
    expect(byId.get('$s3')?.hasAttention).toBe(true);
  });

  it('filters out ignored users from indexed entries and standalone live roots', () => {
    const allowedIndexed = makeSpaceThreadEntry({
      roomId: ROOM_A,
      threadRootId: '$ok-indexed',
      rootSenderId: '@alice:example.org',
    });
    const blockedIndexed = makeSpaceThreadEntry({
      roomId: ROOM_A,
      threadRootId: '$blocked-indexed',
      rootSenderId: '@spam:example.org',
    });
    const fakeRoom = makeFakeRoom(ROOM_A, 'Engineering', {
      timelineEvents: [
        makeEvent('$ok-root', 'Visible root', '@alice:example.org'),
        makeEvent('$blocked-root', 'Blocked root', '@spam:example.org'),
      ],
    });

    const merged = collectSpaceThreadEntries(
      new Map([
        [allowedIndexed.key, allowedIndexed],
        [blockedIndexed.key, blockedIndexed],
      ]),
      [fakeRoom],
      '@alice:example.org',
      new Set(['@spam:example.org'])
    );
    expect(merged.map((e) => e.threadRootId)).toEqual(['$ok-indexed', '$ok-root']);
  });

  it('orders spaces by the rail with nested subspace depths and handles cycles', () => {
    const spaces = [
      makeFakeRoom('!s1:example.org', 'Engineering', { isSpace: true }),
      makeFakeRoom('!sub-z:example.org', 'Zeta', { isSpace: true }),
      makeFakeRoom('!sub-a:example.org', 'Alpha', { isSpace: true }),
      makeFakeRoom('!grand:example.org', 'Grand', { isSpace: true }),
      makeFakeRoom('!s2:example.org', 'Design', { isSpace: true }),
      makeFakeRoom('!cyc-a:example.org', 'Cycle A', { isSpace: true }),
      makeFakeRoom('!cyc-b:example.org', 'Cycle B', { isSpace: true }),
      makeFakeRoom(ROOM_A, 'Regular Room'),
    ];
    const byId = new Map(spaces.map((r) => [r.roomId, r]));
    const mx = { getRoom: (id: string) => byId.get(id) ?? null } as unknown as MatrixClient;
    const roomToParents = new Map<string, Set<string>>([
      ['!sub-z:example.org', new Set(['!s1:example.org'])],
      ['!sub-a:example.org', new Set(['!s1:example.org'])],
      ['!grand:example.org', new Set(['!sub-a:example.org'])],
      ['!cyc-a:example.org', new Set(['!cyc-b:example.org'])],
      ['!cyc-b:example.org', new Set(['!cyc-a:example.org'])],
    ]);

    const items = getOrderedSpaceEntries(
      mx,
      ['!s1:example.org', '!s2:example.org'],
      spaces.map((r) => r.roomId),
      roomToParents
    );
    expect(items.map((item) => [item.spaceId, item.depth])).toEqual([
      ['!s1:example.org', 0],
      ['!sub-a:example.org', 1],
      ['!grand:example.org', 2],
      ['!sub-z:example.org', 1],
      ['!s2:example.org', 0],
      ['!cyc-a:example.org', 0],
      ['!cyc-b:example.org', 1],
    ]);
  });
});
