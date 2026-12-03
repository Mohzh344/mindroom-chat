import { EventStatus, MatrixClient, MatrixEvent, PendingEventOrdering, Room } from 'matrix-js-sdk';
import { FeatureSupport, Thread, ThreadEvent } from 'matrix-js-sdk/lib/models/thread';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const USER_ID = '@zella:example.org';
const ROOM_ID = '!kite-lab:example.org';
const ROOT_ID = '$kite-plan';
const SYNC_OPTIONS = { addToState: false, fromCache: false };

class ThreadEnabledClient extends MatrixClient {
  constructor() {
    super({ baseUrl: 'https://example.org', userId: USER_ID });
    this.clientOpts = { threadSupport: true };
  }
}

const previousSupport = Thread.hasServerSideSupport;
beforeEach(() => {
  Thread.hasServerSideSupport = FeatureSupport.Stable;
});
afterEach(() => {
  Thread.hasServerSideSupport = previousSupport;
});

const makeRoom = () =>
  new Room(ROOM_ID, new ThreadEnabledClient(), USER_ID, {
    timelineSupport: true,
    pendingEventOrdering: PendingEventOrdering.Detached,
  });

const message = (id: string, body: string, rootId?: string) =>
  new MatrixEvent({
    event_id: id,
    room_id: ROOM_ID,
    sender: USER_ID,
    type: 'm.room.message',
    origin_server_ts: Date.now(),
    content: {
      msgtype: 'm.text',
      body,
      ...(rootId && { 'm.relates_to': { rel_type: 'm.thread', event_id: rootId } }),
    },
  });

const addRoot = async (room: Room) => {
  const root = message(ROOT_ID, 'A kite for the moon fair');
  await room.addLiveEvents([root], SYNC_OPTIONS);
  return root;
};

const pendingMessage = (room: Room, txnId: string, body: string, rootId?: string) => {
  const local = message(`~${txnId}`, body, rootId);
  local.setStatus(EventStatus.SENDING);
  local.setTxnId(txnId);
  room.addPendingEvent(local, txnId);
  return local;
};

const echo = (local: MatrixEvent, id: string) =>
  new MatrixEvent({
    ...structuredClone(local.event),
    event_id: id,
    unsigned: { transaction_id: local.getTxnId() },
  });

it('creates the thread and announces a first reply when its local echo is confirmed', async () => {
  const room = makeRoom();
  const root = await addRoot(room);
  const onNew = vi.fn();
  const onReply = vi.fn();
  room.on(ThreadEvent.New, onNew);
  room.on(ThreadEvent.NewReply, (thread, event) => onReply(thread, event));
  const local = pendingMessage(room, 'ribbon', 'I picked a silver ribbon', ROOT_ID);
  room.updatePendingEvent(local, EventStatus.SENT, '$ribbon');
  expect(room.getThread(ROOT_ID)).toBeNull();

  await room.addLiveEvents([echo(local, '$ribbon')], SYNC_OPTIONS);

  const thread = room.getThread(ROOT_ID);
  expect(thread).toBeInstanceOf(Thread);
  expect(root.getThread()).toBe(thread);
  expect(thread?.length).toBe(1);
  expect(thread?.findEventById('$ribbon')).toBe(local);
  expect(thread?.events).toContain(local);
  expect(thread?.hasCurrentUserParticipated).toBe(true);
  expect(local.status).toBeNull();
  expect(room.getPendingEvents()).toEqual([]);
  expect(room.getLiveTimeline().getEvents()).toEqual([root]);
  expect(onNew).toHaveBeenCalledExactlyOnceWith(thread, false);
  await vi.waitFor(() => expect(onReply).toHaveBeenCalledWith(thread, local));
});

it('routes an encrypted first reply by its wire relation and preserves the local plaintext', async () => {
  const room = makeRoom();
  const root = await addRoot(room);
  const body = 'The tail is made of cloud paper';
  const local = pendingMessage(room, 'tail', body, ROOT_ID);
  local.makeEncrypted(
    'm.room.encrypted',
    {
      algorithm: 'm.megolm.v1.aes-sha2',
      ciphertext: 'invented-ciphertext',
      'm.relates_to': local.getRelation(),
    },
    'invented-sender-key',
    'invented-signing-key'
  );
  const remote = echo(local, '$tail');
  expect(remote.getContent()).not.toHaveProperty('body');

  await room.addLiveEvents([remote], SYNC_OPTIONS);

  const thread = room.getThread(ROOT_ID);
  expect(thread?.rootEvent).toBe(root);
  expect(thread?.findEventById('$tail')).toBe(local);
  expect(local.getWireType()).toBe('m.room.encrypted');
  expect(local.getType()).toBe('m.room.message');
  expect(local.getContent()).toMatchObject({ body });
});

it('finds a newly confirmed root when both remote echoes arrive in one batch', async () => {
  const room = makeRoom();
  const root = pendingMessage(room, 'kite-plan', 'A kite for the moon fair');
  room.updatePendingEvent(root, EventStatus.SENT, ROOT_ID);
  const reply = pendingMessage(room, 'frame', 'The balsa frame is ready', ROOT_ID);

  await room.addLiveEvents([echo(root, ROOT_ID), echo(reply, '$frame')], SYNC_OPTIONS);

  const thread = room.getThread(ROOT_ID);
  expect(thread?.rootEvent).toBe(root);
  expect(thread?.length).toBe(1);
  expect(thread?.findEventById('$frame')).toBe(reply);
  expect(room.getLiveTimeline().getEvents()).toEqual([root]);
});

it('keeps an echoed root with a bundled thread summary in both timelines', async () => {
  const room = makeRoom();
  const root = pendingMessage(room, 'kite-plan', 'A kite for the moon fair');
  const remote = echo(root, ROOT_ID);
  remote.setUnsigned({
    ...remote.getUnsigned(),
    'm.relations': {
      'm.thread': {
        count: 1,
        current_user_participated: true,
        latest_event: message('$tail', 'The tail is ready', ROOT_ID).event,
      },
    },
  });

  await room.addLiveEvents([remote], SYNC_OPTIONS);

  const thread = room.getThread(ROOT_ID);
  expect(thread?.rootEvent).toBe(root);
  expect(thread?.events).toContain(root);
  expect(thread?.length).toBe(1);
  expect(room.getLiveTimeline().getEvents()).toEqual([root]);
});

it('adds a second confirmed reply to the existing thread without announcing a new thread', async () => {
  const room = makeRoom();
  await addRoot(room);
  const first = message('$spool', 'I brought the spool', ROOT_ID);
  await room.addLiveEvents([first], SYNC_OPTIONS);
  const thread = room.getThread(ROOT_ID);
  expect(thread?.length).toBe(1);
  const onNew = vi.fn();
  room.on(ThreadEvent.New, onNew);
  const second = pendingMessage(room, 'string', 'We have enough string', ROOT_ID);
  room.updatePendingEvent(second, EventStatus.SENT, '$string');

  await room.addLiveEvents([echo(second, '$string')], SYNC_OPTIONS);

  expect(room.getThread(ROOT_ID)).toBe(thread);
  expect(thread?.length).toBe(2);
  expect(thread?.findEventById('$string')).toBe(second);
  expect(onNew).not.toHaveBeenCalled();
});

it('does not create a thread for a normal room message remote echo', async () => {
  const room = makeRoom();
  const local = pendingMessage(room, 'doors', 'The fair opens at dusk');

  await room.addLiveEvents([echo(local, '$doors')], SYNC_OPTIONS);

  expect(room.getThreads()).toEqual([]);
  expect(room.getLiveTimeline().getEvents()).toEqual([local]);
});
