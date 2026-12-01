// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import {
  ClientEvent,
  createClient,
  MatrixEvent,
  NotificationCountType,
  ReceiptType,
  RelationType,
  Room,
} from 'matrix-js-sdk';
import type { PropsWithChildren } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { DAY_MS } from '../../event-store/threads/threadTimeFilter';
import type { ThreadRecord } from '../../event-store/threads/types';
import {
  buildCrossRoomThreadIndexEntry,
  crossRoomThreadIndexAtom,
} from '../cross-room/crossRoomThreadIndex';
import { roomEntriesAtom } from '../cross-room/roomThreadEntries';
import { readThreadSignals } from '../cross-room/threadSignals';
import { useRoomStaleThreads } from './useRoomStaleThreads';

const now = Date.UTC(2026, 10, 29, 12);
const roomId = '!workshop:example.org';
const userId = '@reader:example.org';

function record(threadRootId: string, age: number): ThreadRecord {
  return {
    roomId,
    threadRootId,
    absoluteIndex: 0,
    presentation: {
      rootPreviewText: threadRootId,
      summaryInfo: undefined,
      summaryText: undefined,
      primarySummaryText: undefined,
      recentThreadSummaryText: undefined,
      latestReplyPreviewText: undefined,
      lastSenderId: undefined,
      lastSenderDisplayName: undefined,
      messageCount: 2,
      participantIds: [userId],
      replyParticipantIds: [],
    },
    status: {
      isKnownThreadRoot: true,
      replyCount: 1,
      isResolved: false,
      isUnread: false,
      isStreaming: false,
      scheduledTaskCount: 0,
      tags: [],
      lastActivityTs: now - age * DAY_MS,
    },
    cache: { eventCount: 0, relationSnapshotComplete: false, tailLoaded: false },
  };
}

