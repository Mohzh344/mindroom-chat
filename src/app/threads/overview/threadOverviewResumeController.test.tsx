import { type MutableRefObject } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { MatrixEvent, type IEvent, type MatrixClient, type Room } from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  createBackfillScheduler,
  SyncEngineProvider,
  type SyncEngine,
} from '../../event-store/engine';
import { fetchAndPersistThreadContent } from '../open/threadContentPrefetch';
import { loadRoomThreads } from '../../event-store/threads/roomThreadList';
import { useThreadOverviewResumeController } from './threadOverviewResumeController';

const resumeState = vi.hoisted(() => ({
  callback: undefined as
    ((reason: 'focus' | 'online' | 'pageshow' | 'visibility') => void) | undefined,
}));

vi.mock('../../lib/hooks/usePageResume', () => ({
  usePageResume: (callback: (reason: 'focus' | 'online' | 'pageshow' | 'visibility') => void) => {
    resumeState.callback = callback;
  },
}));

vi.mock('../../event-store/threads/roomThreadList', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../../event-store/threads/roomThreadList')>();
  return {
    ...original,
    loadRoomThreads: vi.fn(),
  };
});

vi.mock('../open/threadContentPrefetch', async (importOriginal) => {
  const original = await importOriginal<typeof import('../open/threadContentPrefetch')>();
  return {
    ...original,
    fetchAndPersistThreadContent: vi.fn(original.fetchAndPersistThreadContent),
  };
});

vi.mock('../../diagnostics/timelineDebug', () => ({
  logTimelineDebug: vi.fn(),
}));

const mockedFetchAndPersistThreadContent = vi.mocked(fetchAndPersistThreadContent);
const mockedLoadRoomThreads = vi.mocked(loadRoomThreads);

type HarnessProps = {
  compactViewRequested: boolean;
  candidateIds?: string[];
  mx: MatrixClient;
  onApplyThreadRelations: Mock;
  persistThreadEventCache: Mock;
  refreshCompactThreadList: Mock;
  room: Room;
  setOverviewRefreshCounter: Mock;
  threadId: string | undefined;
  threadIdRef: MutableRefObject<string | undefined>;
};

function Harness({
  compactViewRequested,
  candidateIds = ['$thread-root', '$thread-root-2'],
  mx,
  onApplyThreadRelations,
  persistThreadEventCache,
  refreshCompactThreadList,
  room,
  setOverviewRefreshCounter,
  threadId,
  threadIdRef,
}: HarnessProps) {
  useThreadOverviewResumeController({
    activeTimelineRange: { start: 0, end: 0 },
    alive: () => true,
    compactViewRequested,
    debugTraceId: 'resume-test',
    mx,
    newestFirst: true,
    overviewThreadRootIds: candidateIds,
    onApplyThreadRelations,
    onStoreThreadSummary: vi.fn(),
    beginThreadCacheWrite: () => persistThreadEventCache,
    refreshCompactThreadList,
    room,
    sessionId: 'resume-session',
    setOverviewRefreshCounter,
    threadFilteredEventEntries: undefined,
    threadId,
    threadIdRef,
    threadReplyCountMap: new Map(),
    threadResolutionMap: new Map(),
  });
  return null;
}

