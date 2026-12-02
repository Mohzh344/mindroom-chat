import {
  ClientEvent,
  createClient,
  EventType,
  HTTPError,
  KnownMembership,
  MatrixEvent,
  RelationType,
  Room,
  type IEvent,
} from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { keepSyncedEdits } from '../../matrix/client/syncedEdits';
import { getEditedEvent, resolveMessageEdits } from '../../matrix/room';
import { createBackfillScheduler } from '../engine/backfillScheduler';
import { readThreadHistory, type ThreadHistory } from './readThreadHistory';
import { summarizeThreadConversationCost } from './threadConversationCost';
import { threadForkContent } from './threadFork';

const ROOM = '!room:example.org';
const PARENT = '!parent:example.org';
const VIEWER = '@viewer:example.org';
const AGENT = '@mindroom_agent:example.org';
const run = (usd: number) => ({
  'io.mindroom.ai_run': { version: 1, cost: { usd }, usage: { input_tokens: usd * 10 } },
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
const edit = (id: string, ts: number, target: string, content: IEvent['content'] = {}) =>
  raw(id, ts, {
    'm.relates_to': { rel_type: RelationType.Replace, event_id: target },
    'm.new_content': { msgtype: 'm.text', body: id, ...content },
  });
const nested = (...chunk: IEvent[]) => ({ chunk, recursion_depth: 2 });
const fixture = () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: VIEWER });
  const room = new Room(ROOM, mx, VIEWER);
  const root = raw('$root', 1);
  const fetch = vi.spyOn(mx, 'fetchRelations');
  const fetchRoot = vi.spyOn(mx.http, 'authedRequest').mockResolvedValue(root);
  const scheduler = createBackfillScheduler();
  const sources = { mx, room, scheduler };
  const read = (options: Partial<Parameters<typeof readThreadHistory>[0]> = {}) =>
    readThreadHistory({ ...sources, signal: new AbortController().signal, ...options }, '$root');
  return { sources, fetch, fetchRoot, root, read };
};

const cost = (history: ThreadHistory) =>
  summarizeThreadConversationCost(history.events, {
    historyComplete: history.complete,
    supersedableIds: history.supersedableIds,
    isTrustedSender: (sender) => sender === AGENT,
    getEdits: (row) => history.edits.filter((edit) => edit.getRelation()?.event_id === row.getId()),
  });

it('decrypts server ciphertext without leaking borrowed cost or reasoning from a redacted donor', async () => {
  const {
    sources: { mx, room },
    fetch,
    read,
  } = fixture();
  const one = reply('$one', 2);
  const two = reply('$two', 5, 2);
  const reasoning = 'io.mindroom.reasoning';
  const finish = edit('$finish', 3, '$one', { ...run(5), [reasoning]: 'private trace' });
  const correction = edit('$correction', 4, '$one');
  const ciphertext = {
    ...correction,
    type: EventType.RoomMessageEncrypted,
    content: {
      ciphertext: 'opaque',
      'm.relates_to': correction.content['m.relates_to'],
    },
  };
  const live = new MatrixEvent(structuredClone(ciphertext));
  const target = new MatrixEvent(one);
  const clear = (event: MatrixEvent) =>
    event['setClearData']({
      clearEvent: { type: correction.type, content: structuredClone(correction.content) },
    });
  clear(live);
  const timeline = room.getUnfilteredTimelineSet();
  await timeline.relations.aggregateChildEvent(new MatrixEvent(finish), timeline, target);
  target.makeReplaced(live);
  expect(getEditedEvent('$one', target, timeline)).toBe(live);
  expect(live.getContent()['m.new_content']).toMatchObject({
    ...run(5),
    [reasoning]: 'private trace',
  });
  const known = new Map([
    ['$one', target],
    ['$correction', live],
  ]);
  vi.spyOn(room, 'findEventById').mockImplementation((id) => known.get(id));
  room.redactedBundledEdits.add('$finish');
  const decrypt = vi
    .spyOn(mx, 'decryptEventIfNeeded')
    .mockImplementation(async (event) => clear(event));
  const pending = new MatrixEvent(reply('$pending', 3, 50));
  const unrelated = reply('$different-thread', 4, 500, '$other');
  fetch.mockResolvedValue(nested(one, finish, ciphertext, two, unrelated));

  const result = await read({ liveEvents: [pending] });
  expect(result.edits.map((edit) => edit.getId())).toEqual(['$correction']);
  expect(decrypt).toHaveBeenCalledExactlyOnceWith(result.edits[0]);
  expect(result.edits[0]).not.toBe(live);
  expect(resolveMessageEdits(result.events[1]!, result.edits).content).toEqual({
    body: '$correction',
    msgtype: 'm.text',
  });
  expect(cost(result)).toMatchObject({ complete: true, replies: [{ eventId: '$two', usd: 2 }] });
});

