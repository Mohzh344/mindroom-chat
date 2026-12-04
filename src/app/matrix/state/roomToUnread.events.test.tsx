// @vitest-environment jsdom
import { EventEmitter } from 'events';
import { renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import type { ReactNode } from 'react';
import { ClientEvent, MatrixEvent, ReceiptType, RelationType, RoomEvent } from 'matrix-js-sdk';
import { synthesizeReceipt } from 'matrix-js-sdk/lib/models/read-receipt';
import { describe, expect, it, vi } from 'vitest';
import { markThreadAsRead, markThreadFinishAsRead } from '../../notifications/readReceipts';
import { roomToUnreadAtom, sendOwnReceipt, useBindRoomToUnreadAtom } from './roomToUnread';

const USER_ID = '@reader:example.org';
const THREAD_ID = '$root';

const message = (eventId: string, roomId: string) =>
  new MatrixEvent({
    content: { body: eventId, msgtype: 'm.text' },
    event_id: eventId,
    origin_server_ts: 1,
    room_id: roomId,
    sender: '@writer:example.org',
    type: 'm.room.message',
  });

const threadReply = (eventId: string, roomId: string, sender: string, ts: number) =>
  new MatrixEvent({
    content: {
      body: eventId,
      msgtype: 'm.text',
      'm.relates_to': { event_id: THREAD_ID, rel_type: RelationType.Thread },
    },
    event_id: eventId,
    origin_server_ts: ts,
    room_id: roomId,
    sender,
    type: 'm.room.message',
  });

const finishOf = (target: MatrixEvent, id: string, ts: number) =>
  new MatrixEvent({
    ...target.event,
    event_id: id,
    origin_server_ts: ts,
    content: {
      'm.relates_to': { rel_type: RelationType.Replace, event_id: target.getId() },
      'm.new_content': {
        msgtype: 'm.text',
        body: 'Done',
        'io.mindroom.stream_status': 'completed',
      },
    },
  });

/** A room whose counts, membership and loaded messages the test changes. */
const makeRoom = (roomId = '!desk:example.org') => {
  const state = {
    main: { total: 0, highlight: 0 },
    thread: { total: 0, highlight: 0 },
    membership: 'join',
    events: [] as MatrixEvent[],
  };
  return Object.assign(new EventEmitter(), {
    roomId,
    state,
    getMyMembership: () => state.membership,
    isSpaceRoom: () => false,
    getUnreadNotificationCount: vi.fn(
      (type: 'total' | 'highlight' = 'total') => state.main[type] + state.thread[type]
    ),
    getRoomUnreadNotificationCount: (type: 'total' | 'highlight' = 'total') => state.main[type],
    getThreadUnreadNotificationCount: (threadId: string, type: 'total' | 'highlight' = 'total') =>
      threadId === THREAD_ID ? state.thread[type] : 0,
    getLiveTimeline: () => ({ getEvents: () => state.events }),
    getEventReadUpTo: () => null,
  });
};

const setUp = (room = makeRoom()) => {
  const mx = Object.assign(new EventEmitter(), {
    getRooms: () => [room],
    getUserId: () => USER_ID,
  });
  const store = createStore();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>{children}</Provider>
  );
  const { unmount } = renderHook(() => useBindRoomToUnreadAtom(mx as never), { wrapper });
  const entry = (roomId = room.roomId) => store.get(roomToUnreadAtom).get(roomId);
  /** Announces a read receipt of the user on the event. */
  const emitReceipt = (event = message('$read', room.roomId)) =>
    mx.emit(RoomEvent.Receipt, synthesizeReceipt(USER_ID, event, ReceiptType.Read), room);
  return { mx, room, entry, emitReceipt, unmount };
};

/** Lets the recount that waits for the end of a burst of count changes run. */
const afterCounts = () => Promise.resolve();