function setup(...rows: ThreadRecord[]) {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  const room = new Room(roomId, mx, userId);
  const store = createStore();
  const records = new Map(rows.map((row) => [row.threadRootId, row]));
  expect(store.get(roomEntriesAtom(roomId)).size).toBe(0);
  return {
    room,
    records,
    store,
    useHook: () =>
      renderHook(
        function useStale({ index, pinnedEventIds }) {
          return useRoomStaleThreads({
            room,
            records: index,
            pinnedEventIds,
            enabled: true,
            snoozeNow: now,
          });
        },
        {
          initialProps: { index: records, pinnedEventIds: [] as string[] },
          wrapper: ({ children }: PropsWithChildren) => (
            <Provider store={store}>{children}</Provider>
          ),
        }
      ),
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('protects a Matrix-highlighted thread missing from the cross-room index', () => {
  const { room, useHook } = setup(record('$missed-index', 42), record('$read', 45));
  room.setThreadUnreadNotificationCount('$missed-index', NotificationCountType.Highlight, 1);
  const { result } = useHook();
  expect(result.current.eligibleIds).toEqual(new Set(['$read']));
  expect(result.current.classifyForDays(30).skipped).toMatchObject([
    { record: { threadRootId: '$missed-index' }, reason: 'unread' },
  ]);
});

it('reclassifies when the thread index supplies new pins', () => {
  const { records, useHook } = setup(record('$old', 45));
  const { result, rerender } = useHook();
  expect(result.current.eligibleIds).toEqual(new Set(['$old']));
  rerender({ index: records, pinnedEventIds: ['$old'] });
  expect(result.current.eligibleIds?.size).toBe(0);
  expect(result.current.classifyForDays(14).skipped).toMatchObject([{ reason: 'pinned' }]);
});

it.each(['unindexed', 'indexed', 'bundled', 'bundled ordinary reply'])(
  'classifies a 31-day-old read thread with a question or ordinary reply (%s)',
  async (source) => {
    const ordinaryReply = source === 'bundled ordinary reply';
    const bundled = source === 'bundled' || ordinaryReply;
    const old = record(ordinaryReply ? '$old-reply' : '$old-question', 31);
    const asker = '@someone:example.org';
    old.presentation.participantIds = [asker];
    const { room, store, useHook } = setup(old);
    const { threadRootId } = old;
    const ts = now - 31 * DAY_MS;
    const root = new MatrixEvent({
      event_id: threadRootId,
      room_id: roomId,
      type: 'm.room.message',
      sender: asker,
      origin_server_ts: ts - 1,
      content: { msgtype: 'm.text', body: 'Please polish the deck' },
    });
    const replyId = ordinaryReply ? '$reply' : '$question';
    const reply = new MatrixEvent({
      event_id: replyId,
      room_id: roomId,
      type: 'm.room.message',
      sender: '@mindroom_helper:example.org',
      origin_server_ts: ts,
      content: {
        msgtype: 'm.text',
        body: ordinaryReply ? 'The deck is ready.' : 'Which deck?',
        ...(!ordinaryReply && {
          'io.mindroom.interactive': {
            question_text: 'Which deck?',
            options: { '✅': 'Latest' },
            source_event_id: threadRootId,
          },
        }),
        'm.relates_to': { rel_type: RelationType.Thread, event_id: threadRootId },
      },
    });
    vi.spyOn(room.client, 'supportsThreads').mockReturnValue(true);
    room.client.store.storeRoom(room);
    room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false });
    if (bundled) {
      room.client.threadSupportPending = Promise.resolve();
      const title = {
        ...reply.event,
        event_id: '$title',
        origin_server_ts: ts + 1,
        content: {
          msgtype: 'm.notice',
          body: 'Deck review',
          'io.mindroom.thread_summary': { version: 1, summary: 'Deck review' },
          'm.relates_to': { rel_type: RelationType.Thread, event_id: threadRootId },
        },
      };
      root.setUnsigned({
        'm.relations': {
          'm.thread': {
            count: 2,
            latest_event: title,
            'io.mindroom.latest_reply': reply.event,
          },
        },
      });
    }
    const thread = room.createThread(threadRootId, root, bundled ? [] : [reply], false);
    if (bundled) {
      expect(thread.initialEventsFetched).toBe(false);
      expect(thread.events).toHaveLength(0);
      expect(thread.replyToEvent?.getId()).toBe('$title');
    } else {
      await vi.waitFor(() => expect(thread.events.at(-1)?.getId()).toBe(replyId));
    }
    room.addReceipt(
      new MatrixEvent({
        type: 'm.receipt',
        room_id: roomId,
        content: {
          [replyId]: { [ReceiptType.Read]: { [userId]: { thread_id: threadRootId, ts } } },
        },
      })
    );
    if (source === 'indexed') {
      const entry = buildCrossRoomThreadIndexEntry({ room, threadRootId, currentUserId: userId });
      if (!entry) throw new Error('Expected a cross-room index entry');
      expect(entry.isInvolved).toBe(false);
      store.set(crossRoomThreadIndexAtom, (snapshot) => ({
        ...snapshot,
        entries: new Map([[entry.key, entry]]),
      }));
    }

    const { result } = useHook();
    if (ordinaryReply) {
      const signals = readThreadSignals(room, threadRootId, userId, now);
      expect(signals.lastReply?.eventId).toBe(replyId);
      expect(signals.newCount).toBe(0);
      expect(result.current.eligibleIds).toEqual(new Set([threadRootId]));
      expect(thread.events).toHaveLength(0);
      return;
    }
    expect(result.current.eligibleIds?.size).toBe(0);
    expect(result.current.classifyForDays(30).skipped).toMatchObject([
      { record: { threadRootId }, reason: 'waiting' },
    ]);

    if (bundled) {
      const loaded = new MatrixEvent({
        ...reply.event,
        content: { ...reply.getContent(), 'io.mindroom.interactive': undefined },
      });
      thread.getUnfilteredTimelineSet().addLiveEvent(loaded, { addToState: false });
      expect(room.findEventById('$question')).toBe(loaded);
      expect(result.current.classifyForDays(30).eligibleIds).toEqual(new Set([threadRootId]));
      return;
    }

    const answer = new MatrixEvent({
      event_id: '$answer',
      room_id: roomId,
      type: 'm.reaction',
      sender: asker,
      origin_server_ts: now,
      content: {
        'm.relates_to': { rel_type: RelationType.Annotation, event_id: '$question', key: '✅' },
      },
    });
    await act(async () => {
      room.getUnfilteredTimelineSet().relations.aggregateChildEvent(answer);
      room.client.emit(ClientEvent.Event, answer);
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(result.current.eligibleIds).toEqual(new Set([threadRootId]));
  }
);

it('follows total-only unread counts even when the room total is unchanged', () => {
  const { room, useHook } = setup(record('$unloaded', 42), record('$newly-unread', 45));
  room.setThreadUnreadNotificationCount('$unloaded', NotificationCountType.Total, 1);
  room.setThreadUnreadNotificationCount('$unloaded', NotificationCountType.Highlight, 0);
  const { result } = useHook();
  const { classifyForDays, eligibleIds } = result.current;
  expect(eligibleIds).toEqual(new Set(['$newly-unread']));
  expect(classifyForDays(30).skipped).toMatchObject([
    { record: { threadRootId: '$unloaded' }, reason: 'unread' },
  ]);

  act(() => {
    room.setThreadUnreadNotificationCount('$unloaded', NotificationCountType.Total, 0);
    room.setThreadUnreadNotificationCount('$newly-unread', NotificationCountType.Total, 1);
  });
  expect(room.getUnreadNotificationCount(NotificationCountType.Total)).toBe(1);
  expect(result.current.eligibleIds).toEqual(new Set(['$unloaded']));

  // The prior list's callback still reads live counts when submit rechecks its selection.
  const rechecked = classifyForDays(30, eligibleIds);
  expect(rechecked.eligibleIds.size).toBe(0);
  expect(rechecked.skipped).toMatchObject([
    { record: { threadRootId: '$newly-unread' }, reason: 'unread' },
  ]);
});

it('adds a thread to the eligible IDs exactly when it reaches the cutoff', () => {
  const aging = record('$aging', 30);
  aging.status.lastActivityTs = now - 30 * DAY_MS + 1_000;
  const { useHook } = setup(aging);
  const { result } = useHook();

  act(() => {
    vi.advanceTimersByTime(999);
  });
  expect(result.current.eligibleIds).toEqual(new Set());
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(result.current.eligibleIds).toEqual(new Set(['$aging']));
  expect(result.current.classifyForDays(30).eligibleIds).toEqual(result.current.eligibleIds);
});

it('refreshes alternate cutoffs when no default cutoff wake is pending', () => {
  const { useHook } = setup(record('$almost-old', 59));
  const { result } = useHook();
  expect(result.current.classifyForDays(60).eligibleIds.size).toBe(0);

  act(() => {
    vi.advanceTimersByTime(DAY_MS);
  });
  expect(result.current.now).toBe(now);
  act(() => result.current.refreshNow());
  expect(result.current.now).toBe(now + DAY_MS);
  expect(result.current.classifyForDays(60).eligibleIds).toEqual(new Set(['$almost-old']));
});

it('keeps a filtered review within its advertised scope at every cutoff', () => {
  const rows = [record('$visible', 44), record('$hidden', 50), record('$also-hidden', 18)];
  const { useHook } = setup(...rows);
  const { result, rerender } = useHook();
  const roomWide = result.current.eligibleIds;
  expect(roomWide).toEqual(new Set(['$visible', '$hidden']));
  const scope = new Set(['$visible']);
  expect(result.current.classifyForDays(30, scope).eligibleIds).toEqual(scope);
  expect(result.current.classifyForDays(14, scope).eligibleIds).toEqual(scope);
  expect(result.current.classifyForDays(60, scope).eligibleIds.size).toBe(0);
  expect(result.current.classifyForDays(14).eligibleIds.size).toBe(3);

  rerender({
    index: new Map(rows.map((row) => [row.threadRootId, { ...row }])),
    pinnedEventIds: [],
  });
  expect(result.current.eligibleIds).toBe(roomWide);
});