it('never certifies a shallow response or an offline fallback', async () => {
  const { fetch, read } = fixture();
  const loaded = new MatrixEvent(reply('$loaded', 2, 1));
  const page = { chunk: [reply('$server', 3, 2)], recursion_depth: 1 };
  fetch.mockResolvedValueOnce(page).mockRejectedValueOnce(new HTTPError('upstream', 503));
  const shallow = await read({ liveEvents: [loaded] });
  expect(cost(shallow)).toMatchObject({
    historyComplete: false,
    complete: false,
    replies: [{ eventId: '$server', usd: 2 }],
  });
  const offline = await read({ liveEvents: [loaded] });
  expect(cost(offline)).toMatchObject({
    historyComplete: false,
    complete: false,
    replies: [{ eventId: '$loaded', usd: 1 }],
  });
});

it('excludes supersedable spend even after an exhausted shallow response', async () => {
  const { fetch, read } = fixture();
  const one = reply('$one', 2, 5);
  const live = new MatrixEvent(structuredClone(one));
  live.makeReplaced(new MatrixEvent(edit('$correction', 3, '$one', run(1))));
  const page = { chunk: [one, reply('$two', 4, 2)], recursion_depth: 0 };
  fetch.mockResolvedValue(page);
  const subtotal = cost(await read({ liveEvents: [live] }));
  expect(subtotal?.historyComplete).toBe(false);
  expect(subtotal?.byEventId.get('$two')).toEqual({ usd: 2, replyCount: 1, hasUnknownCost: true });
});

it('excludes an offscreen reply superseded by a synced edit on an exhausted shallow read', async () => {
  const {
    sources: { mx },
    fetch,
    read,
  } = fixture();
  const stop = keepSyncedEdits(mx);
  try {
    mx.emit(ClientEvent.Event, new MatrixEvent(edit('$correction', 3, '$one', run(1))));
    const page = { chunk: [reply('$one', 2, 5), reply('$two', 4, 2)], recursion_depth: 0 };
    fetch.mockResolvedValue(page);
    const subtotal = cost(await read());
    expect(subtotal?.historyComplete).toBe(false);
    expect(subtotal?.byEventId.get('$two')).toEqual({
      usd: 2,
      replyCount: 1,
      hasUnknownCost: true,
    });
  } finally {
    stop();
    keepSyncedEdits(mx)(); // Clear the process-wide edit map for the other fixtures.
  }
});

it.each(['cache-only root', 'rendered root tombstone'])(
  'keeps the correct offline subtotal with a %s',
  async (kind) => {
    const {
      sources: { room },
      fetch,
      fetchRoot,
      read,
    } = fixture();
    const priced = raw('$root', 1, run(5));
    const tombstone = kind === 'rendered root tombstone';
    const rendered = new MatrixEvent(structuredClone(priced));
    if (tombstone) {
      vi.spyOn(room, 'findEventById').mockImplementation((id) =>
        id === '$root' ? new MatrixEvent(structuredClone(priced)) : undefined
      );
      rendered.makeRedacted(
        new MatrixEvent({
          ...raw('$redaction', 3),
          type: EventType.RoomRedaction,
          redacts: '$root',
        }),
        room
      );
    }
    fetchRoot.mockRejectedValue(new HTTPError('offline', 503));
    fetch.mockRejectedValue(new HTTPError('offline', 503));
    const liveEvents = [rendered, new MatrixEvent(reply('$two', 2, 2))];
    const subtotal = cost(await read({ liveEvents }));
    expect(subtotal?.historyComplete).toBe(false);
    expect(subtotal?.byEventId.get('$two')?.usd).toBe(tombstone ? 2 : 7);
    if (tombstone) expect((await read({ liveEvents, cutoffEventId: '$root' })).events).toEqual([]);
  }
);