describe('useBindRoomToUnreadAtom', () => {
  it('lists a room for a new message without a count, at once', () => {
    const { mx, room, entry } = setUp();
    expect(entry()).toBeUndefined();
    const event = message('$new', room.roomId);
    room.state.events = [event];
    mx.emit(RoomEvent.Timeline, event, room, false, false, { liveEvent: true });
    expect(entry()).toEqual({ total: 0, highlight: 0 });
  });

  it('counts the room again when the server changes its notification count', async () => {
    const { room, entry } = setUp();
    room.state.main.total = 2;
    room.emit(RoomEvent.UnreadNotifications, room.state.main);
    await afterCounts();
    expect(entry()).toEqual({ total: 2, highlight: 0 });
  });

  it('counts the room again when its highlight count changes', async () => {
    const room = makeRoom();
    room.state.main.total = 1;
    const { entry } = setUp(room);
    expect(entry()).toEqual({ total: 1, highlight: 0 });
    room.state.main.highlight = 1;
    room.emit(RoomEvent.UnreadNotifications, room.state.main);
    await afterCounts();
    expect(entry()).toEqual({ total: 1, highlight: 1 });
  });

  it('counts the room again when the counts of a thread change, and when they are reset', async () => {
    const { room, entry } = setUp();
    room.state.thread = { total: 3, highlight: 1 };
    room.emit(RoomEvent.UnreadNotifications, room.state.thread, THREAD_ID);
    await afterCounts();
    expect(entry()).toEqual({ total: 3, highlight: 1 });

    // The SDK's reset before a sync's thread counts has no arguments.
    room.state.thread = { total: 0, highlight: 0 };
    room.emit(RoomEvent.UnreadNotifications);
    await afterCounts();
    expect(entry()).toBeUndefined();
  });

  it('counts the room once for a burst of count changes, with the last counts', async () => {
    const { room, entry } = setUp();
    room.getUnreadNotificationCount.mockClear();
    const queued = vi.spyOn(globalThis, 'queueMicrotask');
    for (let total = 1; total <= 100; total += 1) {
      room.state.thread.total = total;
      room.emit(RoomEvent.UnreadNotifications, room.state.thread, THREAD_ID);
    }
    await afterCounts();
    expect(entry()).toEqual({ total: 100, highlight: 0 });
    // One count: the total and the highlights.
    expect(room.getUnreadNotificationCount).toHaveBeenCalledTimes(2);
    // A sync of a room with hundreds of threads announces a thousand changes.
    expect(queued).toHaveBeenCalledTimes(1);
    queued.mockRestore();

    room.state.thread.total = 101;
    room.emit(RoomEvent.UnreadNotifications, room.state.thread, THREAD_ID);
    await afterCounts();
    expect(entry()).toEqual({ total: 101, highlight: 0 });
  });

  it('counts the room again for a count change after a new message in the same task', async () => {
    const { mx, room, entry } = setUp();
    room.state.main.total = 1;
    room.emit(RoomEvent.UnreadNotifications, room.state.main);
    mx.emit(RoomEvent.Timeline, message('$new', room.roomId), room, false, false, {
      liveEvent: true,
    });
    expect(entry()).toEqual({ total: 1, highlight: 0 });
    room.state.main.total = 2;
    room.emit(RoomEvent.UnreadNotifications, room.state.main);
    await afterCounts();
    expect(entry()).toEqual({ total: 2, highlight: 0 });
  });

  it('keeps the counts a receipt of this client lowered after a count change before it', async () => {
    // Sending a receipt, the SDK sets the highlight count before it announces the receipt.
    const { room, entry, emitReceipt } = setUp();
    room.state.main.total = 3;
    room.state.thread.total = 2;
    sendOwnReceipt(() => {
      room.emit(RoomEvent.UnreadNotifications, room.state.main);
      emitReceipt();
    });
    expect(entry()).toEqual({ total: 2, highlight: 0 });
    await afterCounts();
    expect(entry()).toEqual({ total: 2, highlight: 0 });
  });

  it('counts the room again for a receipt of the user from a sync, at once', () => {
    const { room, entry, emitReceipt } = setUp();
    room.state.main.total = 4;
    emitReceipt();
    expect(entry()).toEqual({ total: 4, highlight: 0 });
  });

  it('lowers the counts of the thread for a receipt this client sends in it', () => {
    const room = makeRoom();
    room.state.main.total = 3;
    room.state.thread.total = 2;
    const { entry, emitReceipt } = setUp(room);
    expect(entry()?.total).toBe(5);
    sendOwnReceipt(() =>
      emitReceipt(threadReply('$newest', room.roomId, '@writer:example.org', 3))
    );
    expect(entry()?.total).toBe(3);
  });

  it.each([
    'newer loaded reply',
    'newer bundled reply',
    'another later finish',
    'unknown tail',
    'known tail',
  ])('scopes the finish receipt without clearing unread counts past a %s', async (caseName) => {
    const room = makeRoom();
    room.state.main = { total: 3, highlight: 0 };
    room.state.thread = { total: 2, highlight: 1 };
    const { mx, entry, emitReceipt } = setUp(room);
    const reply = threadReply('$reply', room.roomId, '@writer:example.org', 1);
    const laterTs = caseName === 'newer loaded reply' || caseName === 'newer bundled reply' ? 4 : 2;
    const later = threadReply('$later', room.roomId, '@writer:example.org', laterTs);
    const finish = finishOf(reply, '$finish', 3);
    reply.makeReplaced(finish);
    if (caseName === 'another later finish')
      later.makeReplaced(finishOf(later, '$other-finish', 4));
    const events = caseName === 'newer bundled reply' ? [reply] : [reply, later];
    const thread = {
      room,
      roomId: room.roomId,
      id: THREAD_ID,
      events,
      replyToEvent: later,
      getEventReadUpTo: () => reply.getId(),
      getReadReceiptForUserId: () => undefined,
    };
    const client = Object.assign(mx, {
      sendReceipt: vi.fn((target: MatrixEvent) => {
        emitReceipt(target);
      }),
    });
    const loadedTail = caseName === 'unknown tail' ? undefined : events;

    await markThreadFinishAsRead(client as never, thread as never, finish, true, loadedTail);

    expect(client.sendReceipt).toHaveBeenCalledExactlyOnceWith(
      expect.any(MatrixEvent),
      ReceiptType.ReadPrivate,
      { thread_id: THREAD_ID }
    );
    const target = client.sendReceipt.mock.calls[0]![0];
    expect(target.getId()).toBe(finish.getId());
    expect(target.threadRootId).toBe(THREAD_ID);
    expect(entry()).toEqual(
      caseName === 'known tail' ? { total: 3, highlight: 0 } : { total: 5, highlight: 1 }
    );
  });

  it.each(['none', 'shown replies', 'SDK timeline', 'SDK summary'])(
    'sends the bottom reply receipt without clearing past a newer finish (source: %s)',
    async (source) => {
      const room = makeRoom();
      room.state.main = { total: 3, highlight: 0 };
      room.state.thread = { total: 2, highlight: 1 };
      const { mx, entry, emitReceipt } = setUp(room);
      const earlier = threadReply('$earlier', room.roomId, '@writer:example.org', 100);
      const bottom = threadReply('$bottom', room.roomId, '@writer:example.org', 200);
      if (source !== 'none') earlier.makeReplaced(finishOf(earlier, '$finish', 300));
      const shown = source === 'shown replies' ? [earlier, bottom] : [bottom];
      const thread = {
        room,
        id: THREAD_ID,
        events: source === 'SDK timeline' ? [earlier, bottom] : [bottom],
        replyToEvent: source === 'SDK summary' ? earlier : bottom,
        getEventReadUpTo: () => null,
        getReadReceiptForUserId: () => undefined,
      };
      Object.assign(room, { getThread: () => thread, findEventById: () => undefined });
      const client = Object.assign(mx, {
        getRoom: () => room,
        sendReceipt: vi.fn((target: MatrixEvent) => {
          emitReceipt(target);
        }),
      });

      await markThreadAsRead(client as never, room.roomId, THREAD_ID, true, undefined, shown);

      expect(client.sendReceipt).toHaveBeenCalledExactlyOnceWith(bottom, ReceiptType.ReadPrivate, {
        thread_id: THREAD_ID,
      });
      expect(entry()).toEqual(
        source === 'none' ? { total: 3, highlight: 0 } : { total: 5, highlight: 1 }
      );
    }
  );

  it('keeps the counts for a receipt the SDK makes up on an older reply of the user', () => {
    // Loading the thread, the SDK gives the user a receipt on their own reply, which two
    // replies of someone else's follow.
    const room = makeRoom();
    room.state.main.total = 3;
    room.state.thread.total = 2;
    const { entry, emitReceipt } = setUp(room);
    emitReceipt(threadReply('$own', room.roomId, USER_ID, 1));
    expect(entry()?.total).toBe(5);
  });

  it('drops the room when the user leaves it and lists it again on a join, at once', () => {
    const room = makeRoom();
    room.state.main.total = 1;
    const { mx, entry } = setUp(room);
    expect(entry()).toEqual({ total: 1, highlight: 0 });
    room.state.membership = 'leave';
    mx.emit(RoomEvent.MyMembership, room, 'leave');
    expect(entry()).toBeUndefined();
    room.state.membership = 'join';
    mx.emit(RoomEvent.MyMembership, room, 'join');
    expect(entry()).toEqual({ total: 1, highlight: 0 });
  });

  it('watches the counts of a room that arrives later', async () => {
    const { mx, entry } = setUp();
    const later = makeRoom('!later:example.org');
    later.state.main.total = 1;
    mx.emit(ClientEvent.Room, later);
    expect(entry(later.roomId)).toEqual({ total: 1, highlight: 0 });
    later.state.main.total = 2;
    later.emit(RoomEvent.UnreadNotifications, later.state.main);
    await afterCounts();
    expect(entry(later.roomId)).toEqual({ total: 2, highlight: 0 });
  });

  it('leaves a deleted room out after a count change before the deletion', async () => {
    const { mx, room, entry } = setUp();
    room.state.main.total = 1;
    room.emit(RoomEvent.UnreadNotifications, room.state.main);
    mx.emit(ClientEvent.DeleteRoom, room.roomId);
    await afterCounts();
    expect(entry()).toBeUndefined();
  });

  it('counts nothing after it stops', async () => {
    const { room, entry, unmount } = setUp();
    room.state.main.total = 1;
    room.emit(RoomEvent.UnreadNotifications, room.state.main);
    unmount();
    await afterCounts();
    expect(entry()).toBeUndefined();
  });

  it('skips live edit and reaction events in handleTimeline', () => {
    const { mx, room } = setUp();
    room.getUnreadNotificationCount.mockClear();
    const edit = new MatrixEvent({
      event_id: '$edit',
      room_id: room.roomId,
      sender: '@writer:example.org',
      type: 'm.room.message',
      content: {
        body: '* edited',
        msgtype: 'm.text',
        'm.relates_to': { rel_type: RelationType.Replace, event_id: '$target' },
      },
    });
    const reaction = new MatrixEvent({
      event_id: '$react',
      room_id: room.roomId,
      sender: '@writer:example.org',
      type: 'm.reaction',
      content: {
        'm.relates_to': { rel_type: RelationType.Annotation, event_id: '$target', key: '👍' },
      },
    });
    mx.emit(RoomEvent.Timeline, edit, room, false, false, { liveEvent: true });
    mx.emit(RoomEvent.Timeline, reaction, room, false, false, { liveEvent: true });
    expect(room.getUnreadNotificationCount).not.toHaveBeenCalled();
  });
});
