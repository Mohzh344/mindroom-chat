// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { createStore } from 'jotai';
import {
  ClientEvent,
  EventStatus,
  MatrixError,
  MatrixEvent,
  MatrixEventEvent,
  Room,
  RoomEvent,
  SyncState,
  type IEvent,
  type MatrixClient,
} from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ignoredThreadsPendingStorageKey } from '../../preferences/accountStorageKeys';
import {
  IGNORED_THREADS_EVENT_TYPE as EVENT,
  effectiveIgnoredThreadsAtom,
  ignoreThread,
  loadPendingIgnoredThreads,
  saveIgnoredThreadsCache,
  unignoreThread,
  type IgnoredThreadsByRoom,
} from '../../preferences/roamingIgnoredThreads';
import { bindIgnoredThreads } from './useBindIgnoredThreads';

const userId = '@gardener:example.org';
const author = '@baker:example.org';
const roomId = '!garden:example.org';
const kitchen = '!bakery:example.org';
const rootId = '$garden';
const entry = { ignored_at: 500, watermark_ts: 100 };
const ignoredGarden = { [roomId]: { [rootId]: entry } };
const content = (rooms: IgnoredThreadsByRoom) => ({ version: 1, rooms });
const debounce = (time = 200) => vi.advanceTimersByTimeAsync(time);
const stops: (() => void)[] = [];

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  stops.splice(0).forEach((stop) => stop());
  vi.useRealTimers();
  localStorage.clear();
});

const login = ({ cached = false, deviceId = 'garden', supportsThreads = false } = {}) => {
  const emitter = new EventEmitter();
  let state: SyncState = SyncState.Prepared;
  let fromCache = cached;
  let server: Record<string, unknown> | undefined;
  let held: MatrixEvent | undefined;
  const commit = (next: Record<string, unknown>) => {
    server = next;
  };
  const echo = (next: Record<string, unknown>) => {
    held = new MatrixEvent({ type: EVENT, content: next });
    emitter.emit(ClientEvent.AccountData, held);
  };
  const receive = (next: Record<string, unknown>) => {
    commit(next);
    echo(next);
  };
  const read = vi.fn(() =>
    server
      ? Promise.resolve(server)
      : Promise.reject(new MatrixError({ errcode: 'M_NOT_FOUND' }, 404))
  );
  const write = vi.fn((_type: string, next: Record<string, unknown>) => {
    receive(next);
    return Promise.resolve();
  });
  const fetchRoomEvent = vi.fn<MatrixClient['fetchRoomEvent']>();
  const mx = {
    getUserId: () => userId,
    getDeviceId: () => deviceId,
    getAccountData: () => held,
    getSyncState: () => state,
    getSyncStateData: () => ({ fromCache }),
    on: emitter.on.bind(emitter),
    removeListener: emitter.removeListener.bind(emitter),
    supportsThreads: () => supportsThreads,
    getRooms: () => [room],
    getRoom: (id: string) => (id === roomId ? room : null),
    getEventMapper: () => (raw: Partial<IEvent>) => new MatrixEvent(raw),
    http: { authedRequest: read },
    setAccountDataRaw: write,
    fetchRoomEvent,
    decryptEventIfNeeded: () => Promise.resolve(),
  } as unknown as MatrixClient;
  const room = new Room(roomId, mx, userId, { timelineSupport: true });
  return {
    room,
    commit,
    echo,
    receive,
    read,
    write,
    fetchRoomEvent,
    emit: emitter.emit.bind(emitter),
    sync(next: SyncState = SyncState.Syncing) {
      const previous = state;
      state = next;
      fromCache = false;
      emitter.emit(ClientEvent.Sync, next, previous, { fromCache });
    },
    open() {
      const store = createStore();
      const stop = bindIgnoredThreads(mx, store);
      stops.push(stop);
      return {
        stop,
        ignored: () => store.get(effectiveIgnoredThreadsAtom)[roomId]?.[rootId],
        ignore: () => ignoreThread(store, roomId, rootId, entry),
        undo: () => unignoreThread(store, roomId, rootId),
      };
    },
  };
};

it('cancels an ignore undone before debounce without writing, and delivers later edits to a second device', async () => {
  const first = login();
  const second = login({ deviceId: 'bakery' });
  const a = first.open();
  const b = second.open();
  expect(a.ignore()).toBe(true);
  expect(a.ignore()).toBe(false);
  expect(a.ignored()).toEqual(entry);
  await debounce(199);
  a.undo();
  expect(a.ignored()).toBeUndefined();
  expect(loadPendingIgnoredThreads(userId, 'garden')).toEqual({});
  await debounce();
  expect(first.write).not.toHaveBeenCalled();

  a.ignore();
  await debounce();
  expect(first.write).toHaveBeenCalledExactlyOnceWith(EVENT, content(ignoredGarden));
  second.receive(content(ignoredGarden));
  expect(b.ignored()).toEqual(entry);
  expect(second.write).not.toHaveBeenCalled();
});

