// @vitest-environment jsdom
import { EventEmitter } from 'events';
import { act, renderHook, waitFor } from '@testing-library/react';
import {
  createClient,
  Direction,
  EventStatus,
  MatrixEvent,
  MatrixEventEvent,
  PendingEventOrdering,
  Room,
  RoomEvent,
  ThreadEvent,
} from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import { loadRoomStandaloneRoots } from '../../event-store/threads/roomStandaloneRoots';
import { useThreadTitle } from './ThreadForkDivider';
import { adoptCachedThreadRoot } from '../../event-store/sdk/cachedThreadRoots';
import { groupThreadForks, useThreadForks, useWarmThreadForkIndex } from './useThreadForks';

const client = vi.hoisted(() => ({ emitter: undefined as unknown as EventEmitter }));
vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => client.emitter }));

const ROOM = '!room:example.org';

const rawRoot = (
  eventId: string,
  ts: number,
  fork?: { room_id?: unknown; thread_id: unknown; event_id: unknown },
  extra: Record<string, unknown> = {}
) => ({
  event_id: eventId,
  room_id: ROOM,
  sender: '@maya:example.org',
  type: 'm.room.message',
  origin_server_ts: ts,
  content: {
    msgtype: 'm.text',
    body: eventId,
    ...(fork ? { 'io.mindroom.fork': fork } : {}),
    ...extra,
  },
});

const root = (...args: Parameters<typeof rawRoot>) => new MatrixEvent(rawRoot(...args));

describe('groupThreadForks', () => {
  it('groups the roots that fork this thread by fork point, oldest first', () => {
    const forks = groupThreadForks(
      [
        root('$f2', 30, { thread_id: '$p', event_id: '$a' }),
        root('$f1', 20, { thread_id: '$p', event_id: '$a' }),
        root('$f3', 40, { thread_id: '$p', event_id: '$b' }),
      ],
      '$p'
    );
    expect([...forks.keys()]).toEqual(['$a', '$b']);
    expect(forks.get('$a')).toEqual([
      { threadId: '$f1', ts: 20 },
      { threadId: '$f2', ts: 30 },
    ]);
    expect(forks.get('$b')).toEqual([{ threadId: '$f3', ts: 40 }]);
  });

  it('ignores the forks of other threads, plain roots, malformed references and replies', () => {
    const reply = root(
      '$r',
      5,
      { thread_id: '$p', event_id: '$a' },
      {
        'm.relates_to': { rel_type: 'm.thread', event_id: '$other' },
      }
    );
    const forks = groupThreadForks(
      [
        root('$other-fork', 1, { thread_id: '$q', event_id: '$a' }),
        root('$plain', 2),
        root('$bad', 3, { thread_id: '$p', event_id: 'a' }),
        root('$bad2', 4, { thread_id: 7, event_id: '$a' }),
        reply,
      ],
      '$p'
    );
    expect(forks.size).toBe(0);
  });

  it('counts a root once however many sources hold it, and never the thread itself', () => {
    const fork = root('$f', 9, { thread_id: '$p', event_id: '$a' });
    const self = root('$p', 1, { thread_id: '$p', event_id: '$a' });
    const forks = groupThreadForks([fork, fork, self], '$p');
    expect(forks.get('$a')).toEqual([{ threadId: '$f', ts: 9 }]);
  });

  it("reads a root's original content, not an edit's", () => {
    const edited = root('$f', 9, { thread_id: '$p', event_id: '$a' });
    edited.makeReplaced(
      new MatrixEvent({
        event_id: '$edit',
        room_id: ROOM,
        type: 'm.room.message',
        content: {
          msgtype: 'm.text',
          body: '* x',
          'm.new_content': { msgtype: 'm.text', body: 'x' },
          'm.relates_to': { rel_type: 'm.replace', event_id: '$f' },
        },
      })
    );
    expect(groupThreadForks([edited], '$p').get('$a')).toEqual([{ threadId: '$f', ts: 9 }]);
  });

  it('ignores cross-room fork roots targeting another room', () => {
    const crossRoom = root('$cross', 10, {
      room_id: '!other:example.org',
      thread_id: '$p',
      event_id: '$a',
    });
    const sameExplicit = root('$same', 11, {
      room_id: ROOM,
      thread_id: '$p',
      event_id: '$a',
    });
    const sameOmitted = root('$local', 12, { thread_id: '$p', event_id: '$a' });
    expect(groupThreadForks([crossRoom, sameExplicit, sameOmitted], '$p', ROOM).get('$a')).toEqual([
      { threadId: '$same', ts: 11 },
      { threadId: '$local', ts: 12 },
    ]);
    expect(groupThreadForks([crossRoom], '$p').size).toBe(0);
  });
});

