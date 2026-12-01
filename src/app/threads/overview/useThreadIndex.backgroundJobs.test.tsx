// @vitest-environment jsdom
import { MatrixEvent, type MatrixClient, type Room } from 'matrix-js-sdk';
import { createStore, Provider } from 'jotai';
import { act, create } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BackgroundJob } from '../../matrix/protocol/backgroundJobsContract';
import { createDefaultThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import {
  createThreadRecordChanges,
  markThreadRecordChange,
} from '../../event-store/threads/threadRecord';
import { buildThreadIndexRecordMaps } from './threadIndexRecords';
import { useThreadIndex } from './useThreadIndex';

import { parseRoomTriggersResponse, type RoomTrigger } from '../../triggers/roomTriggersApi';
import { triggerRowJson } from '../../triggers/useRoomTriggers.test.shared';

import {
  crossRoomThreadIndexAtom,
  emptyCrossRoomThreadIndexSnapshot,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';

const live = vi.hoisted(() => ({
  jobs: [] as BackgroundJob[],
  triggers: [] as RoomTrigger[],
  triggersReady: true,
  read: vi.fn(),
  subscribe: vi.fn<(mx: MatrixClient, roomId: string, onChange: () => void) => () => void>(),
}));
vi.mock('../cross-room/threadSignalsReader', () => ({
  getThreadSignalsReader: () => ({ read: live.read }),
  subscribeRoomSignals: live.subscribe,
}));
vi.mock('../../triggers/useRoomTriggers', () => ({
  useRoomTriggers: () => ({
    triggers: live.triggers,
    triggersReady: live.triggersReady,
    triggersFetching: false,
  }),
}));
afterEach(() => {
  live.triggersReady = true;
  vi.useRealTimers();
});
vi.mock('../../matrix/hooks/useRoomBackgroundJobs', () => ({
  useRoomBackgroundJobs: () => ({ jobs: live.jobs }),
}));
vi.mock('../../schedules/useScheduledTaskEvents', () => {
  const events: MatrixEvent[] = [];
  return { useScheduledTaskEvents: () => events };
});
vi.mock('../../event-store/threads/threadWriters', async (original) => ({
  ...(await original<typeof import('../../event-store/threads/threadWriters')>()),
  useThreadWriters: () => writers,
}));
const writers = new Map<string, string[]>();
vi.mock('../../event-store/threads/useThreadPinning', () => {
  const pins: string[] = [];
  return { usePinnedEventIds: () => pins };
});
vi.mock('../usePinnedThreadEvents', () => {
  const events: MatrixEvent[] = [];
  return { usePinnedThreadEvents: () => events };
});
vi.mock('./useRoomThreadList', () => {
  const result = {
    threads: [],
    loading: false,
    loadedSuccessfully: true,
    fullyLoaded: true,
    retry: vi.fn(),
  };
  return { useRoomThreadList: () => result };
});
// No cache/network hydration in this test: the real record builder reads the supplied room.
vi.mock('./threadOverviewCacheHydration', () => ({
  useThreadOverviewCacheHydration: () => undefined,
  useThreadOverviewRelationUpdates: () => undefined,
}));
vi.mock('./threadIndexRecords', async (original) => {
  const module = await original<typeof import('./threadIndexRecords')>();
  return { ...module, buildThreadIndexRecordMaps: vi.fn(module.buildThreadIndexRecordMaps) };
});

describe('useThreadIndex background updates', () => {
  it('overlays live job and trigger flags without rebuilding base records or reading unrelated history', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const roots = ['$job', '$other'].map(
      (id) =>
        new MatrixEvent({
          event_id: id,
          room_id: '!room:example.org',
          sender: '@me:example.org',
          type: 'm.room.message',
          origin_server_ts: 100,
          content: { msgtype: 'm.text', body: id },
        })
    );
    const getThread = vi.fn(() => undefined);
    const room = {
      roomId: '!room:example.org',
      threadsTimelineSets: [],
      currentState: { getStateEvents: () => [] },
      on: vi.fn(),
      removeListener: vi.fn(),
      getThread,
      findEventById: (id: string) => roots.find((event) => event.getId() === id),
      getUnfilteredTimelineSet: () => ({ relations: { getChildEventsForEvent: () => undefined } }),
      getMember: () => null,
      getEventReadUpTo: () => undefined,
    } as unknown as Room;
    const options: Parameters<typeof useThreadIndex>[0] = {
      room,
      threadId: undefined,
      eventId: undefined,
      focusedRoomOverviewRequested: false,
      compactViewRequested: false,
      effectiveViewMode: 'threaded',
      linkedTimelines: [],
      renderableEventEntries: roots.map((event, absoluteIndex) => ({ event, absoluteIndex })),
      ignoredUsersSet: new Set(),
      showHiddenEvents: false,
      hideMembershipEvents: false,
      hideNickAvatarEvents: false,
      summaryMap: new Map(),
      threadResolutionMap: new Map(
        roots.map((event) => [event.getId()!, { isResolved: false, tags: null }])
      ),
      currentUserId: '@me:example.org',
      requestedThreadFilterState: createDefaultThreadFilterState(),
      threadSortFreezeState: null,
      overviewRefreshCounter: 0,
      overviewChanges: createThreadRecordChanges(),
      sessionId: 'session',
      mx: { on: vi.fn() } as unknown as MatrixClient,
      onStoreThreadSummary: vi.fn<() => void>(),
    };
    let latest!: ReturnType<typeof useThreadIndex>;
    function Probe() {
      latest = useThreadIndex(options);
      return null;
    }
    const store = createStore();
    const view = () => (
      <Provider store={store}>
        <Probe />
      </Provider>
    );
    let refresh!: () => void;
    const unsubscribe = vi.fn();
    live.subscribe.mockImplementation((_mx, _roomId, onChange) => {
      refresh = onChange;
      return unsubscribe;
    });
    live.read.mockReturnValue({});
    live.jobs = [];
    live.triggersReady = false;
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(view());
    });
    expect(latest.triggersReady).toBe(false);
    const baseMaps = vi.mocked(buildThreadIndexRecordMaps).mock.results.at(-1)!.value as ReturnType<
      typeof buildThreadIndexRecordMaps
    >;
    const original = latest.normalThreadRecordMap.get('$job')!;
    const other = latest.normalThreadRecordMap.get('$other')!;
    expect(original).toBeDefined();
    expect(other).toBeDefined();
    vi.mocked(buildThreadIndexRecordMaps).mockClear();
    getThread.mockClear();
    live.triggersReady = true;
    act(() => renderer.update(view()));
    expect(latest.triggersReady).toBe(true);
    expect(buildThreadIndexRecordMaps).not.toHaveBeenCalled();
    const publish = (status: string) => {
      live.jobs = [
        {
          jobId: 'job',
          agentId: '@mindroom_agent:example.org',
          threadId: '$job',
          status,
          kind: 'tool',
          tool: 'shell',
          startedAt: '2026-11-15T00:00:00Z',
        },
      ];
      act(() => renderer.update(view()));
    };
    publish('running');
    expect(latest.normalThreadRecordMap.get('$job')?.status.hasBackgroundJob).toBe(true);
    expect(buildThreadIndexRecordMaps).not.toHaveBeenCalled();
    expect(getThread).not.toHaveBeenCalled();
    expect(latest.normalThreadRecordMap.get('$other')).toBe(other);
    expect(baseMaps.normalThreadRecordMap.get('$job')).toBe(original);
    expect(original.status.hasBackgroundJob).toBeUndefined();
    const running = latest.normalThreadRecordMap.get('$job');
    publish('running');
    expect(latest.normalThreadRecordMap.get('$job')).toBe(running);
    publish('awaiting_approval');
    expect(latest.normalThreadRecordMap.get('$job')?.status.hasBackgroundApproval).toBe(true);
    expect(latest.normalThreadRecordMap.get('$other')).toBe(other);
    live.jobs = [];
    act(() => renderer.update(view()));
    expect(latest.normalThreadRecordMap.get('$job')).toBe(original);
    expect(buildThreadIndexRecordMaps).not.toHaveBeenCalled();
    expect(getThread).not.toHaveBeenCalled();
    // A room update while jobs run must reuse BASE records, not their job overlays.
    publish('running');
    const active = latest.normalThreadRecordMap.get('$job');
    markThreadRecordChange(options.overviewChanges, '$other');
    options.overviewRefreshCounter += 1;
    act(() => renderer.update(view()));
    expect(latest.normalThreadRecordMap.get('$job')).toBe(active);
    expect(latest.normalThreadRecordMap.get('$other')).not.toBe(other);
    const afterOther = vi.mocked(buildThreadIndexRecordMaps).mock.results.at(-1)!
      .value as ReturnType<typeof buildThreadIndexRecordMaps>;
    expect(afterOther.normalThreadRecordMap.get('$job')).toBe(original);
    expect(original.status.hasBackgroundJob).toBeUndefined();
    const updatedOther = latest.normalThreadRecordMap.get('$other');

    markThreadRecordChange(options.overviewChanges, '$job');
    options.overviewRefreshCounter += 1;
    act(() => renderer.update(view()));
    expect(latest.normalThreadRecordMap.get('$job')).not.toBe(active);
    expect(latest.normalThreadRecordMap.get('$job')?.status.hasBackgroundJob).toBe(true);
    expect(latest.normalThreadRecordMap.get('$other')).toBe(updatedOther);
    const afterJob = vi.mocked(buildThreadIndexRecordMaps).mock.results.at(-1)!.value as ReturnType<
      typeof buildThreadIndexRecordMaps
    >;
    const updatedBase = afterJob.normalThreadRecordMap.get('$job');
    expect(updatedBase).not.toBe(original);
    expect(updatedBase?.status.hasBackgroundJob).toBeUndefined();
    vi.mocked(buildThreadIndexRecordMaps).mockClear();
    getThread.mockClear();
    live.jobs = [];
    act(() => renderer.update(view()));
    expect(latest.normalThreadRecordMap.get('$job')).toBe(updatedBase);
    expect(latest.normalThreadRecordMap.get('$other')).toBe(updatedOther);
    expect(buildThreadIndexRecordMaps).not.toHaveBeenCalled();
    expect(getThread).not.toHaveBeenCalled();
    expect(baseMaps.normalThreadRecordMap.get('$job')).toBe(original);
    expect(original.status.hasBackgroundJob).toBeUndefined();
    const publishTrigger = (description: string) => {
      live.triggers = parseRoomTriggersResponse({
        triggers: [
          triggerRowJson({
            target_thread_id: '$job',
            target_room_id: room.roomId,
            description,
            expires_at: Date.now() + 200,
          }),
        ],
      })!;
      act(() => renderer.update(view()));
    };
    const entry = {
      roomId: room.roomId,
      threadRootId: '$job',
      threadRecord: updatedBase,
    } as CrossRoomThreadIndexEntry;
    act(() =>
      store.set(crossRoomThreadIndexAtom, {
        ...emptyCrossRoomThreadIndexSnapshot(),
        entries: new Map([['$job', entry]]),
      })
    );
    expect(live.subscribe).not.toHaveBeenCalled();
    expect(live.read).not.toHaveBeenCalled();
    publishTrigger('Watch releases');
    const waiting = latest.normalThreadRecordMap.get('$job');
    expect(waiting?.status).toMatchObject({
      activeTriggerCount: 1,
      activeTriggerDescriptions: ['Watch releases'],
    });
    expect(latest.compactThreadRecordMap.get('$job')?.status.activeTriggerCount).toBe(1);
    expect(updatedBase?.status.activeTriggerCount).toBeUndefined();
    publishTrigger('Watch releases');
    expect(latest.normalThreadRecordMap.get('$job')).toBe(waiting);
    const expires = Date.now() + 100;
    live.read.mockImplementation((_room, _entry, _user, now: number) =>
      now < expires
        ? {
            pendingQuestion: { eventId: '$question' },
            waitsUntil: expires,
          }
        : {}
    );
    act(refresh);
    expect(latest.normalThreadRecordMap.get('$job')?.status.hasWaitingSignal).toBe(true);
    const waitingRecords = latest.normalThreadRecordMap;
    act(refresh); // An unrelated signal tick leaves the waiting set and overlay unchanged.
    expect(latest.normalThreadRecordMap).toBe(waitingRecords);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(latest.normalThreadRecordMap.get('$job')?.status.hasWaitingSignal).not.toBe(true);
    live.read.mockReturnValue({ pendingApproval: { eventId: '$approval' } });
    act(refresh);
    live.read.mockReturnValue({});
    act(refresh);
    publishTrigger('Watch previews');
    expect(latest.normalThreadRecordMap.get('$job')?.status.activeTriggerDescriptions).toEqual([
      'Watch previews',
    ]);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(latest.normalThreadRecordMap.get('$job')).toBe(updatedBase);
    expect(latest.normalThreadRecordMap.get('$other')).toBe(updatedOther);
    expect(buildThreadIndexRecordMaps).not.toHaveBeenCalled();
    expect(getThread).not.toHaveBeenCalled();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    const snoozedUntilTs = Date.now() + 1_000;
    options.threadResolutionMap = new Map(options.threadResolutionMap).set('$job', {
      isResolved: false,
      tags: {
        snoozed: {
          set_by: options.currentUserId,
          data: { until: new Date(snoozedUntilTs).toISOString() },
        },
      },
    });
    markThreadRecordChange(options.overviewChanges, '$job');
    live.read.mockClear();
    publishTrigger('Watch releases');
    expect(latest.normalThreadRecordMap.get('$job')?.status.snoozedUntilTs).toBe(snoozedUntilTs);
    expect(live.read).not.toHaveBeenCalled();
    // At the inclusive boundary the root is still visible; it ages out one ms later, without an event.
    const activityTs = latest.normalThreadRecordMap.get('$job')?.status.lastActivityTs ?? 100;
    vi.setSystemTime(activityTs + 24 * 60 * 60 * 1000);
    options.requestedThreadFilterState = {
      ...createDefaultThreadFilterState(),
      time: { kind: 'within', days: 1 },
    };
    act(() => renderer.update(view()));
    expect(latest.normalOverviewOrdering.filteredIds).toContain('$job');
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(latest.normalOverviewOrdering.filteredIds).not.toContain('$job');
    // The open thread has no overview record, but its jobs are still available to the thread.
    options.threadId = '$job';
    publish('running');
    expect(latest.normalThreadRecordMap.get('$job')).toBeUndefined();
    expect(latest.threadBackgroundStates.get('$job')).toEqual({
      hasBackgroundJob: true,
      hasBackgroundApproval: false,
    });
    act(() => renderer.unmount());
  });
});