it('serializes a reversal after an in-flight PUT and shields it from the first PUT’s stale echo', async () => {
  const client = login();
  const view = client.open();
  let done: () => void = () => undefined;
  client.write.mockImplementationOnce((_type, next) => {
    client.commit(next);
    return new Promise<void>((resolve) => {
      done = resolve;
    });
  });
  view.ignore();
  await debounce();
  view.undo();
  expect(loadPendingIgnoredThreads(userId, 'garden')).toEqual({ [roomId]: { [rootId]: null } });
  await debounce();
  expect(client.write).toHaveBeenCalledTimes(1);
  const extension = { seedCalendar: true };
  const bakery = { [kitchen]: { $sourdough: entry } };
  const remote = { ...content({ ...ignoredGarden, ...bakery }), extension };
  client.commit(remote);
  client.write.mockImplementationOnce((_type, next) => {
    client.commit(next);
    return Promise.resolve();
  });
  done();
  await debounce(0);
  const next = { ...content(bakery), extension };
  expect(client.write).toHaveBeenNthCalledWith(2, EVENT, next);
  client.echo(remote);
  expect(view.ignored()).toBeUndefined();
  expect(loadPendingIgnoredThreads(userId, 'garden')).toEqual({ [roomId]: { [rootId]: null } });
  client.echo(next);
  expect(loadPendingIgnoredThreads(userId, 'garden')).toEqual({});
});

it('restores offline edits and retries transient failures against the homeserver on reconnect', async () => {
  saveIgnoredThreadsCache(userId, ignoredGarden);
  const old = login({ cached: true });
  const first = old.open();
  expect(first.ignored()).toEqual(entry);
  first.undo();
  first.stop();
  expect(first.ignore()).toBe(false);
  const client = login({ cached: true });
  const second = client.open();
  client.receive(content(ignoredGarden));
  expect(second.ignored()).toBeUndefined();
  await debounce();
  expect(client.read).not.toHaveBeenCalled();
  client.read.mockRejectedValueOnce(new MatrixError({ errcode: 'M_LIMIT_EXCEEDED' }, 429));
  client.sync();
  await debounce();
  expect(client.write).not.toHaveBeenCalled();
  client.sync(SyncState.Reconnecting);
  client.sync();
  await debounce();
  expect(client.write).toHaveBeenCalledExactlyOnceWith(EVENT, content({}));
});

it('adopts pending edits from another tab and does not overwrite unsupported account data', async () => {
  const client = login();
  client.receive({ ...content(ignoredGarden), version: 2 });
  const view = client.open();
  expect(view.ignored()).toBeUndefined();
  const key = ignoredThreadsPendingStorageKey(userId, 'garden');
  const newValue = JSON.stringify(ignoredGarden);
  localStorage.setItem(key, newValue);
  window.dispatchEvent(new StorageEvent('storage', { key, newValue, storageArea: localStorage }));
  expect(view.ignored()).toEqual(entry);
  await debounce();
  expect(client.read).toHaveBeenCalledTimes(1);
  expect(client.write).not.toHaveBeenCalled();
});

const reply = (
  eventId: string,
  sender = author,
  mentions: Record<string, unknown> = {}
): MatrixEvent =>
  new MatrixEvent({
    event_id: eventId,
    room_id: roomId,
    sender,
    type: 'm.room.message',
    origin_server_ts: 120,
    content: {
      msgtype: 'm.text',
      body: 'Water the seedlings',
      'm.mentions': mentions,
      'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
    },
  });

it('looks up only a missing mention edit target and wakes its ignored thread', async () => {
  const client = login();
  client.receive(content(ignoredGarden));
  const view = client.open();
  const oldReplyId = '$older-seedlings';
  client.fetchRoomEvent.mockResolvedValue({ ...reply(oldReplyId).event, origin_server_ts: 80 });
  const edit = (id: string, userIds: string[]) =>
    new MatrixEvent({
      ...reply(id).event,
      content: {
        'm.relates_to': { rel_type: 'm.replace', event_id: oldReplyId },
        'm.new_content': {
          msgtype: 'm.text',
          body: 'Water the seedlings',
          'm.mentions': { user_ids: userIds },
        },
      },
    });
  client.emit(ClientEvent.Event, edit('$no-mention', []));
  expect(client.fetchRoomEvent).not.toHaveBeenCalled();
  const mention = edit('$seedling-mention', [userId]);
  client.emit(ClientEvent.Event, mention);
  client.emit(MatrixEventEvent.Decrypted, mention);
  expect(client.fetchRoomEvent).toHaveBeenCalledExactlyOnceWith(roomId, oldReplyId);
  await debounce();
  expect(view.ignored()).toBeUndefined();
  expect(client.write).toHaveBeenCalledExactlyOnceWith(EVENT, content({}));
});

