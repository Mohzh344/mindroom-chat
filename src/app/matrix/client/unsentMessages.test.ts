// @vitest-environment jsdom
import { setImmediate as nextTurn } from 'node:timers/promises';
import {
  ClientEvent,
  createClient,
  EventStatus,
  MatrixEvent,
  PendingEventOrdering,
  Room,
  RoomEvent,
  SyncState,
  type MatrixClient,
  type UploadResponse,
} from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearUnsentMessages, keepUnsentMessages } from './unsentMessages';

const userId = '@alice:example.org';
const roomId = '!room:example.org';
const STORAGE_KEY = `unsentMessages:${userId}`;

const stored = (): Array<{ roomId: string; txnId: string; content: Record<string, unknown> }> =>
  JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');

const setup = () => {
  const mx: MatrixClient = createClient({ baseUrl: 'https://example.org', userId });
  const room = new Room(roomId, mx, userId, {
    pendingEventOrdering: PendingEventOrdering.Chronological,
  });
  mx.store.storeRoom(room);
  mx.reEmitter.reEmit(room, [RoomEvent.LocalEchoUpdated]);
  const stop = keepUnsentMessages(mx);
  return { mx, room, stop };
};

/** A local echo as the SDK creates it when a message is sent. */
const sendEcho = (room: Room, txnId: string, content: Record<string, unknown>) => {
  const event = new MatrixEvent({
    type: 'm.room.message',
    content,
    event_id: `~${roomId}:${txnId}`,
    sender: userId,
    room_id: roomId,
    origin_server_ts: 1_000,
  });
  event.setTxnId(txnId);
  event.setStatus(EventStatus.SENDING);
  room.addPendingEvent(event, txnId);
  return event;
};

const text = (body: string, extra: Record<string, unknown> = {}) => ({
  msgtype: 'm.text',
  body,
  ...extra,
});