const makeRoom = (threadRoots: MatrixEvent[], timelineEvents: MatrixEvent[]) => {
  // The client re-emits timeline events of its rooms; the room emits a new thread itself.
  const roomEmitter = new EventEmitter();
  client.emitter = new EventEmitter();
  const state = { threadRoots, timelineEvents };
  const timeline = {
    getEvents: () => state.timelineEvents,
    getNeighbouringTimeline: () => null,
  };
  const room = Object.assign(roomEmitter, {
    roomId: ROOM,
    getThreads: () => state.threadRoots.map((rootEvent) => ({ rootEvent })),
    getUnfilteredTimelineSet: () => ({ getLiveTimeline: () => timeline }),
  }) as unknown as Room;
  return { room, state, emitter: roomEmitter, clientEmitter: client.emitter };
};

describe('useThreadForks', () => {
  it('keeps one warm index across thread opens and removes listeners with its last subscriber', async () => {
    const first = root('$one', 10, { thread_id: '$parent-one', event_id: '$a' });
    const second = root('$two', 20, { thread_id: '$parent-two', event_id: '$b' });
    const { room, emitter, clientEmitter } = makeRoom([first], []);
    const readRoots = vi.spyOn(room, 'getThreads');
    const overview = renderHook(() => useWarmThreadForkIndex(room));
    await vi.waitFor(() => expect(readRoots).toHaveBeenCalledTimes(1));
    const firstThread = renderHook(() => useThreadForks(room, '$parent-one'));
    expect(firstThread.result.current.get('$a')).toEqual([{ threadId: '$one', ts: 10 }]);
    firstThread.unmount();
    act(() => {
      emitter.emit(ThreadEvent.New, { rootEvent: second });
    });
    const nextThread = renderHook(() => useThreadForks(room, '$parent-two'));
    expect(nextThread.result.current.get('$b')).toEqual([{ threadId: '$two', ts: 20 }]);
    expect(readRoots).toHaveBeenCalledTimes(1);
    expect(emitter.listenerCount(ThreadEvent.New)).toBe(1);
    expect(clientEmitter.listenerCount(MatrixEventEvent.Decrypted)).toBe(1);
    overview.unmount();
    expect(emitter.listenerCount(ThreadEvent.New)).toBe(1);
    nextThread.unmount();
    expect(emitter.listenerCount(ThreadEvent.New)).toBe(0);
    expect(clientEmitter.listenerCount(MatrixEventEvent.Decrypted)).toBe(0);
  });

  it('rekeys a warm fork when the SDK confirms its local echo without inserting a new event', () => {
    const fork = root('~local', 10, { thread_id: '$parent', event_id: '$point' });
    const userId = fork.getSender()!;
    const mx = createClient({ baseUrl: 'https://example.org', userId });
    client.emitter = new EventEmitter();
    const room = new Room(ROOM, mx, userId);
    fork.setStatus(EventStatus.SENDING);
    room.addPendingEvent(fork, 'fork-transaction');
    const getThreads = vi.spyOn(room, 'getThreads');
    const { result, unmount } = renderHook(() => useThreadForks(room, '$parent'));
    expect(result.current.get('$point')).toEqual([{ threadId: '~local', ts: 10 }]);

    act(() => room.updatePendingEvent(fork, EventStatus.SENT, '$confirmed'));
    expect(fork.getId()).toBe('$confirmed');
    expect(result.current.get('$point')).toEqual([{ threadId: '$confirmed', ts: 10 }]);
    expect(getThreads).toHaveBeenCalledTimes(1);
    unmount();
    expect(room.listenerCount(RoomEvent.LocalEchoUpdated)).toBe(0);
  });

  it('indexes a cached fork root adopted by a thread already known from its replies', async () => {
    const fork = root('$fork', 10, { thread_id: '$parent', event_id: '$point' });
    const reply = root('$reply', 11, undefined, {
      'm.relates_to': { rel_type: 'm.thread', event_id: '$fork' },
    });
    const userId = fork.getSender()!;
    const mx = createClient({ baseUrl: 'https://example.org', userId });
    client.emitter = new EventEmitter();
    const room = new Room(ROOM, mx, userId);
    const thread = room.createThread('$fork', undefined, [reply], false);
    const listenersBefore = room.listenerCount(ThreadEvent.Update);
    const readRoots = vi.spyOn(room, 'getThreads');

    const overview = renderHook(() => useWarmThreadForkIndex(room));
    await vi.waitFor(() => expect(readRoots).toHaveBeenCalledOnce());
    const { result, unmount } = renderHook(() => useThreadForks(room, '$parent'));
    expect(thread.rootEvent).toBeUndefined();
    expect(result.current.size).toBe(0);

    act(() => adoptCachedThreadRoot(room, fork));
    expect(thread.rootEvent).toBe(fork);
    expect(result.current.get('$point')).toEqual([{ threadId: '$fork', ts: 10 }]);
    expect(readRoots).toHaveBeenCalledOnce();

    unmount();
    expect(room.listenerCount(ThreadEvent.Update)).toBe(listenersBefore + 1);
    overview.unmount();
    expect(room.listenerCount(ThreadEvent.Update)).toBe(listenersBefore);
  });

  it('reads the roots of the room: its threads and its loaded timeline', () => {
    const { room } = makeRoom(
      [root('$f1', 20, { thread_id: '$p', event_id: '$a' })],
      [root('$f2', 30, { thread_id: '$p', event_id: '$b' }), root('$x', 1)]
    );
    const { result } = renderHook(() => useThreadForks(room, '$p'));
    expect([...result.current.keys()]).toEqual(['$a', '$b']);
  });

  it('follows a fork root that arrives later, and ignores the rest', () => {
    const { room, state, emitter, clientEmitter } = makeRoom([], []);
    const { result } = renderHook(() => useThreadForks(room, '$p'));
    expect(result.current.size).toBe(0);

    const fork = root('$f', 20, { thread_id: '$p', event_id: '$a' });
    state.timelineEvents = [fork];
    act(() => {
      clientEmitter.emit(RoomEvent.Timeline, fork, room);
    });
    expect(result.current.get('$a')).toEqual([{ threadId: '$f', ts: 20 }]);

    const same = result.current;
    act(() => {
      clientEmitter.emit(RoomEvent.Timeline, root('$unrelated', 21), room);
    });
    expect(result.current).toBe(same);

    const lateThread = root('$g', 25, { thread_id: '$p', event_id: '$a' });
    state.threadRoots = [lateThread];
    act(() => {
      emitter.emit(ThreadEvent.New, { rootEvent: lateThread });
    });
    expect(result.current.get('$a')?.map((f) => f.threadId)).toEqual(['$f', '$g']);
  });

  it('follows a fork root of an encrypted room once it decrypts, and lets go on unmount', () => {
    const { room, state, clientEmitter } = makeRoom([], []);
    const { result, unmount } = renderHook(() => useThreadForks(room, '$p'));
    // It arrives unreadable: nothing in it names a fork yet.
    const sealed = root('$f', 20);
    state.timelineEvents = [sealed];
    act(() => {
      clientEmitter.emit(RoomEvent.Timeline, sealed, room);
    });
    expect(result.current.size).toBe(0);

    sealed.event.content = {
      msgtype: 'm.text',
      body: 'x',
      'io.mindroom.fork': { thread_id: '$p', event_id: '$a' },
    };
    act(() => {
      clientEmitter.emit(MatrixEventEvent.Decrypted, sealed);
    });
    expect(result.current.get('$a')).toEqual([{ threadId: '$f', ts: 20 }]);

    unmount();
    expect(clientEmitter.listenerCount(MatrixEventEvent.Decrypted)).toBe(0);
    expect(clientEmitter.listenerCount(RoomEvent.Timeline)).toBe(0);
  });

  it('ignores cross-room fork roots arriving in the room for another room thread', () => {
    const { room, state, clientEmitter } = makeRoom([], []);
    const { result, unmount } = renderHook(() => useThreadForks(room, '$p'));
    const initial = result.current;

    const cross = root('$cross', 20, {
      room_id: '!other:example.org',
      thread_id: '$p',
      event_id: '$a',
    });
    state.timelineEvents = [cross];
    act(() => {
      clientEmitter.emit(RoomEvent.Timeline, cross, room);
    });
    expect(result.current).toBe(initial);
    expect(result.current.size).toBe(0);
    unmount();
  });
});

