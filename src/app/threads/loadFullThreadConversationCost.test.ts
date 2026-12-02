import {
  ClientEvent,
  createClient,
  HTTPError,
  EventType,
  KnownMembership,
  MatrixEvent,
  MatrixEventEvent,
  Method,
  RelationType,
  Room,
  RoomEvent,
  type IEvent,
} from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { createBackfillScheduler } from '../event-store/engine/backfillScheduler';
import { threadForkContent } from '../event-store/threads/threadFork';
import type { CostRead } from '../event-store/threads/useThreadConversationCost';
import {
  disposeConversationCostCaches,
  peekCachedConversationCost,
  watchConversationCost,
} from './loadFullThreadConversationCost';

const ROOM = '!room:example.org';
const VIEWER = '@viewer:example.org';
const AGENT = '@mindroom_agent:example.org';
const run = (usd: number, status?: string) => ({
  'io.mindroom.ai_run': {
    version: 1,
    cost: { usd },
    usage: { input_tokens: usd * 10 },
    ...(status ? { status } : {}),
  },
});
const raw = (id: string, ts: number, content: IEvent['content'] = {}): IEvent => ({
  event_id: id,
  room_id: ROOM,
  origin_server_ts: ts,
  type: EventType.RoomMessage,
  sender: AGENT,
  unsigned: {},
  content: { msgtype: 'm.text', body: id, ...content },
});
const reply = (id: string, ts: number, usd?: number, thread = '$root') =>
  raw(id, ts, {
    'm.relates_to': { rel_type: RelationType.Thread, event_id: thread },
    ...(usd === undefined ? {} : run(usd)),
  });
const edit = (id: string, ts: number, usd?: number, status?: string, target = '$one') =>
  raw(id, ts, {
    'm.relates_to': { rel_type: RelationType.Replace, event_id: target },
    'm.new_content': {
      msgtype: 'm.text',
      body: id,
      ...(usd === undefined ? {} : run(usd, status)),
    },
  });
const encrypted = (clear: IEvent): IEvent => ({
  ...clear,
  type: EventType.RoomMessageEncrypted,
  content: { 'm.relates_to': clear.content['m.relates_to'], ciphertext: 'opaque' },
});
const nested = (...chunk: IEvent[]) => ({ chunk, recursion_depth: 2 });
const fixture = () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: VIEWER });
  const room = new Room(ROOM, mx, VIEWER);
  const root = raw('$root', 1);
  const fetch = vi.spyOn(mx, 'fetchRelations');
  const fetchRoot = vi.spyOn(mx.http, 'authedRequest').mockResolvedValue(root);
  const scheduler = createBackfillScheduler();
  const controller = new AbortController();
  const publish = vi.fn<(read: CostRead) => void>();
  const args = {
    mx,
    room,
    scheduler,
    threadId: '$root',
    viewerId: VIEWER,
    ignoredUserIds: new Set<string>(),
  };
  const start = () => watchConversationCost(args, controller.signal, publish);
  const reads = () =>
    fetch.mock.calls.filter(([, , relation]) => relation === RelationType.Thread).length;
  const result = () => publish.mock.lastCall?.[0];
  const total = () => result()?.cost?.byEventId.get('$two')?.usd;
  return {
    args,
    mx,
    room,
    root,
    fetch,
    fetchRoot,
    scheduler,
    controller,
    publish,
    start,
    result,
    total,
    reads,
  };
};