it('excludes a stale offline SDK root price using the rendered root replacement', async () => {
  const {
    sources: { room },
    fetch,
    fetchRoot,
    root,
    read,
  } = fixture();
  root.content = { ...root.content, ...run(5) };
  const sdkRoot = new MatrixEvent(root);
  vi.spyOn(room, 'findEventById').mockReturnValue(sdkRoot);
  const rendered = new MatrixEvent(structuredClone(root));
  rendered.makeReplaced(new MatrixEvent(edit('$correction', 3, '$root', run(1))));
  fetchRoot.mockRejectedValue(new HTTPError('upstream', 503));
  fetch.mockRejectedValue(new HTTPError('upstream', 503));
  const subtotal = cost(
    await read({ liveEvents: [rendered, new MatrixEvent(reply('$two', 4, 2))] })
  );
  expect(subtotal?.historyComplete).toBe(false);
  expect(subtotal?.byEventId.get('$two')).toEqual({ usd: 2, replyCount: 1, hasUnknownCost: true });
});

it.each(['$one', '$two', '$root'])(
  'keeps the verified spend and token floor when %s has a replacement and history fails',
  async (target) => {
    const {
      sources: { room },
      fetch,
      fetchRoot,
      root,
      read,
    } = fixture();
    const one = new MatrixEvent(reply('$one', 2, target === '$one' ? 5 : 2));
    const two = new MatrixEvent(reply('$two', 3, target === '$two' ? undefined : 2));
    const replacement = edit('$rev', 4, target, run(1));
    if (target === '$root') {
      vi.spyOn(room, 'findEventById').mockReturnValue(
        new MatrixEvent({
          ...root,
          content: { ...root.content, ...run(5) },
          unsigned: { 'm.relations': { [RelationType.Replace]: replacement } },
        })
      );
      fetchRoot.mockRejectedValue(new HTTPError('upstream', 503));
    } else {
      const replaced = target === '$one' ? one : two;
      replaced.makeReplaced(new MatrixEvent(replacement));
    }
    fetch.mockRejectedValue(new HTTPError('upstream', 503));
    const subtotal = cost(await read({ liveEvents: [one, two] }));
    const floor = target === '$root' ? 4 : 2;
    const replyCount = target === '$root' ? 2 : 1;
    expect(subtotal?.byEventId.get('$two')).toEqual({
      usd: floor,
      replyCount,
      hasUnknownCost: true,
    });
    expect(subtotal?.tokensByEventId.get('$two')).toEqual({
      counts: { input: floor * 10 },
      replyCount,
      hasUnknownUsage: true,
    });
  }
);

it.each([true, false])(
  'keeps server-verified spend on a partial read (replacement returned: %s)',
  async (verified) => {
    const { fetch, read } = fixture();
    const one = reply('$one', 2, 5);
    const replacement = edit('$finish', 3, '$one', {
      'io.mindroom.ai_run': { ...run(2)['io.mindroom.ai_run'], status: 'completed' },
    });
    const live = new MatrixEvent(one);
    live.makeReplaced(new MatrixEvent(replacement));
    fetch
      .mockResolvedValueOnce({
        ...nested(one, ...(verified ? [replacement] : [])),
        next_batch: 'older',
      })
      .mockRejectedValueOnce(new HTTPError('upstream', 503));
    const floor = cost(await read({ liveEvents: [live] }));
    expect(floor?.historyComplete).toBe(false);
    expect(floor?.byEventId.get('$one')).toEqual({
      usd: verified ? 2 : 0,
      replyCount: verified ? 1 : 0,
      hasUnknownCost: !verified,
    });
  }
);

it('retains missing edit evidence across rendered and SDK fallback copies', async () => {
  const {
    sources: { room },
    root,
    fetch,
    read,
  } = fixture();
  const one = reply('$one', 2, 5);
  const rendered = new MatrixEvent(structuredClone(one));
  rendered.makeReplaced(new MatrixEvent(edit('$correction', 3, '$one', run(1))));
  const thread = room.createThread('$root', new MatrixEvent(root), [], false);
  vi.spyOn(thread, 'events', 'get').mockReturnValue([new MatrixEvent(one)]);
  fetch.mockRejectedValue(new HTTPError('upstream', 503));
  const subtotal = cost(
    await read({ liveEvents: [rendered, new MatrixEvent(reply('$two', 4, 2))] })
  );
  expect(subtotal?.historyComplete).toBe(false);
  expect(subtotal?.byEventId.get('$two')).toEqual({ usd: 2, replyCount: 1, hasUnknownCost: true });
});