it('names a known parent even when Compact has never discovered it', async () => {
  const userId = '@maya:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  const room = new Room(ROOM, mx, userId);
  const title = renderHook(() => useThreadTitle(room, '$parent', undefined, undefined));
  expect(title.result.current).toBe('Thread started');
  act(() => {
    room.addKnownEvent(root('$parent', 5, undefined, { body: 'Known parent title' }));
  });
  await waitFor(() => expect(title.result.current).toBe('Known parent title'));
  act(() => {
    room.forgetKnownEvent('$parent');
  });
  await waitFor(() => expect(title.result.current).toBe('Thread started'));
});

it('names a detached parent, updates its title on edit, and finds its detached forks', async () => {
  const userId = '@maya:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  client.emitter = mx;
  const room = new Room(ROOM, mx, userId);
  const parent = rawRoot('$parent', 5, undefined, { body: 'Sample parent title' });
  const fork = rawRoot('$fork', 10, { thread_id: '$parent', event_id: '$point' });
  const options = { room, sessionId: 'detached-fork-test', signal: new AbortController().signal };
  room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
  const request = vi.spyOn(mx, 'createMessagesRequest');
  const title = renderHook(() => useThreadTitle(room, '$parent', undefined, undefined));
  expect(title.result.current).toBe('Thread started');
  request.mockResolvedValueOnce({ start: 'edge', chunk: [parent] });
  await act(async () => loadRoomStandaloneRoots(options));
  expect(room.getTimelineForEvent('$parent')).toBeNull();
  await waitFor(() => expect(title.result.current).toBe('Sample parent title'));

  const standalone = room.findEventById('$parent');
  const editedTitle = 'Edited parent title';
  await act(async () => {
    const edit = root('$edit', 15, undefined, {
      body: `* ${editedTitle}`,
      'm.new_content': { msgtype: 'm.text', body: editedTitle },
      'm.relates_to': { rel_type: 'm.replace', event_id: '$parent' },
    });
    await room.addLiveEvents([edit], { addToState: false });
  });
  expect(room.findEventById('$parent')).toBe(standalone);
  expect(standalone?.getContent().body).toBe(editedTitle);
  await waitFor(() => expect(title.result.current).toBe(editedTitle));
  title.unmount();
  const { result, unmount } = renderHook(() => useThreadForks(room, '$parent'));
  expect(result.current.size).toBe(0);

  request.mockResolvedValueOnce({ start: 'edge', chunk: [fork] });
  await act(async () => {
    room.emit(RoomEvent.TimelineReset, room, room.getUnfilteredTimelineSet(), false);
    await loadRoomStandaloneRoots(options);
  });
  expect(room.getTimelineForEvent('$fork')).toBeNull();
  expect(room.findEventById('$fork')?.getId()).toBe('$fork');
  await waitFor(
    () => expect(result.current.get('$point')).toEqual([{ threadId: '$fork', ts: 10 }]),
    { timeout: 3_000 }
  );
  unmount();
});