it('publishes exact cost synchronously on reopen, then refreshes for a new edit', async () => {
  const { args, mx, scheduler, controller, fetch, fetchRoot, start, total } = fixture();
  fetch.mockResolvedValue(nested(reply('$one', 2, 1), reply('$two', 3, 3)));
  start();
  await vi.waitFor(() => expect(total()).toBe(4));
  controller.abort();
  fetch.mockClear();
  fetchRoot.mockClear();
  const reopen = new AbortController();
  const publish = vi.fn<(read: CostRead) => void>();
  try {
    watchConversationCost(args, reopen.signal, publish);
    expect(publish).toHaveBeenCalledExactlyOnceWith(peekCachedConversationCost(args));
    expect(fetch).not.toHaveBeenCalled();
    expect(fetchRoot).not.toHaveBeenCalled();
    const revision = edit('$revision', 4, 2);
    fetch.mockResolvedValue(nested(reply('$one', 2, 1), reply('$two', 3, 3), revision));
    mx.emit(ClientEvent.Event, new MatrixEvent(revision));
    await vi.waitFor(() =>
      expect(publish.mock.lastCall?.[0].cost?.byEventId.get('$two')?.usd).toBe(5)
    );
  } finally {
    reopen.abort();
    scheduler.abortAll();
  }
});

it('fetches fresh cost after a blocked agent edits and is then unblocked', async () => {
  const { args, mx, scheduler, controller, fetch, start, total, reads, publish } = fixture();
  const two = reply('$two', 2, 5);
  fetch.mockResolvedValue(nested(two));
  start();
  await vi.waitFor(() => expect(total()).toBe(5));
  controller.abort();
  expect(peekCachedConversationCost(args)?.cost?.complete).toBe(true);

  const changeBlock = (blocked: boolean) =>
    mx.emit(
      ClientEvent.AccountData,
      new MatrixEvent({
        type: EventType.IgnoredUserList,
        content: { ignored_users: blocked ? { [AGENT]: {} } : {} },
      }),
      undefined
    );
  const reopen = new AbortController();
  try {
    changeBlock(true);
    expect(peekCachedConversationCost(args)).toBeUndefined();
    // The edit reaches history but was suppressed in sync while the agent was blocked.
    fetch.mockResolvedValue(nested(two, edit('$correction', 3, 2, 'completed', '$two')));
    changeBlock(false);
    watchConversationCost(args, reopen.signal, publish);
    expect(publish.mock.lastCall?.[0]).toEqual({ status: 'loading' });
    await vi.waitFor(() => expect(total()).toBe(2));
    expect(peekCachedConversationCost(args)?.cost?.complete).toBe(true);
    expect(reads()).toBe(2);
  } finally {
    reopen.abort();
    scheduler.abortAll();
  }
});

it.each([
  'reply',
  'encrypted edit',
  'redaction',
  'timeline reset',
  'membership',
  'shutdown',
] as const)('evicts cached cost after %s even with no open dialog', async (reason) => {
  const { args, mx, room, scheduler, controller, fetch, start, total } = fixture();
  const listeners = mx.listenerCount(ClientEvent.Event);
  fetch.mockResolvedValue(nested(reply('$two', 2, 3)));
  start();
  await vi.waitFor(() => expect(total()).toBe(3));
  controller.abort();
  expect(mx.listenerCount(ClientEvent.Event)).toBe(listeners + 1);
  expect(peekCachedConversationCost(args)?.cost?.complete).toBe(true);
  fetch.mockClear();
  switch (reason) {
    case 'reply':
      mx.emit(ClientEvent.Event, new MatrixEvent(reply('$new', 3, 4)));
      break;
    case 'encrypted edit': {
      const revision = edit('$revision', 3, 2, 'completed', '$two');
      mx.emit(MatrixEventEvent.Decrypted, new MatrixEvent(encrypted(revision)));
      break;
    }
    case 'redaction':
      mx.emit(
        ClientEvent.Event,
        new MatrixEvent({ ...raw('$redaction', 3), type: EventType.RoomRedaction, redacts: '$two' })
      );
      break;
    case 'timeline reset':
      mx.emit(RoomEvent.TimelineReset, room, room.getUnfilteredTimelineSet(), true);
      break;
    case 'membership':
      mx.emit(RoomEvent.MyMembership, room, KnownMembership.Leave, KnownMembership.Join);
      break;
    case 'shutdown':
      scheduler.abortAll();
      break;
  }
  expect(peekCachedConversationCost(args)).toBeUndefined();
  expect(mx.listenerCount(ClientEvent.Event)).toBe(listeners);
  expect(fetch).not.toHaveBeenCalled();
});

