import { createClient, MatrixEvent, Method, ReceiptType, RelationType, Room } from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getThreadReadState, getThreadUnread } from '../event-store/threads/roomThreadList';
import { markMainTimelineAsRead, markRoomAndThreadsAsRead, markThreadAsRead } from './readReceipts';

const ROOM_ID = '!receipts:example.org';
const USER_ID = '@alice:example.org';

const message = (id: string, ts: number, threadId?: string) =>
  new MatrixEvent({
    event_id: id,
    room_id: ROOM_ID,
    sender: '@bob:example.org',
    type: 'm.room.message',
    origin_server_ts: ts,
    content: {
      msgtype: 'm.text',
      body: id,
      ...(threadId
        ? { 'm.relates_to': { rel_type: RelationType.Thread, event_id: threadId } }
        : {}),
    },
  });

const setupRoom = async () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: USER_ID });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const room = new Room(ROOM_ID, mx, USER_ID);
  mx.store.storeRoom(room);
  const requests = vi.spyOn(mx.http, 'authedRequest').mockResolvedValue({});
  const root = message('$root', 1000);
  const reply = message('$reply', 3000, '$root');
  root.setUnsigned({
    'm.relations': {
      [RelationType.Thread]: {
        count: 2,
        current_user_participated: true,
        latest_event: reply.event,
      },
    },
  });
  room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false });
  const thread = room.createThread('$root', root, [], false);
  // An unopened thread keeps the real summary-only SDK state: its history loads when opened.
  await vi.waitFor(() => expect(thread.replyToEvent?.getId()).toBe('$reply'));
  expect(thread.initialEventsFetched).toBe(false);
  // Establish prior threaded-receipt use so the SDK's legacy-client migration
  // heuristic does not treat every subsequently loaded reply as already read.
  room.addReceipt(
    new MatrixEvent({
      type: 'm.receipt',
      room_id: ROOM_ID,
      content: {
        $earlier: { [ReceiptType.Read]: { [USER_ID]: { thread_id: '$root', ts: 2000 } } },
      },
    })
  );
  return { mx, room, thread, requests };
};