it('keeps a newer server-verified price when an older local checkpoint is missing', async () => {
  const { fetch, read } = fixture();
  const one = reply('$one', 2);
  const live = new MatrixEvent(structuredClone(one));
  live.makeReplaced(new MatrixEvent(edit('$checkpoint', 3, '$one', run(1))));
  const finish = edit('$finish', 4, '$one', {
    'io.mindroom.ai_run': { ...run(5)['io.mindroom.ai_run'], status: 'completed' },
  });
  fetch
    .mockResolvedValueOnce({ ...nested(one, finish, reply('$two', 5, 2)), next_batch: 'older' })
    .mockRejectedValueOnce(new HTTPError('upstream', 503));
  const subtotal = cost(await read({ liveEvents: [live] }));
  expect(subtotal?.historyComplete).toBe(false);
  expect(subtotal?.byEventId.get('$two')).toEqual({ usd: 7, replyCount: 2, hasUnknownCost: false });
});

it('trusts the fetched tombstone over a held priced root and requires a verified root', async () => {
  const {
    sources: { room },
    fetch,
    fetchRoot,
    root,
    read,
  } = fixture();
  const held = new MatrixEvent({
    ...root,
    content: {
      ...run(5),
      ...threadForkContent({ roomId: PARENT, threadId: '$parent', eventId: '$cut' }),
    },
  });
  vi.spyOn(room, 'findEventById').mockReturnValue(held);
  fetch.mockResolvedValue(nested(reply('$two', 3, 2)));
  fetchRoot.mockResolvedValueOnce({
    ...root,
    content: {},
    unsigned: {
      redacted_because: {
        ...raw('$redaction', 4),
        type: EventType.RoomRedaction,
        redacts: '$root',
      },
    },
  });
  const result = await read();
  expect(result.events[0]?.isRedacted()).toBe(true);
  expect(held.isRedacted()).toBe(false);
  expect(cost(result)).toMatchObject({ complete: true, replies: [{ eventId: '$two', usd: 2 }] });
  vi.mocked(room.findEventById).mockReturnValue(new MatrixEvent(root));
  fetchRoot.mockRejectedValueOnce(new HTTPError('upstream', 503));
  expect((await read()).complete).toBe(false);
  fetchRoot.mockRejectedValueOnce(new HTTPError('not found', 404));
  expect(await read()).toEqual({ unavailable: true, events: [], edits: [], complete: false });
});

const fork = () => {
  const f = fixture();
  const { mx } = f.sources;
  const parent = new Room(PARENT, mx, VIEWER);
  parent.updateMyMembership(KnownMembership.Join);
  vi.spyOn(mx, 'getRoom').mockImplementation((id) => (id === PARENT ? parent : null));
  f.fetchRoot.mockImplementation(async (_method, path) =>
    path.startsWith(`/rooms/${encodeURIComponent(PARENT)}/`)
      ? { ...raw('$parent', 1), room_id: PARENT }
      : {
          ...f.root,
          origin_server_ts: 10,
          content: threadForkContent({
            roomId: PARENT,
            threadId: '$parent',
            eventId: '$parent-cut',
          }),
        }
  );
  const prefix = [
    reply('$parent-cut', 2, 1, '$parent'),
    reply('$parent-later', 3, 12, '$parent'),
    edit('$irrelevant', 4, '$parent-later', run(30)),
  ].map((event) => ({ ...event, room_id: PARENT }));
  return { ...f, prefix };
};