const gardenRoot = (latest: MatrixEvent) =>
  new MatrixEvent({
    event_id: rootId,
    room_id: roomId,
    sender: author,
    type: 'm.room.message',
    origin_server_ts: 50,
    content: { msgtype: 'm.text', body: 'Plan the garden beds' },
    unsigned: {
      'm.relations': {
        'm.thread': {
          count: 1,
          current_user_participated: false,
          latest_event: latest.event,
          'io.mindroom.latest_reply': latest.event,
        },
      },
    },
  });

it.each(['seed', 'account data', 'reconnect', 'timeline'] as const)(
  'persists a wake from a loaded reply at %s without clearing rooms not in the client',
  async (arrival) => {
    const client = login({ cached: arrival === 'reconnect' });
    const unseen = { [kitchen]: { $sourdough: entry } };
    const synced = content({ ...ignoredGarden, ...unseen });
    const loadReply = () => {
      const mentioned = reply('$offline-reply', author, { user_ids: [userId] });
      const root = gardenRoot(mentioned);
      client.room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false });
      return root;
    };
    if (arrival !== 'account data') client.receive(synced);
    if (arrival === 'seed') loadReply();
    const view = client.open();
    if (arrival !== 'seed') {
      const root = loadReply();
      if (arrival === 'timeline') {
        const timeline = client.room.getLiveTimeline();
        client.emit(RoomEvent.Timeline, root, client.room, false, false, {
          timeline,
          liveEvent: false,
        });
        expect(view.ignored()).toEqual(entry);
        client.emit(RoomEvent.Timeline, root, client.room, false, false, {
          timeline,
          liveEvent: true,
        });
      }
    }
    if (arrival === 'account data') client.receive(synced);
    if (arrival === 'reconnect') {
      expect(view.ignored()).toEqual(entry);
      client.sync();
    }
    expect(view.ignored()).toBeUndefined();
    expect(loadPendingIgnoredThreads(userId, 'garden')).toEqual({ [roomId]: { [rootId]: null } });
    await debounce();
    expect(client.write).toHaveBeenCalledExactlyOnceWith(EVENT, content(unseen));
  }
);

it('persists a wake when the thread list refreshes an unopened root with a bundled mention', async () => {
  const support = Thread.hasServerSideSupport;
  Thread.hasServerSideSupport = FeatureSupport.Stable;
  try {
    const client = login({ supportsThreads: true });
    const earlier = new MatrixEvent({ ...reply('$planting').event, origin_server_ts: 80 });
    client.room.processListedThreadRoots([gardenRoot(earlier)], true);
    await debounce(0);
    client.receive(content(ignoredGarden));
    const view = client.open();
    expect(view.ignored()).toEqual(entry);

    const mentioned = reply('$offline-reply', author, { user_ids: [userId] });
    client.room.processListedThreadRoots([gardenRoot(mentioned)], true);
    await debounce(0);
    expect(view.ignored()).toBeUndefined();
    expect(loadPendingIgnoredThreads(userId, 'garden')).toEqual({ [roomId]: { [rootId]: null } });
    await debounce();
    expect(client.write).toHaveBeenCalledExactlyOnceWith(EVENT, content({}));
  } finally {
    Thread.hasServerSideSupport = support;
  }
});

it('discards backfilled events but immediately stores a live wake tombstone and syncs it', async () => {
  const client = login();
  client.receive(content(ignoredGarden));
  const view = client.open();
  const historical = reply('$history', author, { user_ids: [userId] });
  client.emit(RoomEvent.Timeline, historical, client.room, true, false);
  client.emit(MatrixEventEvent.Decrypted, historical);
  client.emit(RoomEvent.Timeline, reply('$all', author, { room: true }), client.room, false, false);
  expect(view.ignored()).toEqual(entry);
  const mine = reply('~garden:water', userId);
  mine.status = EventStatus.SENDING;
  client.emit(RoomEvent.LocalEchoUpdated, mine, client.room);
  expect(view.ignored()).toBeUndefined();
  expect(loadPendingIgnoredThreads(userId, 'garden')).toEqual({ [roomId]: { [rootId]: null } });
  await debounce();
  expect(client.write).toHaveBeenCalledExactlyOnceWith(EVENT, content({}));
});
