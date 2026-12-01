import { EventEmitter } from 'events';
import {
  ClientEvent,
  createClient as createMatrixClient,
  MatrixEvent,
  MatrixEventEvent,
  Room,
  type MatrixClient,
} from 'matrix-js-sdk';
import { DecryptionError } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { DecryptionFailureCode } from 'matrix-js-sdk/lib/crypto-api';
import { SyncAccumulator } from 'matrix-js-sdk/lib/sync-accumulator';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getFinishingEdit, keepSyncedEdits } from '../../matrix/client/syncedEdits';
import { STREAM_STATUS_TS_KEY } from '../../matrix/protocol/editMetadata';
import { getEditedEvent } from '../../matrix/room';
import { bindLiveReplyFrames } from './bindLiveReplyFrames';
import { LiveReplyStore } from './liveReplyStore';

const ROOM = '!room:example';
const AGENT = '@mindroom_agent:example';
const VIEWER = '@alice:example';
const SID = '1761858000123-0a1b2c3d';

const snapshotFrame = {
  v: 1,
  reply: '$reply',
  sid: SID,
  seq: 0,
  snapshot: { md: 'Hello', reasoning: '', tools: [], status: 'streaming', activity: '' },
};
const deltaFrame = {
  v: 1,
  reply: '$reply',
  sid: SID,
  seq: 1,
  delta: { md: { at: 5, del: 0, ins: '!', len: 6 } },
};
const megolm = (id: string) => ({ algorithm: 'm.megolm.v1.aes-sha2', ciphertext: id });

type Decryption = { type: string; content: unknown } | 'fail';

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const createClient = ({ encrypted }: { encrypted: boolean }) => {
  const emitter = new EventEmitter();
  const decryptions = new Map<string, Promise<Decryption>>();
  const decrypted: MatrixEvent[] = [];
  // Real MatrixEvent decryption state, with a crypto backend that answers per ciphertext.
  const backend = {
    decryptEvent: async (event: MatrixEvent) => {
      const result = await decryptions.get(event.getWireContent().ciphertext as string);
      if (!result || result === 'fail') {
        throw new DecryptionError(DecryptionFailureCode.MEGOLM_UNKNOWN_INBOUND_SESSION_ID, 'no');
      }
      return { clearEvent: { ...result, room_id: ROOM } };
    },
  };
  const loaded = new Map<string, MatrixEvent>();
  const mx = Object.assign(emitter, {
    getUserId: () => VIEWER,
    getRoom: vi.fn((roomId: string) =>
      roomId === ROOM
        ? {
            hasEncryptionStateEvent: () => encrypted,
            redactedBundledEdits: new Set<string>(),
            findEventById: (id: string) => loaded.get(id),
          }
        : null
    ),
    decryptEventIfNeeded: vi.fn(async (event: MatrixEvent) => {
      decrypted.push(event);
      await event.attemptDecryption(backend as never);
    }),
  }) as unknown as MatrixClient;
  const store = new LiveReplyStore();
  const ingest = vi.spyOn(store, 'ingest');
  const stopEdits = keepSyncedEdits(mx);
  const stopFrames = bindLiveReplyFrames(mx, store);
  const unbind = () => {
    stopFrames();
    stopEdits();
  };
  const receive = (content: unknown, { sender = AGENT, ts = 1234, roomId = ROOM } = {}) => {
    mx.emit(
      ClientEvent.Event,
      new MatrixEvent({
        type: 'io.mindroom.live',
        content: content as Record<string, unknown>,
        sender,
        room_id: roomId,
        origin_server_ts: ts,
      })
    );
  };
  return { mx, store, loaded, ingest, unbind, receive, decryptions, decrypted };
};

// Lets the frame queue run its promise turns.
const settle = async () => {
  for (let turn = 0; turn < 20; turn += 1) {
    // eslint-disable-next-line no-await-in-loop -- each turn lets one queued step run.
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }
};