it('clears the cost cache and detaches its client listeners on hot disposal', async () => {
  const { args, mx, scheduler, controller, fetch, start, total } = fixture();
  const listeners = mx.listenerCount(ClientEvent.Event);
  fetch.mockResolvedValue(nested(reply('$two', 2, 3)));
  try {
    start();
    await vi.waitFor(() => expect(total()).toBe(3));
    controller.abort();
    expect(peekCachedConversationCost(args)?.cost?.complete).toBe(true);
    expect(mx.listenerCount(ClientEvent.Event)).toBe(listeners + 1);

    disposeConversationCostCaches();

    expect(peekCachedConversationCost(args)).toBeUndefined();
    expect(mx.listenerCount(ClientEvent.Event)).toBe(listeners);
  } finally {
    controller.abort();
    scheduler.abortAll();
  }
});

it.each(['incomplete', 'failed', 'unreadable'] as const)(
  'does not cache a %s read',
  async (kind) => {
    const { args, mx, controller, fetch, start, publish } = fixture();
    if (kind === 'failed') fetch.mockRejectedValue(new HTTPError('offline', 503));
    else if (kind === 'incomplete') fetch.mockResolvedValue({ chunk: [reply('$two', 2, 3)] });
    else {
      fetch.mockResolvedValue(nested(encrypted(reply('$two', 2, 3))));
      vi.spyOn(mx, 'decryptEventIfNeeded').mockResolvedValue(undefined);
    }
    try {
      start();
      await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
      expect(peekCachedConversationCost(args)).toBeUndefined();
    } finally {
      controller.abort();
    }
  }
);

it('bypasses and invalidates a cached cost on retry', async () => {
  const { args, scheduler, controller, fetch, start, total } = fixture();
  fetch.mockResolvedValue(nested(reply('$two', 2, 3)));
  start();
  await vi.waitFor(() => expect(total()).toBe(3));
  controller.abort();
  const retry = new AbortController();
  const publish = vi.fn<(read: CostRead) => void>();
  try {
    fetch.mockResolvedValue(nested(reply('$two', 2, 4)));
    watchConversationCost(args, retry.signal, publish, { bypassCache: true });
    expect(publish).toHaveBeenCalledExactlyOnceWith({ status: 'loading' });
    expect(peekCachedConversationCost(args)).toBeUndefined();
    await vi.waitFor(() =>
      expect(publish.mock.lastCall?.[0].cost?.byEventId.get('$two')?.usd).toBe(4)
    );
  } finally {
    retry.abort();
    scheduler.abortAll();
  }
});

it('withholds disputed spend and tokens until an intervening encrypted edit decrypts', async () => {
  const { mx, fetch, controller, start, result, total, reads } = fixture();
  const price = edit('$intervening', 4, 1);
  const ciphertext = encrypted(price);
  fetch.mockResolvedValue(
    nested(
      reply('$one', 2),
      edit('$donor', 3, 5),
      ciphertext,
      edit('$correction', 5),
      reply('$two', 6, 2)
    )
  );
  let held: MatrixEvent | undefined;
  let hasKey = false;
  const decrypt = (event: MatrixEvent) =>
    event['setClearData']({
      clearEvent: { type: price.type, content: structuredClone(price.content) },
    });
  vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
    held = event;
    if (hasKey) decrypt(event);
  });
  try {
    start();
    await vi.waitFor(() => expect(total()).toBe(2));
    expect(result()?.cost).toMatchObject({ historyComplete: true, complete: false });
    expect(result()?.cost?.tokensByEventId.get('$two')).toMatchObject({
      counts: { input: 20 },
      hasUnknownUsage: true,
    });
    hasKey = true;
    decrypt(held!);
    held!.emit(MatrixEventEvent.Decrypted, held!);
    await vi.waitFor(() => expect(total()).toBe(3));
    expect(result()?.cost).toMatchObject({ historyComplete: true, complete: true });
    expect(result()?.cost?.tokensByEventId.get('$two')).toMatchObject({
      counts: { input: 30 },
      hasUnknownUsage: false,
    });
    expect(reads()).toBe(2);
  } finally {
    controller.abort();
  }
});

