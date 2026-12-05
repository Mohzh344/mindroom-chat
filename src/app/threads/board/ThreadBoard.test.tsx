// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ignoredThreadsAccountAtom } from '../../preferences/roamingIgnoredThreads';
import type { ThreadRecord, ThreadStatusSnapshot } from '../../event-store/threads/types';
import {
  crossRoomThreadIndexAtom,
  emptyCrossRoomThreadIndexSnapshot,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';
import { ThreadBoard } from './ThreadBoard';

import { parseRoomTriggersResponse, type RoomTrigger } from '../../triggers/roomTriggersApi';
import { triggerRowJson } from '../../triggers/useRoomTriggers.test.shared';

vi.mock('../../triggers/useRoomTriggers', () => ({
  useRoomTriggers: () => ({ triggers: mocks.triggers }),
}));
const mocks = vi.hoisted(() => ({
  triggers: [] as RoomTrigger[],
  navigateRoomThread: vi.fn(),
  listComplete: true,
  loadRoomThreads: vi.fn(async () => undefined),
  readSignals: vi.fn(
    (_room: Room, _entry: CrossRoomThreadIndexEntry): { pendingQuestion?: unknown } => ({})
  ),
  subscribeSignals: vi.fn((_mx: MatrixClient, _roomId: string, _refresh: () => void) => () => {}),
}));

vi.mock('../cross-room/threadSignalsReader', () => ({
  getThreadSignalsReader: () => ({ read: mocks.readSignals }),
  subscribeRoomSignals: mocks.subscribeSignals,
}));

// Keep the list stand-in for layout tests, but use the real card and view model for trigger tint.
vi.mock('../overview/CompactRoomView', async () => {
  const { CompactThreadCard } = await import('../overview/CompactThreadCard');
  const { buildCompactThreadCardViewModelFromRecord } =
    await import('../overview/compactThreadCardViewModel');
  return {
    CompactRoomView: ({
      room,
      threadRootIds,
      threadRecordMap,
      onThreadClick,
    }: {
      room: Room;
      threadRootIds: string[];
      threadRecordMap: ReadonlyMap<string, ThreadRecord>;
      onThreadClick: (rootId: string) => void;
    }) => (
      <ol>
        {threadRootIds.map((rootId) => {
          const record = threadRecordMap.get(rootId)!;
          return (
            <li key={rootId} data-root={rootId}>
              {record.status.activeTriggerCount ? (
                <CompactThreadCard
                  viewModel={buildCompactThreadCardViewModelFromRecord({
                    record,
                    room,
                    mx: room.client,
                    useAuthentication: false,
                  })}
                  onClick={onThreadClick}
                />
              ) : (
                <button type="button" onClick={() => onThreadClick(rootId)}>
                  {rootId}
                </button>
              )}
            </li>
          );
        })}
      </ol>
    ),
  };
});
vi.mock('../../event-store/threads/roomThreadList', () => ({
  loadRoomThreads: mocks.loadRoomThreads,
  roomThreadListIsComplete: () => mocks.listComplete,
}));
vi.mock('../../navigation/useRoomNavigate', () => ({
  useRoomNavigate: () => ({ navigateRoomThread: mocks.navigateRoomThread }),
}));

const ROOM_ID = '!room:example.org';
const room = {
  roomId: ROOM_ID,
  myUserId: '@reader:example.org',
  client: { on: vi.fn() },
  getThread: vi.fn(),
  findEventById: vi.fn(),
} as unknown as Room;
const NOW = Date.parse('2026-11-16T12:00:00.000Z');
const MINUTE = 60_000;

const makeRecord = (
  threadRootId: string,
  status: Partial<ThreadStatusSnapshot> = {}
): ThreadRecord => ({
  roomId: ROOM_ID,
  threadRootId,
  presentation: {
    summaryInfo: undefined,
    summaryText: undefined,
    rootPreviewText: threadRootId,
    latestReplyPreviewText: undefined,
    lastSenderId: undefined,
    lastSenderDisplayName: undefined,
    messageCount: 1,
    participantIds: [],
    replyParticipantIds: [],
    primarySummaryText: undefined,
    recentThreadSummaryText: undefined,
  },
  status: {
    isKnownThreadRoot: true,
    replyCount: 1,
    isResolved: false,
    isUnread: false,
    isStreaming: false,
    scheduledTaskCount: 0,
    tags: [],
    ...status,
  },
  cache: { eventCount: 0, relationSnapshotComplete: false, tailLoaded: false },
  absoluteIndex: 0,
});

type Thread = [string, Partial<ThreadStatusSnapshot>];
type Threads = Thread[];

/** The index as the app-wide thread index holds these threads of the room, and one of another. */
const indexOf = (threads: Threads, scanned = true) => {
  const entries = new Map<string, CrossRoomThreadIndexEntry>();
  [...threads, ['$elsewhere', {}] as Thread].forEach(([id, status]) => {
    const roomId = id === '$elsewhere' ? '!other:example.org' : ROOM_ID;
    entries.set(`${roomId}|${id}`, {
      roomId,
      threadRootId: id,
      threadRecord: { ...makeRecord(id, status), roomId },
    } as CrossRoomThreadIndexEntry);
  });
  return { ...emptyCrossRoomThreadIndexSnapshot(), entries, bootstrapped: scanned };
};

const renderBoard = (threads: Threads, scanned = true) => {
  const store = createStore();
  store.set(crossRoomThreadIndexAtom, indexOf(threads, scanned));
  render(
    <Provider store={store}>
      <ThreadBoard room={room} />
    </Provider>
  );
  return {
    ignore: (rootId: string) =>
      act(() => {
        store.set(ignoredThreadsAccountAtom, {
          userId: room.myUserId,
          rooms: { [ROOM_ID]: { [rootId]: { ignored_at: NOW, watermark_ts: NOW } } },
        });
      }),
    update: (next: Threads) =>
      act(() => {
        store.set(crossRoomThreadIndexAtom, indexOf(next));
      }),
  };
};

const column = (name: string) => {
  const heading = screen.getByRole('heading', { name: new RegExp(`^${name} `) });
  const section = heading.closest('section');
  if (!section) throw new Error(`no column ${name}`);
  return section;
};
const cardsOf = (name: string) =>
  within(column(name))
    .queryAllByRole('listitem')
    .map((item) => item.getAttribute('data-root'));

describe('ThreadBoard', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(NOW);
    mocks.triggers = [];
    mocks.readSignals.mockReset();
    mocks.subscribeSignals.mockClear();
    mocks.navigateRoomThread.mockReset();
    mocks.loadRoomThreads.mockClear();
    mocks.listComplete = true;
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('shows a fetched thread trigger in Later only while the thread is read and the trigger active', () => {
    mocks.triggers = parseRoomTriggersResponse({
      triggers: [
        triggerRowJson({
          target_room_id: ROOM_ID,
          target_thread_id: '$watch',
          expires_at: NOW + MINUTE,
        }),
      ],
    })!;
    const { update } = renderBoard([['$watch', {}]]);
    expect(cardsOf('Later')).toEqual(['$watch']);
    expect(column('Later').querySelector('[data-thread-triggers]')).not.toBeNull();
    update([['$watch', { isUnread: true }]]);
    expect(cardsOf('Later')).toEqual([]);
    expect(cardsOf('Open')).toEqual(['$watch']);
    update([['$watch', { isUnread: false }]]);
    expect(cardsOf('Later')).toEqual(['$watch']);
    act(() => {
      vi.advanceTimersByTime(MINUTE);
    });
    expect(cardsOf('Later')).toEqual([]);
    expect(cardsOf('Open')).toEqual(['$watch']);
  });

  it('keeps trigger targets with questions open until answered but leaves snoozes alone', () => {
    mocks.triggers = parseRoomTriggersResponse({
      triggers: ['$watch', '$snoozed'].map((target_thread_id) =>
        triggerRowJson({
          target_room_id: ROOM_ID,
          target_thread_id,
        })
      ),
    })!;
    mocks.readSignals.mockReturnValue({ pendingQuestion: { eventId: '$question' } });
    renderBoard([
      ['$watch', {}],
      ['$snoozed', { snoozedUntilTs: NOW + MINUTE }],
    ]);
    const isResting = (name: string, id: string) =>
      column(name)
        .querySelector(`[data-thread-root-id="${id}"]`)
        ?.getAttribute('data-thread-later-resting');
    expect(cardsOf('Open')).toEqual(['$watch']);
    expect(isResting('Open', '$watch')).toBeNull();
    expect(cardsOf('Later')).toEqual(['$snoozed']);
    expect(mocks.readSignals.mock.calls.map(([, entry]) => entry.threadRootId)).toEqual(['$watch']);

    mocks.readSignals.mockReturnValue({});
    act(mocks.subscribeSignals.mock.lastCall![2]);
    expect(cardsOf('Open')).toEqual([]);
    expect(cardsOf('Later')).toEqual(['$snoozed', '$watch']);
    expect(isResting('Later', '$watch')).toBe('true');
  });

  it('uses shared precedence for work, snoozes and approvals, with full column counts', () => {
    renderBoard([
      ['$stream', { isStreaming: true, snoozedUntilTs: NOW + 5 * MINUTE }],
      ['$snoozed', { snoozedUntilTs: NOW + 5 * MINUTE }],
      [
        '$approval',
        {
          isStreaming: true,
          hasBackgroundApproval: true,
          snoozedUntilTs: NOW + 5 * MINUTE,
          scheduledTaskCount: 1,
        },
      ],
      ['$resolved', { isStreaming: true, isResolved: true, snoozedUntilTs: NOW + MINUTE }],
    ]);
    expect(
      screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent)
    ).toEqual(['Working 1', 'Later 1', 'Open 1', 'Done 1']);
    expect(cardsOf('Working')).toEqual(['$stream']);
    expect(cardsOf('Later')).toEqual(['$snoozed']);
    expect(cardsOf('Open')).toEqual(['$approval']);
    expect(cardsOf('Done')).toEqual(['$resolved']);
  });

  it('leaves out a thread without a reply, as the Threads page does, until one of its own is sending', () => {
    renderBoard([
      ['$replied', {}],
      ['$no-reply', { replyCount: 0 }],
      ['$sending', { replyCount: 0, hasPendingSend: true }],
    ]);
    expect(cardsOf('Open')).toEqual(['$replied', '$sending']);
    expect(screen.getByRole('heading', { name: 'Open 2' })).toBeTruthy();
  });

  it('keeps an empty column with 0', () => {
    renderBoard([['$open', {}]]);
    expect(screen.getByRole('heading', { name: 'Working 0' })).toBeTruthy();
    // No list under it, so no Compact "No threads" while the board may still be loading.
    expect(within(column('Working')).queryByRole('list')).toBeNull();
  });

  it('shows the first 20 of Open and Done, and 20 more for each Show more', () => {
    const open = Array.from({ length: 45 }, (_, index): Thread => [
      `$open-${index}`,
      { lastActivityTs: 1000 - index },
    ]);
    const done = Array.from({ length: 21 }, (_, index): Thread => [
      `$done-${index}`,
      { isResolved: true, lastActivityTs: 1000 - index },
    ]);
    renderBoard([...open, ...done]);
    expect(screen.getByRole('heading', { name: 'Open 45' })).toBeTruthy();
    expect(cardsOf('Open')).toHaveLength(20);
    expect(cardsOf('Open')[19]).toBe('$open-19');
    expect(cardsOf('Done')).toHaveLength(20);

    fireEvent.click(within(column('Open')).getByRole('button', { name: 'Show more' }));
    expect(cardsOf('Open')).toHaveLength(40);
    expect(cardsOf('Done')).toHaveLength(20);
    fireEvent.click(within(column('Open')).getByRole('button', { name: 'Show more' }));
    expect(cardsOf('Open')).toHaveLength(45);
    expect(within(column('Open')).queryByRole('button', { name: 'Show more' })).toBeNull();

    fireEvent.click(within(column('Done')).getByRole('button', { name: 'Show more' }));
    expect(cardsOf('Done')).toHaveLength(21);
  });

  it('shows every thread of Working and Later', () => {
    renderBoard(
      Array.from({ length: 50 }, (_, index): Thread => [
        `$t-${index}`,
        index % 2 ? { isStreaming: true } : { snoozedUntilTs: NOW + (index + 1) * MINUTE },
      ])
    );
    expect(cardsOf('Working')).toHaveLength(25);
    expect(cardsOf('Later')).toHaveLength(25);
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  });

  it('puts unread threads first in Open, and the soonest first in Later', () => {
    renderBoard([
      ['$read', { lastActivityTs: 3 }],
      ['$unread', { isUnread: true, lastActivityTs: 1 }],
      ['$late', { snoozedUntilTs: NOW + 9 * MINUTE }],
      ['$soon', { snoozedUntilTs: NOW + MINUTE }],
    ]);
    expect(cardsOf('Open')).toEqual(['$unread', '$read']);
    expect(cardsOf('Later')).toEqual(['$soon', '$late']);
  });

  it('moves a thread out of Later when its snooze ends, with nothing else happening', () => {
    renderBoard([['$snoozed', { snoozedUntilTs: NOW + 5 * MINUTE }]]);
    expect(cardsOf('Later')).toEqual(['$snoozed']);
    act(() => {
      vi.advanceTimersByTime(5 * MINUTE + 1);
    });
    expect(cardsOf('Later')).toEqual([]);
    expect(cardsOf('Open')).toEqual(['$snoozed']);
  });

  it('moves a thread as the index changes, and as a job starts', () => {
    const { update } = renderBoard([['$t', {}]]);
    expect(cardsOf('Open')).toEqual(['$t']);
    update([['$t', { isResolved: true }]]);
    expect(cardsOf('Done')).toEqual(['$t']);
    update([['$t', {}]]);
    expect(cardsOf('Open')).toEqual(['$t']);
    update([['$t', { hasBackgroundJob: true }]]);
    expect(cardsOf('Working')).toEqual(['$t']);
  });

  it('hides ignored threads and shows the empty state if none remain', () => {
    const { ignore } = renderBoard([['$open', {}]]);
    expect(cardsOf('Open')).toEqual(['$open']);
    ignore('$open');
    expect(screen.queryAllByRole('heading')).toEqual([]);
    expect(screen.getByText('No threads')).toBeTruthy();
  });

  it('opens the thread in the room page when a card is chosen', () => {
    renderBoard([['$open', {}]]);
    fireEvent.click(screen.getByRole('button', { name: '$open' }));
    expect(mocks.navigateRoomThread).toHaveBeenCalledWith(ROOM_ID, '$open');
  });

  it('shows one line for a room without a thread, instead of four empty columns', () => {
    renderBoard([]);
    expect(screen.queryAllByRole('heading')).toEqual([]);
    expect(screen.getByText('No threads')).toBeTruthy();
  });

  it('says it is loading, not that there is no thread, until the index has scanned the rooms', () => {
    const { update } = renderBoard([], false);
    expect(screen.queryAllByRole('heading')).toEqual([]);
    expect(screen.getByText('Loading threads')).toBeTruthy();
    update([['$open', {}]]);
    expect(cardsOf('Open')).toEqual(['$open']);
    expect(screen.queryByText('Loading threads')).toBeNull();
  });

  it("loads the room's thread list, and says so above the threads it knows until it is in", () => {
    mocks.listComplete = false;
    renderBoard([['$open', {}]]);
    expect(mocks.loadRoomThreads).toHaveBeenCalledWith(
      room,
      expect.any(Function),
      expect.anything()
    );
    expect(screen.getByText('Loading threads')).toBeTruthy();
    expect(cardsOf('Open')).toEqual(['$open']);
  });

  it("drops the loading line once the room's thread list is in", async () => {
    mocks.listComplete = false;
    let arrive = () => {};
    mocks.loadRoomThreads.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          arrive = () => resolve(undefined);
        })
    );
    renderBoard([['$open', {}]]);
    expect(screen.getByText('Loading threads')).toBeTruthy();
    mocks.listComplete = true;
    await act(async () => {
      arrive();
      await Promise.resolve();
    });
    expect(screen.queryByText('Loading threads')).toBeNull();
    expect(cardsOf('Open')).toEqual(['$open']);
  });

  it('says it is loading, not that there is no thread, while the thread list is out', () => {
    mocks.listComplete = false;
    renderBoard([]);
    expect(screen.queryAllByRole('heading')).toEqual([]);
    expect(screen.getByText('Loading threads')).toBeTruthy();
  });
});