describe('bindLiveReplyFrames', () => {
  const unbinds: (() => void)[] = [];

  afterEach(() => {
    unbinds.splice(0).forEach((unbind) => unbind());
  });

  const bind = (options: { encrypted: boolean }) => {
    const client = createClient(options);
    unbinds.push(client.unbind);
    return client;
  };

  it('stores plaintext frames of an unencrypted room under the sync room and sender', async () => {
    const { store, receive } = bind({ encrypted: false });

    receive(snapshotFrame);
    receive(deltaFrame);
    receive({ v: 1, reply: '$broken' });
    await settle();

    expect(store.get(ROOM, '$reply')).toMatchObject({ sender: AGENT, seq: 1 });
    expect(store.get(ROOM, '$reply')?.docs.md).toBe('Hello!');
  });

  it('ignores frames of other event types and of rooms the client does not know', async () => {
    const { mx, ingest, receive } = bind({ encrypted: false });

    mx.emit(
      ClientEvent.Event,
      new MatrixEvent({ type: 'm.typing', content: snapshotFrame, sender: AGENT, room_id: ROOM })
    );
    receive(snapshotFrame, { roomId: '!unknown:example' });
    await settle();

    expect(ingest).not.toHaveBeenCalled();
  });

  it('ignores frames from senders that are not MindRoom agents of the viewer', async () => {
    const { ingest, receive } = bind({ encrypted: false });

    receive(snapshotFrame, { sender: '@mallory:example' });
    receive(snapshotFrame, { sender: '@mindroom_agent:elsewhere.example' });
    await settle();

    expect(ingest).not.toHaveBeenCalled();
  });

  it('ignores plaintext frames in an encrypted room', async () => {
    const { ingest, receive, decrypted } = bind({ encrypted: true });

    receive(snapshotFrame);
    await settle();

    expect(decrypted).toEqual([]);
    expect(ingest).not.toHaveBeenCalled();
  });

  it('decrypts a frame as a synthetic room event with the sync room and sender', async () => {
    const { store, receive, decryptions, decrypted } = bind({ encrypted: true });
    decryptions.set('a', Promise.resolve({ type: 'io.mindroom.live', content: snapshotFrame }));

    receive({ v: 1, encrypted: megolm('a') }, { ts: 4321 });
    await settle();

    expect(decrypted).toHaveLength(1);
    const event = decrypted[0]!;
    expect(event.getWireType()).toBe('m.room.encrypted');
    expect(event.getWireContent()).toEqual(megolm('a'));
    expect(event.getRoomId()).toBe(ROOM);
    expect(event.getSender()).toBe(AGENT);
    expect(event.getTs()).toBe(4321);
    expect(event.getId()).toMatch(/^\$io\.mindroom\.live\.\d+$/);
    expect(store.get(ROOM, '$reply')).toMatchObject({ sender: AGENT, seq: 0 });
  });

  it('gives every synthetic event its own id', async () => {
    const { receive, decryptions, decrypted } = bind({ encrypted: true });
    decryptions.set('a', Promise.resolve({ type: 'io.mindroom.live', content: snapshotFrame }));

    receive({ v: 1, encrypted: megolm('a') });
    receive({ v: 1, encrypted: megolm('a') });
    await settle();

    expect(new Set(decrypted.map((event) => event.getId())).size).toBe(2);
  });

  it('drops frames that fail to decrypt or decrypt to another type', async () => {
    const { ingest, receive, decryptions } = bind({ encrypted: true });
    decryptions.set('fails', Promise.resolve('fail'));
    decryptions.set('other', Promise.resolve({ type: 'm.room.message', content: snapshotFrame }));

    receive({ v: 1, encrypted: megolm('fails') });
    receive({ v: 1, encrypted: megolm('other') });
    receive({ v: 1, encrypted: 'not an object' });
    await settle();

    expect(ingest).not.toHaveBeenCalled();
  });

  it('applies frames in arrival order when their decryptions finish out of order', async () => {
    const { store, receive, decryptions } = bind({ encrypted: true });
    const first = deferred<Decryption>();
    decryptions.set('first', first.promise);
    decryptions.set('second', Promise.resolve({ type: 'io.mindroom.live', content: deltaFrame }));

    receive({ v: 1, encrypted: megolm('first') });
    receive({ v: 1, encrypted: megolm('second') });
    await settle();
    first.resolve({ type: 'io.mindroom.live', content: snapshotFrame });
    await settle();

    expect(store.get(ROOM, '$reply')).toMatchObject({ seq: 1, stale: false });
    expect(store.get(ROOM, '$reply')?.docs.md).toBe('Hello!');
  });

  it('stops listening and clears its store when unbound', async () => {
    const { store, receive, unbind, decryptions } = bind({ encrypted: true });
    const pending = deferred<Decryption>();
    decryptions.set('a', Promise.resolve({ type: 'io.mindroom.live', content: snapshotFrame }));
    decryptions.set('late', pending.promise);
    receive({ v: 1, encrypted: megolm('a') });
    await settle();
    receive({ v: 1, encrypted: megolm('late') });

    unbind();
    pending.resolve({ type: 'io.mindroom.live', content: { ...snapshotFrame, seq: 5 } });
    receive({ v: 1, encrypted: megolm('a') });
    await settle();

    expect(store.get(ROOM, '$reply')).toBeUndefined();
  });

  it('drops the synced redaction target in its own room', async () => {
    const { mx, store, receive } = bind({ encrypted: false });
    receive(snapshotFrame);
    await settle();
    expect(store.get(ROOM, '$reply')).toBeDefined();
    const redact = (room_id: string) =>
      mx.emit(
        ClientEvent.Event,
        new MatrixEvent({
          type: 'm.room.redaction',
          room_id,
          sender: VIEWER,
          content: { redacts: '$reply' },
        })
      );
    redact('!other:example');
    expect(store.get(ROOM, '$reply')).toBeDefined();
    redact(ROOM);
    expect(store.get(ROOM, '$reply')).toBeUndefined();
  });

  it('rechecks terminal status when a durable edit decrypts during a pending frame', async () => {
    const { mx, store, receive, decryptions } = bind({ encrypted: true });
    const lateFrame = deferred<Decryption>();
    decryptions.set('start', Promise.resolve({ type: 'io.mindroom.live', content: snapshotFrame }));
    decryptions.set('late', lateFrame.promise);
    receive({ encrypted: megolm('start') });
    await settle();
    receive({ encrypted: megolm('late') });
    const edit = new MatrixEvent({
      type: 'm.room.encrypted',
      sender: AGENT,
      room_id: ROOM,
      content: { ...megolm('edit'), 'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' } },
    });
    mx.emit(ClientEvent.Event, edit);
    expect(store.get(ROOM, '$reply')).toBeDefined();
    decryptions.set(
      'edit',
      Promise.resolve({
        type: 'm.room.message',
        content: {
          'm.new_content': { 'io.mindroom.stream_status': 'completed' },
        },
      })
    );
    await mx.decryptEventIfNeeded(edit);
    mx.emit(MatrixEventEvent.Decrypted, edit);
    expect(store.get(ROOM, '$reply')).toBeUndefined();
    lateFrame.resolve({ type: 'io.mindroom.live', content: { ...snapshotFrame, seq: 1 } });
    await settle();
    expect(store.get(ROOM, '$reply')).toBeUndefined();
  });

  it('does not ingest a frame over a loaded reply that already ended', async () => {
    const { loaded, receive, ingest, store } = bind({ encrypted: false });
    receive(snapshotFrame);
    await settle();
    expect(store.get(ROOM, '$reply')).toBeDefined();
    ingest.mockClear();
    loaded.set(
      '$reply',
      new MatrixEvent({
        event_id: '$reply',
        type: 'm.room.message',
        sender: AGENT,
        room_id: ROOM,
        content: { 'io.mindroom.stream_status': 'completed' },
      })
    );
    receive(snapshotFrame);
    await settle();
    expect(ingest).not.toHaveBeenCalled();
    expect(store.get(ROOM, '$reply')).toBeUndefined();
  });

  it.each(['streaming', 'pending'])(
    'accepts snapshots and deltas when a retry sets only ai_run.status=%s',
    async (retryStatus) => {
      const { mx, receive, store } = bind({ encrypted: false });
      const statusEdit = (newContent: Record<string, unknown>, ts: number) =>
        new MatrixEvent({
          event_id: `$edit${ts}`,
          type: 'm.room.message',
          sender: AGENT,
          room_id: ROOM,
          origin_server_ts: ts,
          content: {
            'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
            'm.new_content': newContent,
          },
        });
      const done = statusEdit({ 'io.mindroom.stream_status': 'completed' }, 1);
      mx.emit(ClientEvent.Event, done);
      receive(snapshotFrame);
      await settle();
      expect(store.get(ROOM, '$reply')).toBeUndefined();
      const retry = statusEdit({ 'io.mindroom.ai_run': { version: 1, status: retryStatus } }, 2);
      mx.emit(ClientEvent.Event, retry);
      receive(snapshotFrame);
      await settle();
      expect(store.get(ROOM, '$reply')).toBeDefined();
      mx.emit(MatrixEventEvent.Decrypted, retry);
      mx.emit(MatrixEventEvent.Decrypted, done);
      receive(deltaFrame);
      await settle();
      expect(store.get(ROOM, '$reply')?.docs.md).toBe('Hello!');
    }
  );

  it('restores a queued status after replaying a retry that borrows an older finish', async () => {
    const message = (
      event_id: string,
      origin_server_ts: number,
      content: Record<string, unknown>
    ) => ({
      event_id,
      origin_server_ts,
      type: 'm.room.message',
      sender: AGENT,
      content,
    });
    const edit = (id: string, ts: number, metadata: Record<string, unknown>) =>
      message(id, ts, {
        'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
        'm.new_content': { msgtype: 'm.text', body: id, ...metadata },
      });
    const timeline = [
      message('$reply', 1, { msgtype: 'm.text', body: 'Thinking…' }),
      edit('$done', 2, { 'io.mindroom.stream_status': 'completed' }),
      edit('$retry', 3, { 'io.mindroom.ai_run': { version: 1, status: 'streaming' } }),
    ];
    const accumulator = new SyncAccumulator();
    accumulator.accumulate({
      next_batch: 'saved',
      account_data: { events: [] },
      rooms: {
        join: {
          [ROOM]: {
            state: { events: [] },
            summary: { 'm.heroes': [] },
            account_data: { events: [] },
            ephemeral: { events: [] },
            unread_notifications: {},
            timeline: { prev_batch: 'before', events: timeline },
          },
        },
        leave: {},
        invite: {},
        knock: {},
      },
    });

    const mx = createMatrixClient({ baseUrl: 'https://matrix.example', userId: VIEWER });
    const room = new Room(ROOM, mx, VIEWER);
    mx.store.storeRoom(room);
    const store = new LiveReplyStore();
    unbinds.push(keepSyncedEdits(mx), bindLiveReplyFrames(mx, store));
    const saved = structuredClone(accumulator.getJSON(true).roomsData.join[ROOM]!.timeline.events);
    const map = mx.getEventMapper();
    const events = saved.map((raw) => map({ ...raw, room_id: ROOM }));
    await room.addLiveEvents(events, { fromCache: true, addToState: false });

    // The reply can render from the room's relations before sync emits the saved events.
    const reply = room.findEventById('$reply')!;
    const shown = getEditedEvent('$reply', reply, room.getUnfilteredTimelineSet());
    expect(shown?.getWireContent()['m.new_content']).toMatchObject({
      'io.mindroom.stream_status': 'completed',
      [STREAM_STATUS_TS_KEY]: 2,
    });
    events.forEach((event) => mx.emit(ClientEvent.Event, event));
    mx.emit(
      ClientEvent.Event,
      new MatrixEvent({
        type: 'io.mindroom.live',
        room_id: ROOM,
        sender: AGENT,
        content: {
          ...snapshotFrame,
          snapshot: {
            ...snapshotFrame.snapshot,
            pending_mid_turn: [{ event_id: '$waiting', state: 'queued' }],
          },
        },
      })
    );
    await settle();

    expect(store.getPendingMidTurn(ROOM, '$waiting')).toBe('queued');
    expect(getFinishingEdit(reply)?.getId()).toBe('$done');
  });
});