it.each([false, true])(
  'defers redactions during the initial read (relevant=%s)',
  async (relevant) => {
    const { mx, fetch, controller, publish, start, total, reads } = fixture();
    const page = nested(reply('$one', 2, 1), reply('$two', 3, 2));
    let finishFirst!: (result: typeof page) => void;
    const first = new Promise<typeof page>((resolve) => {
      finishFirst = resolve;
    });
    fetch.mockReturnValueOnce(first).mockResolvedValue(page);
    try {
      start();
      await vi.waitFor(() => expect(reads()).toBe(1));
      mx.emit(
        ClientEvent.Event,
        new MatrixEvent({
          ...raw('$redaction', 4),
          type: EventType.RoomRedaction,
          redacts: relevant ? '$one' : '$unrelated',
        })
      );
      expect(publish.mock.calls).toEqual([[{ status: 'loading' }]]);
      finishFirst(page);
      await vi.waitFor(() => expect(total()).toBe(relevant ? 2 : 3));
      expect(reads()).toBe(relevant ? 2 : 1);
      if (relevant)
        expect(publish.mock.calls.some(([state]) => state.cost?.byEventId.has('$one'))).toBe(false);
    } finally {
      controller.abort();
    }
  }
);

it('ignores provisional plaintext and encrypted edits but refreshes on decrypted final metadata', async () => {
  const { mx, fetch, fetchRoot, controller, publish, start, total, reads } = fixture();
  const initial = nested(reply('$one', 2), reply('$two', 3, 3));
  const finish = edit('$finish', 20, 3, 'completed');
  const revised = edit('$revised', 21, 4, 'completed');
  const decrypt = (wire: MatrixEvent, clear: IEvent) => {
    wire['setClearData']({ clearEvent: { type: clear.type, content: clear.content } });
    mx.emit(MatrixEventEvent.Decrypted, wire);
  };
  let finishRead!: (page: typeof initial) => void;
  let snapshot = initial;
  fetch.mockImplementation(async (_room, _id, relation) => {
    if (relation === RelationType.Thread && reads() === 2) {
      snapshot = await new Promise((resolve) => {
        finishRead = resolve;
      });
    }
    return reads() >= 3 ? nested(...initial.chunk, finish, revised) : snapshot;
  });
  try {
    start();
    await vi.waitFor(() => expect(total()).toBe(3));
    for (let i = 0; i < 5; i += 1) {
      mx.emit(ClientEvent.Event, new MatrixEvent(edit(`$checkpoint-${i}`, 4 + i, i + 1)));
    }
    const stream = edit('$encrypted-checkpoint', 10, 2);
    const streamWire = new MatrixEvent(encrypted(stream));
    mx.emit(ClientEvent.Event, streamWire);
    decrypt(streamWire, stream);
    const finishWire = new MatrixEvent(encrypted(finish));
    mx.emit(ClientEvent.Event, finishWire);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reads()).toBe(1);
    expect(fetchRoot).toHaveBeenCalledOnce();
    decrypt(finishWire, finish);
    await vi.waitFor(() => expect(reads()).toBe(2));
    expect(total()).toBe(3);
    mx.emit(ClientEvent.Event, new MatrixEvent(revised));
    finishRead(nested(...initial.chunk, finish));

    await vi.waitFor(() => expect(total()).toBe(7));
    expect(reads()).toBe(3);
    expect(
      publish.mock.calls.map(([state]) => state.cost?.byEventId.get('$two')?.usd ?? state.status)
    ).toEqual(['loading', 3, 6, 7]);
  } finally {
    controller.abort();
  }
});