it('updates a warm fork index when a pin is known, redacted locally, restored, or forgotten', () => {
  const userId = '@maya:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  client.emitter = mx;
  const room = new Room(ROOM, mx, userId, { pendingEventOrdering: PendingEventOrdering.Detached });
  mx.store.storeRoom(room);
  room.currentState.setStateEvents([
    new MatrixEvent({
      ...rawRoot('$pins', 1),
      type: 'm.room.pinned_events',
      state_key: '',
      content: { pinned: ['$fork'] },
    }),
  ]);
  const { result, unmount } = renderHook(() => useThreadForks(room, '$parent'));
  try {
    expect(result.current.size).toBe(0);
    act(() => {
      const fork = mx.getEventMapper()(
        rawRoot('$fork', 10, { thread_id: '$parent', event_id: '$point' })
      );
      room.addKnownEvent(fork);
    });
    expect(result.current.get('$point')).toEqual([{ threadId: '$fork', ts: 10 }]);
    const pending = new MatrixEvent({
      ...rawRoot('~redaction', 11),
      type: 'm.room.redaction',
      redacts: '$fork',
      content: {},
    });
    pending.setStatus(EventStatus.NOT_SENT);
    act(() => room.addPendingEvent(pending, 'redact'));
    expect(result.current.size).toBe(0);
    act(() => room.updatePendingEvent(pending, EventStatus.CANCELLED));
    expect(result.current.get('$point')).toEqual([{ threadId: '$fork', ts: 10 }]);
    act(() => room.clearKnownEvents());
    expect(result.current.size).toBe(0);
  } finally {
    unmount();
  }
});