const leave = () => {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

describe('keepUnsentMessages', () => {
  it('keeps a typed message in storage until the server has it, or it is deleted', () => {
    const { room, stop } = setup();
    const first = sendEcho(room, 'txn-1', text('first'));
    const second = sendEcho(room, 'txn-2', text('second'));
    expect(stored().map((message) => message.txnId)).toEqual(['txn-1', 'txn-2']);

    // Unsent, it stays where it was.
    room.updatePendingEvent(second, EventStatus.NOT_SENT);
    expect(stored().map((message) => message.txnId)).toEqual(['txn-1', 'txn-2']);
    expect(stored()[1]?.content).toEqual(text('second'));

    room.updatePendingEvent(first, EventStatus.SENT, '$first');
    expect(stored().map((message) => message.txnId)).toEqual(['txn-2']);

    room.updatePendingEvent(second, EventStatus.CANCELLED);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    stop();
  });

  it('keeps uploaded attachments and long texts, but not edits or an encrypted attachment', () => {
    const { room, stop } = setup();
    const edit = sendEcho(room, 'txn-edit', {
      ...text('* fixed'),
      'm.new_content': text('fixed'),
      'm.relates_to': { rel_type: 'm.replace', event_id: '$original' },
    });
    const file = sendEcho(room, 'txn-file', {
      msgtype: 'm.file',
      body: 'notes.txt',
      url: 'mxc://x/notes',
    });
    const secret = sendEcho(room, 'txn-secret', {
      msgtype: 'm.image',
      body: 'photo.jpg',
      file: { url: 'mxc://x/photo', key: { k: 'secret' } },
    });
    const longText = sendEcho(room, 'txn-long', {
      msgtype: 'm.file',
      body: 'A long message…',
      file: { url: 'mxc://x/long', key: { k: 'text-key' } },
      'io.mindroom.long_text': { version: 2 },
    });
    expect(stored().map((message) => message.txnId)).toEqual(['txn-file', 'txn-long']);
    for (const echo of [edit, file, secret, longText]) {
      room.updatePendingEvent(echo, EventStatus.NOT_SENT);
    }
    stop();
  });

  it('asks before the page goes away while anything is still being sent', () => {
    const { room, stop } = setup();
    expect(leave()).toBe(false);
    const echo = sendEcho(room, 'txn-1', text('on its way'));
    expect(leave()).toBe(true);
    // A failed message is kept for the next start; nothing is on its way any more.
    room.updatePendingEvent(echo, EventStatus.NOT_SENT);
    expect(leave()).toBe(false);
    stop();
    sendEcho(room, 'txn-2', text('after stop'));
    expect(leave()).toBe(false);
  });

  it.each(['resolves', 'rejects'])('warns after stop until an upload %s', async (outcome) => {
    const { mx, room, stop } = setup();
    let settleUpload!: () => void;
    const promise = new Promise<UploadResponse>((resolve, reject) => {
      settleUpload = () => {
        if (outcome === 'resolves') resolve({ content_uri: 'mxc://x/notes' });
        else reject(new Error('Upload failed'));
      };
    });
    const uploads = vi
      .spyOn(mx, 'getCurrentUploads')
      .mockReturnValue([{ promise, loaded: 0, total: 0, abortController: new AbortController() }]);

    stop();
    stop();
    expect.soft(leave()).toBe(true);
    const echo = sendEcho(room, 'txn-in-flight', text('on its way'));
    expect.soft(leave()).toBe(true);
    room.updatePendingEvent(echo, EventStatus.SENT, '$sent');
    expect.soft(leave()).toBe(true);

    // The SDK removes the upload before its public promise settles.
    uploads.mockReturnValue([]);
    settleUpload();

    // Don't catch the upload's rejection here: Vitest reports it if left unhandled.
    await nextTurn();
    expect(leave()).toBe(false);
    sendEcho(room, 'txn-after-upload', text('after upload'));
    expect(leave()).toBe(false);
  });

  it('warns until the send settles but still handles late send results', () => {
    const { room, stop } = setup();
    const echo = sendEcho(room, 'txn-in-flight', text('on its way'));
    expect(stored().map((message) => message.txnId)).toEqual(['txn-in-flight']);
    expect(leave()).toBe(true);

    stop();

    expect(leave()).toBe(true);

    // An HTTP send that was in flight at stop can still complete.
    room.updatePendingEvent(echo, EventStatus.SENT, '$sent');
    expect(leave()).toBe(false);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();

    // Keep a late attachment send if it fails, even after the warning is detached.
    const content = {
      msgtype: 'm.file',
      body: 'A long message…',
      file: { url: 'mxc://x/long', key: { k: 'text-key' } },
      'io.mindroom.long_text': { version: 2 },
    };
    const lateEcho = sendEcho(room, 'txn-after-upload', content);
    expect(leave()).toBe(false);
    room.updatePendingEvent(lateEcho, EventStatus.NOT_SENT);
    expect(stored()).toMatchObject([{ roomId, txnId: 'txn-after-upload', content }]);

    const reopened = setup();
    reopened.mx.emit(ClientEvent.Sync, SyncState.Prepared, null);
    expect(reopened.room.getEventForTxnId('txn-in-flight')).toBeUndefined();
    expect(reopened.room.getEventForTxnId('txn-after-upload')?.status).toBe(EventStatus.NOT_SENT);
    reopened.stop();
  });

  it('warns after stop while an edit that is not saved to storage is still sending', () => {
    const { room, stop } = setup();
    const edit = sendEcho(room, 'txn-edit', {
      ...text('* fixed'),
      'm.new_content': text('fixed'),
      'm.relates_to': { rel_type: 'm.replace', event_id: '$original' },
    });
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();

    stop();
    expect(leave()).toBe(true);

    room.updatePendingEvent(edit, EventStatus.SENT, '$edited');
    expect(leave()).toBe(false);
  });

  it('puts the messages a previous page left unsent back as Not sent rows, threads included', () => {
    const reply = text('reply in the thread', {
      'm.relates_to': { rel_type: 'm.thread', event_id: '$root', is_falling_back: true },
    });
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify([
        { roomId, txnId: 'txn-old-1', content: text('left behind'), ts: 500 },
        { roomId, txnId: 'txn-old-2', content: reply, ts: 600 },
        { roomId: '!unknown:example.org', txnId: 'txn-elsewhere', content: text('x'), ts: 700 },
      ])
    );
    const { mx, room, stop } = setup();
    expect(room.getEventForTxnId('txn-old-1')).toBeUndefined();

    mx.emit(ClientEvent.Sync, SyncState.Prepared, null);

    const restored = room.getEventForTxnId('txn-old-1');
    expect(restored?.status).toBe(EventStatus.NOT_SENT);
    expect(restored?.getContent()).toEqual(text('left behind'));
    expect(restored?.getId()).toBe(`~${roomId}:txn-old-1`);
    const restoredReply = room.getEventForTxnId('txn-old-2');
    expect(restoredReply?.status).toBe(EventStatus.NOT_SENT);
    expect(restoredReply?.threadRootId).toBe('$root');
    // A room this start does not know keeps its message for a later start.
    expect(
      stored()
        .map((message) => message.txnId)
        .sort()
    ).toEqual(['txn-elsewhere', 'txn-old-1', 'txn-old-2']);

    // The restore runs once per start.
    mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Prepared);
    const copies = room
      .getLiveTimeline()
      .getEvents()
      .filter((event) => event.getId() === `~${roomId}:txn-old-1`);
    expect(copies).toHaveLength(1);
    stop();
  });

  it('drops a message whose send reached the server before the page went away', async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify([{ roomId, txnId: 'txn-arrived', content: text('arrived'), ts: 500 }])
    );
    const { mx, room, stop } = setup();
    await room.addLiveEvents(
      [
        new MatrixEvent({
          type: 'm.room.message',
          content: text('arrived'),
          event_id: '$arrived',
          sender: userId,
          room_id: roomId,
          origin_server_ts: 500,
          unsigned: { transaction_id: 'txn-arrived' },
        }),
      ],
      { addToState: false }
    );

    mx.emit(ClientEvent.Sync, SyncState.Prepared, null);

    expect(room.getEventForTxnId('txn-arrived')).toBeUndefined();
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    stop();
  });

  it('forgets an account’s unsent messages on sign-out', () => {
    localStorage.setItem(STORAGE_KEY, '[]');
    localStorage.setItem('unsentMessages:@bob:example.org', '[]');
    clearUnsentMessages(userId);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem('unsentMessages:@bob:example.org')).toBe('[]');
  });
});