it('does not reload or evict twice for an ordinary encrypted reply', async () => {
  const { args, mx, fetch, controller, start, total, reads, scheduler } = fixture();
  const two = reply('$two', 3, 2);
  const clear = reply('$one', 2, 1);
  const wire = new MatrixEvent(encrypted(clear));
  const page = nested(two, clear);
  fetch.mockResolvedValue(nested(two));
  try {
    start();
    await vi.waitFor(() => expect(total()).toBe(2));
    let finish!: (result: typeof page) => void;
    fetch
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        })
      )
      .mockResolvedValue(page);
    mx.emit(ClientEvent.Event, wire);
    await vi.waitFor(() => expect(reads()).toBe(2));
    wire['setClearData']({ clearEvent: { type: clear.type, content: clear.content } });
    mx.emit(MatrixEventEvent.Decrypted, wire);
    finish(page);
    await vi.waitFor(() => expect(total()).toBe(3));
    expect(reads()).toBe(2);
    controller.abort();
    mx.emit(MatrixEventEvent.Decrypted, wire);
    expect(peekCachedConversationCost(args)?.cost?.complete).toBe(true);
  } finally {
    controller.abort();
    scheduler.abortAll();
  }
});

it('refreshes when the first text-only edit displaces a directly priced original', async () => {
  const { mx, fetch, controller, start, result, total, reads } = fixture();
  const page = nested(reply('$one', 2, 5), reply('$two', 3, 2));
  const correction = edit('$correction', 4);
  fetch.mockImplementation(async () => (reads() === 1 ? page : nested(...page.chunk, correction)));
  try {
    start();
    await vi.waitFor(() => expect(total()).toBe(7));
    mx.emit(ClientEvent.Event, new MatrixEvent(correction));
    await vi.waitFor(() => expect(total()).toBe(2));
    expect(result()?.cost?.tokensByEventId.get('$two')?.counts).toEqual({ input: 20 });
    expect(reads()).toBe(2);
  } finally {
    controller.abort();
  }
});

it.each(['completed', 'error', 'cancelled'])(
  'refreshes once when a reply regenerates after %s, not on later streaming checkpoints',
  async (status) => {
    const { mx, fetch, fetchRoot, controller, start, result, total, reads } = fixture();
    const priced = status === 'completed';
    const final = edit('$final', 3, priced ? 5 : undefined, status);
    if (!priced) final.content['io.mindroom.ai_run'] = { version: 1, status };
    const page = nested(reply('$one', 2), final, reply('$two', 4, 2));
    const checkpoint = (i: number) => {
      const revision = edit(`$regeneration-${i}`, 5 + i);
      revision.content['m.new_content'] = {
        msgtype: 'm.text',
        body: `Regenerating ${i}`,
        'io.mindroom.stream_status': 'streaming',
        'io.mindroom.ai_run': { version: 1, model: { config: 'test-model' } },
      };
      return revision;
    };
    const regeneration = checkpoint(0);
    fetch.mockImplementation(async () =>
      reads() === 1 ? page : nested(...page.chunk, regeneration)
    );
    try {
      start();
      await vi.waitFor(() => expect(total()).toBe(priced ? 7 : 2));
      expect(result()?.cost?.byEventId.get('$two')?.hasUnknownCost).toBe(!priced);
      expect(result()?.cost?.tokensByEventId.get('$two')?.hasUnknownUsage).toBe(!priced);
      mx.emit(ClientEvent.Event, new MatrixEvent(regeneration));
      await vi.waitFor(() => {
        expect(total()).toBe(2);
        expect(result()?.cost?.complete).toBe(true);
      });
      expect(result()?.cost?.replies).toEqual([{ eventId: '$two', usd: 2 }]);
      for (let i = 1; i <= 4; i += 1) {
        mx.emit(ClientEvent.Event, new MatrixEvent(checkpoint(i)));
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(reads()).toBe(2);
        expect(fetchRoot).toHaveBeenCalledTimes(2);
      }
    } finally {
      controller.abort();
    }
  }
);

