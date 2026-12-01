import React from 'react';
import { SyncState, type Room } from 'matrix-js-sdk';
import { act } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  compactPlaceholderType,
  create,
  createControlledRoomTimelineHarness,
  emitClientSync,
  flushAsyncWork,
  makeEvent,
  makeRoom,
  matrixClientMock,
  roomThreadOverviewType,
  TEST_DEFAULT_THREAD_FILTER_STATE,
  threadResolutionMapMock,
} from '../test-utils/RoomTimeline.test.shared';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';
import { appJotaiStore } from '../../lib/state/jotaiStore';
import { threadListGapReadyAtom } from '../../matrix/client/threadListGaps';

const rootId = '$old-root';
const eligibleIds = new Set([rootId]);
let listLoaded: boolean;
let listFullyLoaded: boolean;
let triggersReady: boolean;
let standaloneRootsSettled: boolean;

// These replace the shared harness's doubles. Keep the real RoomSurface state and thread index.
vi.doMock('../../threads/overview/useRoomThreadList', () => {
  const noThreads: never[] = [];
  return {
    useRoomThreadList: (room: ReturnType<typeof makeRoom>, enabled: boolean) => ({
      threads: enabled ? room.getThreads() : noThreads,
      loadedSuccessfully: enabled && listLoaded,
      fullyLoaded: listFullyLoaded,
    }),
  };
});
vi.doMock('../../threads/overview/useRoomStandaloneRoots', () => {
  const catalog = { standaloneRoots: [], hasMore: false, loadMore: vi.fn() };
  return {
    useRoomStandaloneRoots: (_room: Room, enabled: boolean) => ({
      ...catalog,
      loading: enabled && !standaloneRootsSettled,
      settled: standaloneRootsSettled,
    }),
  };
});
vi.doMock('../../threads/tags/useRoomThreadTags', () => ({
  useCanToggleThreadTags: () => true,
  useRoomThreadResolutionMap: () => threadResolutionMapMock,
}));
vi.doMock('../../triggers/useRoomTriggers', () => {
  const triggers: never[] = [];
  return { useRoomTriggers: () => ({ triggers, triggersReady, triggersFetching: false }) };
});
// Staleness classification has its own tests. Here check whether the room offers it at all.
vi.mock('../../threads/overview/useRoomStaleThreads', () => ({
  useRoomStaleThreads: ({ enabled }: { enabled: boolean }) => ({
    eligibleIds: enabled ? eligibleIds : undefined,
    cutoffTs: 1_000,
    now: 2_000,
  }),
}));

importBeforeTests(() => import('../RoomTimeline'));

beforeEach(() => {
  listLoaded = false;
  listFullyLoaded = false;
  triggersReady = true;
  standaloneRootsSettled = true;
});

async function renderRoom(
  initialViewMode: 'compact' | 'threaded',
  sortBy: 'natural' | 'lastReply' = 'natural'
) {
  const { RoomTimeline } = await import('../RoomTimeline');
  const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
  const rootEvent = makeEvent(rootId, { isThreadRoot: true });
  const room = makeRoom({ liveEvents: [rootEvent], threads: [{ id: rootId, rootEvent }] });
  // An attached SDK timeline set does not tell us whether its first server load worked.
  Object.assign(room, { threadsTimelineSets: [{ getLiveTimeline: () => room.getLiveTimeline() }] });
  const view = () =>
    React.createElement(Harness, {
      room,
      initialViewMode,
      initialThreadFilterState: { ...TEST_DEFAULT_THREAD_FILTER_STATE, sortBy },
    });
  let renderer!: ReturnType<typeof create>;
  await act(async () => {
    renderer = create(view());
    await flushAsyncWork();
  });
  return {
    room,
    overview: () => renderer.root.findByType(roomThreadOverviewType).props,
    cards: () => renderer.root.findByType(compactPlaceholderType).props,
    rerender: async () => {
      await act(async () => {
        renderer.update(view());
        await flushAsyncWork();
      });
    },
  };
}

describe('RoomTimeline old thread cleanup readiness', () => {
  it('waits for Threads catch-up to drain and withdraws cleanup on reconnect', async () => {
    standaloneRootsSettled = false;
    matrixClientMock.getSyncStateData.mockReturnValue({ catchingUp: true });
    const { overview } = await renderRoom('threaded');
    expect(overview().staleCleanup).toBeUndefined();

    act(() => emitClientSync(SyncState.Syncing, SyncState.Syncing, { catchingUp: false }));
    expect(overview().staleCleanup).toMatchObject({ count: 1 });

    act(() => emitClientSync(SyncState.Reconnecting, SyncState.Syncing));
    expect(overview().staleCleanup).toBeUndefined();
  });

  it('waits for standalone roots to settle before offering Compact cleanup', async () => {
    listLoaded = true;
    listFullyLoaded = true;
    standaloneRootsSettled = false;
    const { overview, cards, rerender } = await renderRoom('compact');
    expect(cards().threadRootIds).toContain(rootId);
    expect(cards().staleCleanup).toBeUndefined();
    expect(overview().staleCleanup).toBeUndefined();

    standaloneRootsSettled = true;
    await rerender();
    expect(cards().staleCleanup).toMatchObject({ count: 1 });
  });

  it('withdraws cleanup during room gap repair without gating Compact cards', async () => {
    listLoaded = true;
    listFullyLoaded = true;
    const { room, overview, cards } = await renderRoom('compact');
    const ready = threadListGapReadyAtom(room as unknown as Room);
    expect(cards().staleCleanup).toMatchObject({ count: 1 });

    act(() => appJotaiStore.set(ready, false));
    expect(cards().threadRootIds).toContain(rootId);
    expect(cards().staleCleanup).toBeUndefined();
    expect(overview().staleCleanup).toBeUndefined();

    act(() => appJotaiStore.set(ready, true));
    expect(cards().staleCleanup).toMatchObject({ count: 1 });
  });

  it.each([SyncState.Prepared, SyncState.Syncing])(
    'keeps cached Compact cards in %s but requires live sync for cleanup',
    async (state) => {
      listLoaded = true;
      listFullyLoaded = true;
      matrixClientMock.getSyncState.mockReturnValue(state);
      matrixClientMock.getSyncStateData.mockReturnValue({ fromCache: true });
      const { overview, cards } = await renderRoom('compact');
      expect(cards().threadRootIds).toContain(rootId);
      expect(overview().staleCleanup).toBeUndefined();
      expect(cards().staleCleanup).toBeUndefined();

      act(() => emitClientSync(SyncState.Reconnecting, state));
      expect(cards().threadRootIds).toContain(rootId);
      expect(overview().staleCleanup).toBeUndefined();
      expect(cards().staleCleanup).toBeUndefined();

      act(() => emitClientSync(SyncState.Syncing, SyncState.Reconnecting));
      expect(overview().staleCleanup).toMatchObject({ count: 1 });
      expect(cards().staleCleanup).toMatchObject({ count: 1 });
    }
  );

  it.each([
    ['compact', 'natural'],
    ['threaded', 'lastReply'],
  ] as const)('waits for all list pages and room triggers in %s (%s)', async (viewMode, sortBy) => {
    const { overview, rerender } = await renderRoom(viewMode, sortBy);
    expect(overview().staleCleanup).toBeUndefined();

    listLoaded = true;
    await rerender();
    expect(overview().staleCleanup).toBeUndefined();

    listFullyLoaded = true;
    triggersReady = false;
    await rerender();
    expect(overview().staleCleanup).toBeUndefined();

    triggersReady = true;
    await rerender();
    expect(overview().staleCleanup).toMatchObject({ count: 1 });
  });
});