it('uses the same detached drain for a fork draft and cuts rows and edit targets at every hop', async () => {
  const { read, fetch, prefix } = fork();
  fetch.mockImplementation(async (roomId) =>
    roomId === PARENT
      ? nested(...prefix)
      : nested(
          reply('$cut', 11, 2),
          reply('$later', 12, 10),
          edit('$post-cut-edit', 13, '$later', run(50)),
          edit('$cut-edit', 14, '$cut', run(2))
        )
  );
  const result = await read({ cutoffEventId: '$cut' });
  expect(result.events.map((row) => row.getId())).toEqual([
    '$parent',
    '$parent-cut',
    '$root',
    '$cut',
  ]);
  expect(result.edits.map((row) => row.getId())).toEqual(['$cut-edit']);
  expect(cost(result)).toMatchObject({
    complete: true,
    replies: [
      { eventId: '$parent-cut', usd: 1 },
      { eventId: '$cut', usd: 2 },
    ],
  });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('rejects the parent segment when its cutoff is known redacted', async () => {
  const { read, fetch, prefix } = fork();
  fetch.mockImplementation(async (roomId) =>
    roomId === PARENT
      ? nested({ ...reply('$before', 1, 5, '$parent'), room_id: PARENT }, ...prefix)
      : nested(reply('$two', 11, 2))
  );
  const redaction = new MatrixEvent({
    ...raw('$redaction', 12),
    room_id: PARENT,
    type: EventType.RoomRedaction,
    redacts: '$parent-cut',
  });
  const result = await read({ redactions: [redaction] });
  expect(result.events.map((event) => event.getId())).toEqual(['$root', '$two']);
  expect(cost(result)).toMatchObject({ complete: false, replies: [{ eventId: '$two', usd: 2 }] });
});

it.each([
  [ROOM, 403],
  [PARENT, 403],
  [PARENT, 404],
] as const)('excludes rows from %s when a later page returns %i', async (deniedRoom, status) => {
  const { read, fetch, prefix } = fork();
  const own = [reply('$one', 11, 1), reply('$two', 12, 2)];
  fetch.mockImplementation(async (roomId, _id, _rel, _type, options) => {
    if (roomId === deniedRoom && options?.from) throw new HTTPError('denied', status);
    const page = roomId === PARENT ? nested(...prefix) : nested(...own);
    return roomId === deniedRoom ? { ...page, next_batch: 'older' } : page;
  });
  const history = await read({ liveEvents: own.map((event) => new MatrixEvent(event)) });
  if (deniedRoom === ROOM) {
    expect(history).toEqual({ unavailable: true, events: [], edits: [], complete: false });
  } else {
    expect(history).toMatchObject({ parentUnavailable: true, edits: [], complete: false });
    expect(history.events.map((event) => event.getId())).toEqual(['$root', '$one', '$two']);
    expect(cost(history)?.byEventId.get('$two')?.usd).toBe(3);
  }
  expect(
    fetch.mock.calls.some(
      ([roomId, , , , options]) => roomId === deniedRoom && options?.from === 'older'
    )
  ).toBe(true);
});

it('settles on abort with a pending page and root without cancelling another Details reader', async () => {
  const { fetch, fetchRoot, root, read } = fixture();
  const scheduler = createBackfillScheduler({ maxConcurrent: 1 });
  const closing = new AbortController();
  let releaseRoot!: (result: IEvent) => void;
  fetchRoot.mockReturnValueOnce(
    new Promise((resolve) => {
      releaseRoot = resolve;
    })
  );
  let request: AbortSignal | undefined;
  fetch
    .mockImplementationOnce(
      (_room, _thread, _rel, _type, options) =>
        new Promise((_resolve, reject) => {
          request = options?.abortSignal;
          request?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        })
    )
    .mockResolvedValueOnce(nested(reply('$two', 2, 2)));
  const first = read({ scheduler, signal: closing.signal });
  await vi.waitFor(() => expect(request).toBeDefined());
  const second = read({ scheduler });
  const settled = vi.fn();
  void first.then(settled);
  try {
    closing.abort();
    await vi.waitFor(() =>
      expect(settled).toHaveBeenCalledWith({ events: [], edits: [], complete: false })
    );
    expect(request?.aborted).toBe(true);
    expect(cost(await second)?.byEventId.get('$two')?.usd).toBe(2);
    expect(scheduler.pendingJobs()).toEqual([]);
  } finally {
    releaseRoot(root);
  }
});

it('aborts both fork transports at scheduler shutdown without reading the parent', async () => {
  const {
    sources: { scheduler },
    fetch,
    fetchRoot,
    prefix,
    read,
  } = fork();
  const rootResponse = fetchRoot.getMockImplementation()!;
  const pending = (signal?: AbortSignal) =>
    new Promise<never>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  let releaseRoot!: () => void;
  fetchRoot.mockImplementationOnce((...args) =>
    Promise.race([
      pending(args[4]?.abortSignal),
      new Promise<void>((resolve) => {
        releaseRoot = resolve;
      }).then(() => rootResponse(...args)),
    ])
  );
  fetch
    .mockImplementationOnce((_room, _id, _rel, _type, options) => pending(options?.abortSignal))
    .mockImplementation(async (roomId) =>
      roomId === PARENT ? nested(...prefix) : nested(reply('$two', 11, 2))
    );
  const reading = read({ liveEvents: [new MatrixEvent(reply('$cached', 11, 9))] });
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  scheduler.abortAll();
  try {
    expect(fetch.mock.lastCall?.[4]?.abortSignal?.aborted).toBe(true);
    expect(fetchRoot.mock.lastCall?.[4]?.abortSignal?.aborted).toBe(true);
    expect(await reading).toEqual({ events: [], edits: [], complete: false });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetchRoot).toHaveBeenCalledOnce();
    expect(cost(await read())?.byEventId.get('$two')?.usd).toBe(3);
  } finally {
    releaseRoot();
    await reading;
  }
});