it('refreshes for a new edit to a held reply once its decryption fails', async () => {
  const { mx, fetch, controller, start, result, total, reads } = fixture();
  const page = nested(reply('$one', 2), edit('$final', 3, 5, 'completed'), reply('$two', 4, 2));
  const ciphertext = encrypted(edit('$pending', 5, 1, 'completed'));
  const pending = new MatrixEvent(ciphertext);
  fetch.mockImplementation(async () => (reads() === 1 ? page : nested(...page.chunk, ciphertext)));
  try {
    start();
    await vi.waitFor(() => expect(total()).toBe(7));
    mx.emit(ClientEvent.Event, pending);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reads()).toBe(1);
    vi.spyOn(pending, 'isDecryptionFailure').mockReturnValue(true);
    mx.emit(MatrixEventEvent.Decrypted, pending, new Error('Missing room key'));
    await vi.waitFor(() => expect(total()).toBe(2));
    expect(result()?.cost?.byEventId.get('$two')?.hasUnknownCost).toBe(true);
    expect(reads()).toBe(2);
  } finally {
    controller.abort();
  }
});

const fork = () => {
  const f = fixture();
  const { mx, fetchRoot, root } = f;
  const parent = new Room('!parent:example.org', mx, VIEWER);
  parent.updateMyMembership(KnownMembership.Join);
  vi.spyOn(mx, 'getRoom').mockImplementation((id) => (id === parent.roomId ? parent : null));
  fetchRoot.mockImplementation(async (_method, path) =>
    path.startsWith(`/rooms/${encodeURIComponent(parent.roomId)}/`)
      ? { ...raw('$parent', 1), room_id: parent.roomId }
      : {
          ...root,
          content: threadForkContent({
            roomId: parent.roomId,
            threadId: '$parent',
            eventId: '$cut',
          }),
        }
  );
  return { ...f, parent };
};

it('coalesces sync arrivals and edits into a fresh read', async () => {
  const { mx, fetch, parent, controller, start, total, reads } = fork();
  let leaf = nested(reply('$two', 20, 2));
  const prefix = nested({ ...reply('$cut', 2, 1, '$parent'), room_id: parent.roomId });
  fetch.mockImplementation(async (room) => (room === parent.roomId ? prefix : leaf));
  try {
    start();
    await vi.waitFor(() => expect(total()).toBe(3));
    const arrived = reply('$one', 10, 3);
    const revised = edit('$edit', 21, 4, 'completed');
    leaf = nested(...leaf.chunk, arrived, revised);
    // Neither the live arrival's clear content nor its timestamp certifies it for the snapshot.
    mx.emit(ClientEvent.Event, new MatrixEvent(arrived));
    mx.emit(ClientEvent.Event, new MatrixEvent(revised));
    await vi.waitFor(() => expect(total()).toBe(7));
    expect(reads()).toBe(4);
  } finally {
    controller.abort();
  }
});