afterEach(() => {
  resumeState.callback = undefined;
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe('useThreadOverviewResumeController', () => {
  it('refreshes at most 12 threads per resume and only cools down duplicate focus reloads', async () => {
    let now = 100_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const mx = {} as MatrixClient;
    const room = {
      roomId: '!room:example.org',
      getThread: () => null,
      findEventById: () => undefined,
    } as unknown as Room;
    const engine = { scheduler: createBackfillScheduler() } as SyncEngine;
    const refreshCompactThreadList = vi.fn(async () => undefined);
    const candidateIds = Array.from({ length: 20 }, (_, index) => `$candidate-${index}`);
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <SyncEngineProvider engine={engine}>
          <Harness
            compactViewRequested
            candidateIds={candidateIds}
            mx={mx}
            onApplyThreadRelations={vi.fn()}
            persistThreadEventCache={vi.fn()}
            refreshCompactThreadList={refreshCompactThreadList}
            room={room}
            setOverviewRefreshCounter={vi.fn()}
            threadId={undefined}
            threadIdRef={{ current: undefined }}
          />
        </SyncEngineProvider>
      );
    });
    const resumeAt = (at: number, reason: 'focus' | 'online' | 'visibility') =>
      act(async () => {
        now = at;
        resumeState.callback?.(reason);
      });
    await resumeAt(100_000, 'visibility');
    expect(mockedFetchAndPersistThreadContent.mock.calls.map(([job]) => job.threadId)).toEqual(
      candidateIds.slice(0, 12)
    );

    await resumeAt(102_000, 'focus');
    expect(refreshCompactThreadList).toHaveBeenCalledOnce();
    expect(mockedFetchAndPersistThreadContent).toHaveBeenCalledTimes(12);
    await resumeAt(103_000, 'online');
    expect(refreshCompactThreadList).toHaveBeenCalledTimes(2);
    await resumeAt(132_999, 'focus');
    expect(refreshCompactThreadList).toHaveBeenCalledTimes(2);
    await resumeAt(133_000, 'focus');
    expect(refreshCompactThreadList).toHaveBeenCalledTimes(3);
    renderer.unmount();
  });

  it('abandons a pending general-overview list load when a thread opens', async () => {
    let finishListLoad: (() => void) | undefined;
    let listLoadSignal: AbortSignal | undefined;
    mockedLoadRoomThreads.mockImplementation((_room, _onProgress, signal) => {
      listLoadSignal = signal;
      return new Promise<void>((resolve) => {
        finishListLoad = resolve;
      });
    });

    const room = { roomId: '!room:example.org' } as Room;
    const mx = {} as MatrixClient;
    const engine = { scheduler: createBackfillScheduler() } as SyncEngine;
    const threadIdRef = { current: undefined } as MutableRefObject<string | undefined>;
    const onApplyThreadRelations = vi.fn();
    const persistThreadEventCache = vi.fn();
    const refreshCompactThreadList = vi.fn(async () => undefined);
    const setOverviewRefreshCounter = vi.fn();
    let renderer!: ReactTestRenderer;
    const render = (threadId: string | undefined) => (
      <SyncEngineProvider engine={engine}>
        <Harness
          compactViewRequested={false}
          mx={mx}
          onApplyThreadRelations={onApplyThreadRelations}
          persistThreadEventCache={persistThreadEventCache}
          refreshCompactThreadList={refreshCompactThreadList}
          room={room}
          setOverviewRefreshCounter={setOverviewRefreshCounter}
          threadId={threadId}
          threadIdRef={threadIdRef}
        />
      </SyncEngineProvider>
    );

    await act(async () => {
      renderer = create(render(undefined));
    });

    await act(async () => {
      resumeState.callback?.('focus');
      await Promise.resolve();
    });
    expect(mockedLoadRoomThreads).toHaveBeenCalledOnce();
    expect(listLoadSignal).toBeDefined();
    expect(listLoadSignal?.aborted).toBe(false);

    threadIdRef.current = '$thread-root';
    await act(async () => {
      renderer.update(render('$thread-root'));
    });
    expect(listLoadSignal?.aborted).toBe(true);

    await act(async () => {
      finishListLoad?.();
      await Promise.resolve();
    });

    expect(mockedFetchAndPersistThreadContent).not.toHaveBeenCalled();
    expect(onApplyThreadRelations).not.toHaveBeenCalled();
    expect(setOverviewRefreshCounter).not.toHaveBeenCalled();

    renderer.unmount();
  });

  it.each([
    { initialCompact: false, nextCompact: true, transition: 'general to compact' },
    { initialCompact: true, nextCompact: false, transition: 'compact to general' },
  ])(
    'releases only its relation refresh ownership when switching $transition',
    async ({ initialCompact, nextCompact }) => {
      mockedLoadRoomThreads.mockResolvedValue(undefined);
      const roomId = '!room:example.org';
      const threadId = '$thread-root';
      const rootEvent = new MatrixEvent({
        content: { body: 'root', msgtype: 'm.text' },
        event_id: threadId,
        origin_server_ts: 1_000,
        room_id: roomId,
        sender: '@alice:example.org',
        type: 'm.room.message',
      });
      const rawReply: Partial<IEvent> = {
        content: {
          body: 'reply',
          'm.relates_to': { event_id: threadId, rel_type: 'm.thread' },
        },
        event_id: '$reply',
        origin_server_ts: 2_000,
        room_id: roomId,
        sender: '@alice:example.org',
        type: 'm.room.message',
      };
      let finishRelationRequest: (() => void) | undefined;
      const relationResponse = new Promise<{
        chunk: Partial<IEvent>[];
        next_batch: undefined;
      }>((resolve) => {
        finishRelationRequest = () => resolve({ chunk: [rawReply], next_batch: undefined });
      });
      const room = {
        findEventById: (eventId: string) => (eventId === threadId ? rootEvent : undefined),
        getLastActiveTimestamp: () => 0,
        getThread: () => null,
        roomId,
      } as unknown as Room;
      const fetchRelations = vi.fn(() => relationResponse);
      const mx = {
        fetchRelations,
        getEventMapper: () => (raw: Partial<IEvent>) => new MatrixEvent(raw),
        getRoom: () => room,
      } as unknown as MatrixClient;
      const scheduler = createBackfillScheduler({ mx });
      const engine = { scheduler } as SyncEngine;
      const threadIdRef = { current: undefined } as MutableRefObject<string | undefined>;
      const overviewApply = vi.fn();
      const overviewPersist = vi.fn();
      const refreshCompactThreadList = vi.fn(async () => undefined);
      const setOverviewRefreshCounter = vi.fn();
      let renderer!: ReactTestRenderer;
      const render = (compactViewRequested: boolean) => (
        <SyncEngineProvider engine={engine}>
          <Harness
            compactViewRequested={compactViewRequested}
            mx={mx}
            onApplyThreadRelations={overviewApply}
            persistThreadEventCache={overviewPersist}
            refreshCompactThreadList={refreshCompactThreadList}
            room={room}
            setOverviewRefreshCounter={setOverviewRefreshCounter}
            threadId={undefined}
            threadIdRef={threadIdRef}
          />
        </SyncEngineProvider>
      );

      await act(async () => {
        renderer = create(render(initialCompact));
      });
      await act(async () => {
        resumeState.callback?.('focus');
        await Promise.resolve();
      });
      await vi.waitFor(() => expect(fetchRelations).toHaveBeenCalledOnce());

      const survivorApply = vi.fn();
      const survivorPersist = vi.fn();
      const survivorLoad = fetchAndPersistThreadContent({
        mx,
        scheduler,
        room,
        threadId,
        priority: 3,
        shouldApply: () => true,
        beginThreadCacheWrite: () => survivorPersist,
        onApplyThreadRelations: survivorApply,
      });
      await Promise.resolve();
      expect(fetchRelations).toHaveBeenCalledOnce();

      await act(async () => {
        renderer.update(render(nextCompact));
      });

      await act(async () => {
        finishRelationRequest?.();
        await survivorLoad;
      });

      expect(fetchRelations).toHaveBeenCalledOnce();
      expect(mockedFetchAndPersistThreadContent).toHaveBeenCalledTimes(2);
      expect(survivorApply).toHaveBeenCalledOnce();
      expect(survivorPersist).toHaveBeenCalledOnce();
      expect(overviewApply).not.toHaveBeenCalled();
      expect(overviewPersist).not.toHaveBeenCalled();
      expect(setOverviewRefreshCounter).not.toHaveBeenCalled();

      renderer.unmount();
    }
  );
});