describe('thread receipt unread state with SDK models', () => {
  let previousThreadSupport: FeatureSupport;

  beforeEach(() => {
    previousThreadSupport = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
  });

  afterEach(() => {
    Thread.hasServerSideSupport = previousThreadSupport;
    vi.restoreAllMocks();
  });

  it.each([false, true])(
    'clears a summary-only thread when marked read (private: %s)',
    async (privateReceipt) => {
      const { mx, thread, requests } = await setupRoom();
      expect(thread.events.some((event) => event.getId() === '$reply')).toBe(false);
      expect(getThreadUnread(thread, USER_ID)).toBe(true);

      await markThreadAsRead(mx, ROOM_ID, '$root', privateReceipt);

      expect(getThreadUnread(thread, USER_ID)).toBe(false);
      expect(requests).toHaveBeenCalledWith(
        'POST',
        `/rooms/${encodeURIComponent(ROOM_ID)}/receipt/${
          privateReceipt ? ReceiptType.ReadPrivate : ReceiptType.Read
        }/%24reply`,
        undefined,
        { thread_id: '$root' }
      );
    }
  );

  it.each([false, true])(
    'clears a summary-only thread when the whole room is marked read (private: %s)',
    async (privateReceipt) => {
      const { mx, thread } = await setupRoom();
      expect(getThreadUnread(thread, USER_ID)).toBe(true);

      await markRoomAndThreadsAsRead(mx, ROOM_ID, privateReceipt);

      expect(getThreadUnread(thread, USER_ID)).toBe(false);
    }
  );

  it('keeps a thread read after the server acknowledges a bundled finish on an earlier reply', async () => {
    const { mx, room, thread, requests } = await setupRoom();
    const answer = message('$answer', 2500, '$root');
    const later = message('$reply', 3000, '$root');
    const finish = new MatrixEvent({
      ...message('$finish', 4000).event,
      content: {
        'm.relates_to': { rel_type: RelationType.Replace, event_id: '$answer' },
        'm.new_content': {
          msgtype: 'm.text',
          body: 'Done',
          'io.mindroom.stream_status': 'completed',
        },
      },
    });
    const acknowledge = (id: string, ts: number) =>
      room.addReceipt(
        new MatrixEvent({
          type: 'm.receipt',
          room_id: ROOM_ID,
          content: { [id]: { [ReceiptType.Read]: { [USER_ID]: { thread_id: '$root', ts } } } },
        })
      );
    thread.addEvents([answer, later], false);
    await vi.waitFor(() => expect(thread.findEventById('$reply')).toBe(later));
    acknowledge('$reply', 3500);
    expect(getThreadUnread(thread, USER_ID)).toBe(false);

    answer.setUnsigned({ 'm.relations': { [RelationType.Replace]: finish.event } });
    expect(thread.findEventById('$finish')).toBeUndefined();
    expect(getThreadUnread(thread, USER_ID)).toBe(true);

    await markThreadAsRead(mx, ROOM_ID, '$root', false);

    expect(requests).toHaveBeenCalledWith(
      'POST',
      `/rooms/${encodeURIComponent(ROOM_ID)}/receipt/${ReceiptType.Read}/%24finish`,
      undefined,
      { thread_id: '$root' }
    );
    expect(getThreadUnread(thread, USER_ID)).toBe(false);
    acknowledge('$finish', 4200);
    expect(thread.getReadReceiptForUserId(USER_ID, true)?.eventId).toBe('$finish');
    expect(getThreadReadState(thread, USER_ID)?.readUpToTs).toBe(4000);
    expect(getThreadUnread(thread, USER_ID)).toBe(false);
  });

  it('reads no reply of a thread whose view shows only its root yet', async () => {
    const { mx, room, thread, requests } = await setupRoom();
    const root = room.findEventById('$root');

    await markThreadAsRead(mx, ROOM_ID, '$root', false, undefined, root ? [root] : []);

    const threadReceipts = requests.mock.calls.filter(
      ([method, path, , body]) =>
        method === Method.Post &&
        String(path).includes('/receipt/') &&
        (body as { thread_id?: string } | undefined)?.thread_id === '$root'
    );
    expect(threadReceipts).toEqual([]);
    expect(getThreadUnread(thread, USER_ID)).toBe(true);
  });

  it('reads a thread up to the reply its view shows, not the newer one it knows', async () => {
    const { mx, room, thread, requests } = await setupRoom();
    const shown = [room.findEventById('$root'), message('$first', 2500, '$root')].filter(
      (event): event is MatrixEvent => !!event
    );

    await markThreadAsRead(mx, ROOM_ID, '$root', false, undefined, shown);

    expect(requests).toHaveBeenCalledWith(
      'POST',
      `/rooms/${encodeURIComponent(ROOM_ID)}/receipt/${ReceiptType.Read}/%24first`,
      undefined,
      { thread_id: '$root' }
    );
    expect(requests).not.toHaveBeenCalledWith(
      'POST',
      expect.stringContaining('%24reply'),
      undefined,
      expect.anything()
    );
    expect(getThreadUnread(thread, USER_ID)).toBe(true);
  });

  it('does not resend a receipt for an already-read summary-only reply', async () => {
    const { mx, requests } = await setupRoom();
    await markThreadAsRead(mx, ROOM_ID, '$root', false);
    requests.mockClear();

    await markThreadAsRead(mx, ROOM_ID, '$root', false);

    expect(requests).not.toHaveBeenCalled();
  });

  it('preserves unread thread replies when only the main timeline is read', async () => {
    const { mx, thread } = await setupRoom();

    await markMainTimelineAsRead(mx, ROOM_ID, false);

    expect(getThreadUnread(thread, USER_ID)).toBe(true);
  });

  it('reads thread replies with an unthreaded receipt, not a main one on a newer event', async () => {
    const { mx, room, thread } = await setupRoom();
    room.getUnfilteredTimelineSet().addLiveEvent(message('$card', 4000), { addToState: false });

    await markMainTimelineAsRead(mx, ROOM_ID, false);
    expect(room.getEventReadUpTo(USER_ID)).toBe('$card');
    expect(getThreadUnread(thread, USER_ID)).toBe(true);

    await markRoomAndThreadsAsRead(mx, ROOM_ID, false);
    expect(getThreadUnread(thread, USER_ID)).toBe(false);
  });

  it('keeps a later reply unread after whole-room marking and history hydration', async () => {
    const { mx, thread } = await setupRoom();
    await markRoomAndThreadsAsRead(mx, ROOM_ID, false);
    expect(getThreadUnread(thread, USER_ID)).toBe(false);

    thread.addEvent(message('$reply', 3000, '$root'), false, false);
    expect(getThreadUnread(thread, USER_ID)).toBe(false);
    thread.addEvent(message('$later', 4000, '$root'), false, false);

    expect(getThreadUnread(thread, USER_ID)).toBe(true);
  });

  it.each([ReceiptType.Read, ReceiptType.ReadPrivate])(
    'honors a synchronized %s receipt on a summary-only reply',
    async (receiptType) => {
      const { room, thread } = await setupRoom();
      room.addReceipt(
        new MatrixEvent({
          type: 'm.receipt',
          room_id: ROOM_ID,
          content: { $reply: { [receiptType]: { [USER_ID]: { thread_id: '$root', ts: 3500 } } } },
        })
      );

      expect(getThreadUnread(thread, USER_ID)).toBe(false);
    }
  );

  it.each([ReceiptType.Read, ReceiptType.ReadPrivate])(
    'uses a newer synchronized %s receipt when an older local receipt is retained',
    async (receiptType) => {
      const { mx, room, thread, requests } = await setupRoom();
      room.addLocalEchoReceipt(USER_ID, message('$previous', 2500, '$root'), receiptType);
      room.addReceipt(
        new MatrixEvent({
          type: 'm.receipt',
          room_id: ROOM_ID,
          content: { $reply: { [receiptType]: { [USER_ID]: { thread_id: '$root', ts: 3500 } } } },
        })
      );

      expect(getThreadUnread(thread, USER_ID)).toBe(false);
      requests.mockClear();
      await markThreadAsRead(mx, ROOM_ID, '$root', receiptType === ReceiptType.ReadPrivate);
      // No thread receipt again. The root, which the server keeps counting in the main timeline
      // after the reader's reply in its thread (mindroom-tuwunel #139), gets its main receipt.
      expect(requests).toHaveBeenCalledOnce();
      expect(requests).toHaveBeenCalledWith(
        'POST',
        `/rooms/${encodeURIComponent(ROOM_ID)}/receipt/${receiptType}/%24root`,
        undefined,
        { thread_id: 'main' }
      );
    }
  );

  it('rejects a receipt for a bundled reply that belongs to another thread', async () => {
    const { room, thread } = await setupRoom();
    thread.addEvent(message('$reply', 3000, '$root'), false, false);
    vi.spyOn(thread, 'replyToEvent', 'get').mockReturnValue(
      message('$foreign', 5000, '$other-root')
    );
    room.addReceipt(
      new MatrixEvent({
        type: 'm.receipt',
        room_id: ROOM_ID,
        content: {
          $foreign: { [ReceiptType.Read]: { [USER_ID]: { thread_id: '$root', ts: 5500 } } },
        },
      })
    );

    expect(getThreadUnread(thread, USER_ID)).toBe(true);
  });
});