it.each(['membership loss', 'room deletion', 'redaction', 'v11 redaction'] as const)(
  'withdraws a published parent total and bar on %s during a pending reload',
  async (reason) => {
    const { mx, room, fetch, parent, controller, start, result, total, reads } = fork();
    const leaf = nested(reply('$two', 20, 2));
    const prefix = nested({ ...reply('$cut', 2, 5, '$parent'), room_id: parent.roomId });
    const readPage = (roomId: string) => (roomId === parent.roomId ? prefix : leaf);
    fetch.mockImplementation(async (roomId) => readPage(roomId));
    try {
      start();
      await vi.waitFor(() => expect(total()).toBe(7));
      expect(result()?.cost?.replies).toContainEqual({ eventId: '$cut', usd: 5 });
      // While a normal refresh is still reading the child it has not rediscovered the parent.
      fetch.mockImplementationOnce(
        (_room, _id, _rel, _type, options) =>
          new Promise((resolve) => {
            options?.abortSignal?.addEventListener('abort', () => resolve(leaf), { once: true });
          })
      );
      mx.emit(RoomEvent.TimelineReset, room, room.getUnfilteredTimelineSet(), true);
      await vi.waitFor(() => expect(reads()).toBe(3));
      expect(total()).toBe(7);
      let finishLeaf!: (page: typeof leaf) => void;
      fetch.mockReturnValueOnce(
        new Promise((resolve) => {
          finishLeaf = resolve;
        })
      );
      if (reason === 'membership loss') {
        parent.updateMyMembership(KnownMembership.Leave);
        mx.emit(RoomEvent.MyMembership, parent, KnownMembership.Leave, KnownMembership.Join);
      } else if (reason === 'room deletion') {
        vi.mocked(mx.getRoom).mockReturnValue(null);
        mx.emit(ClientEvent.DeleteRoom, parent.roomId);
      } else {
        mx.emit(
          ClientEvent.Event,
          new MatrixEvent({
            ...raw('$redaction', 21),
            room_id: parent.roomId,
            type: EventType.RoomRedaction,
            ...(reason === 'v11 redaction'
              ? { content: { redacts: '$cut' } }
              : { redacts: '$cut' }),
          })
        );
      }
      expect(result()).toEqual({ status: 'loading' });
      await vi.waitFor(() => expect(reads()).toBe(4));
      expect(result()).toEqual({ status: 'loading' });
      finishLeaf(leaf);
      await vi.waitFor(() => expect(total()).toBe(2));
      expect(result()?.cost?.replies).toEqual([{ eventId: '$two', usd: 2 }]);
      if (reason === 'membership loss' || reason === 'room deletion') {
        expect(result()?.status).toBe('unavailable');
        expect(result()?.cost?.complete).toBe(false);
      }
    } finally {
      controller.abort();
    }
  }
);

it('aborts both relations and root HTTP transport on timeline reset and close', async () => {
  const { mx, room, fetch, fetchRoot, scheduler, controller, publish, start } = fixture();
  const reads: AbortSignal[] = [];
  fetch.mockImplementation((_room, _id, _rel, _type, options) => {
    const abort = options?.abortSignal;
    if (!abort) throw new Error('Missing detached read signal');
    reads.push(abort);
    return new Promise((resolve) => {
      abort.addEventListener('abort', () => resolve(nested()), { once: true });
    });
  });
  fetchRoot.mockImplementation(
    (_method, _path, _query, _body, options) =>
      new Promise((_resolve, reject) => {
        options?.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')), {
          once: true,
        });
      })
  );
  start();
  try {
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    expect(fetchRoot).toHaveBeenNthCalledWith(
      1,
      Method.Get,
      `/rooms/${encodeURIComponent(ROOM)}/event/%24root`,
      undefined,
      undefined,
      { abortSignal: expect.any(AbortSignal) }
    );
    mx.emit(RoomEvent.TimelineReset, room, room.getUnfilteredTimelineSet(), true);
    expect(reads[0]?.aborted).toBe(true);
    expect(fetchRoot.mock.calls[0]?.[4]?.abortSignal?.aborted).toBe(true);
    await vi.waitFor(() => expect(reads).toHaveLength(2));
  } finally {
    controller.abort();
  }
  expect(reads[1]?.aborted).toBe(true);
  expect(fetchRoot.mock.calls[1]?.[4]?.abortSignal?.aborted).toBe(true);
  await vi.waitFor(() => expect(scheduler.pendingJobs()).toEqual([]));
  expect(publish.mock.calls).toEqual([[{ status: 'loading' }]]);
});
