// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import {
  ClientEvent,
  Direction,
  MatrixEvent,
  RoomEvent,
  ThreadEvent,
  type IEvent,
} from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import {
  clearRoomCachedContent,
  loadCachedRoomEvent,
  saveRoomEventsToCache,
} from '../../event-store/cache/db';
import * as cacheStoreDb from '../../event-store/cache/db/cacheStoreDb';
import { revokeRoomCacheStoreWrites } from '../../event-store/cache/db/cacheStoreDb';
import { MAX_STANDALONE_ROOTS } from '../../event-store/cache/db/cacheStoreStandaloneRoots';
import { updateRoomOfflineProgress } from '../../event-store/cache/db/cacheStoreMeta';
import { persistRoomEventCacheSnapshot } from '../../event-store/cache/eventRepository';
import { createBackfillScheduler } from '../../event-store/engine/backfillScheduler';
import { createGapFillExecutor } from '../../event-store/engine/gapFillExecutor';
import {
  getRoomStandaloneRoots,
  getRoomStandaloneRootsStatus,
  loadRoomStandaloneRoots,
  subscribeRoomStandaloneRoots,
} from '../../event-store/threads/roomStandaloneRoots';
import { buildThreadRecord } from '../../event-store/threads/threadRecord';
import * as clientClose from '../../matrix/client/closeClient';
import { useThreadOverviewCachedMetadata } from './threadOverviewCacheMetadata';
import { useRoomStandaloneRoots } from './useRoomStandaloneRoots';
import { withStandaloneThreadRoots } from './useThreadIndex';
import {
  buildStandaloneIndexRecord,
  deferred,
  edit,
  openThread,
  redaction,
  tombstone,
  messages,
  roomId,
  sessionId,
  setup,
  startSyncEngine,
  text,
  userId,
  waitFor,
} from './useRoomStandaloneRoots.test.shared';

it('notifies mounted readers when the room lease is already revoked', async () => {
  const { room, request, wrapper } = setup();
  const removeListener = vi.spyOn(room, 'removeListener');
  const on = vi.spyOn(room, 'on');
  await saveRoomEventsToCache(sessionId, roomId, [text('$past', 100)], null);
  const { result } = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  await waitFor(() => expect(result.current.standaloneRoots).toHaveLength(1));
  const onThreadDelete = on.mock.calls.filter(([name]) => name === ThreadEvent.Delete).at(-1)?.[1];
  const listener = vi.fn();
  const unsubscribe = subscribeRoomStandaloneRoots(room, listener);
  act(() => revokeRoomCacheStoreWrites(sessionId, roomId));
  await clearRoomCachedContent(sessionId, roomId);
  expect(room.getKnownEvent('$past')).toBeUndefined();
  expect(onThreadDelete).toBeDefined();
  expect(removeListener).toHaveBeenCalledWith(ThreadEvent.Delete, onThreadDelete);
  expect(listener).toHaveBeenCalledOnce();
  expect(result.current.standaloneRoots).toEqual([]);
  unsubscribe();
  expect(request).not.toHaveBeenCalled();
});

it('disposes a forgotten room catalog and unsubscribes before later cache revocation', async () => {
  const { mx, room, options } = setup();
  const unregister = vi.fn();
  const register = clientClose.onClientClose;
  vi.spyOn(clientClose, 'onClientClose').mockImplementation((client, stop) => {
    const unsubscribeClose = register(client, stop);
    return () => {
      unregister();
      unsubscribeClose();
    };
  });
  await saveRoomEventsToCache(sessionId, roomId, [text('$past', 100)], null);
  const pin = room.addKnownEvent(new MatrixEvent(text('$pin', 101)));
  await loadRoomStandaloneRoots(options);
  const listener = vi.fn();
  const unsubscribe = subscribeRoomStandaloneRoots(room, listener);
  const remove = vi.spyOn(mx, 'removeListener');
  mx.emit(ClientEvent.DeleteRoom, roomId);
  expect(room.findEventById('$past')).toBeUndefined();
  expect(room.getKnownEvent('$pin')).toBe(pin);
  expect(getRoomStandaloneRoots(room)).toEqual([]);
  expect(unregister).toHaveBeenCalledOnce();
  expect(remove).toHaveBeenCalledWith(ClientEvent.DeleteRoom, expect.any(Function));
  revokeRoomCacheStoreWrites(sessionId, roomId);
  expect(listener).toHaveBeenCalledOnce();
  unsubscribe();
});

it('disposes a closed client’s catalog without subscribing again on a late load', async () => {
  const { mx, room, options } = setup();
  const onRevoke = vi.fn<(id?: string) => void>();
  const subscribe = cacheStoreDb.subscribeCacheStoreRevocation;
  const subscriptions = vi.spyOn(cacheStoreDb, 'subscribeCacheStoreRevocation');
  subscriptions.mockImplementation((id, dispose) =>
    subscribe(id, onRevoke.mockImplementation(dispose))
  );
  await saveRoomEventsToCache(sessionId, roomId, [text('$past', 100)], null);
  await loadRoomStandaloneRoots(options);
  expect(getRoomStandaloneRoots(room)).toHaveLength(1);

  clientClose.closeClient(mx);
  expect(getRoomStandaloneRoots(room)).toEqual([]);
  expect(room.getKnownEvent('$past')).toBeUndefined();
  await loadRoomStandaloneRoots(options);
  expect(getRoomStandaloneRoots(room)).toEqual([]);
  expect(subscriptions).toHaveBeenCalledOnce();
  revokeRoomCacheStoreWrites(sessionId, roomId);
  expect(onRevoke).not.toHaveBeenCalled();
});

it('merges a remote edit and drops held roots on tombstones or thread summaries', async () => {
  const { room, options, request, commit } = setup();
  const root = text('$root', 100);
  const threaded = text('$threaded', 90);
  await saveRoomEventsToCache(sessionId, roomId, [root], 'edge');
  let bodyBeforeTombstone: unknown;
  room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
  request
    .mockResolvedValueOnce({ start: 'edge', end: 'edit', chunk: [root, threaded] })
    .mockResolvedValueOnce({
      start: 'edit',
      end: 'tombstone',
      chunk: [{ ...root, unsigned: { 'm.relations': { 'm.replace': edit('$root', 'Edited') } } }],
    })
    .mockImplementationOnce(async () => {
      bodyBeforeTombstone = room.getKnownEvent('$root')?.getContent().body;
      return {
        start: 'tombstone',
        chunk: [
          tombstone(root),
          { ...threaded, unsigned: { 'm.relations': { 'm.thread': { count: 1 } } } },
        ],
      };
    });
  await loadRoomStandaloneRoots(options);
  expect(bodyBeforeTombstone).toBe('Edited');
  expect(getRoomStandaloneRoots(room)).toEqual([]);
  expect(getRoomStandaloneRootsStatus(room)).toBe('complete');

  commit();
  await loadRoomStandaloneRoots(options);
  expect(getRoomStandaloneRoots(room)).toEqual([]);
  expect(request).toHaveBeenCalledTimes(3);
});

it.each(['server tombstone', 'held root'] as const)(
  'preserves surviving replies when discovery maps a %s',
  async (mode) => {
    const { room, request, options } = setup();
    const rootId = '$redacted-root';
    const reply = {
      ...text('$reply', 130),
      content: {
        msgtype: 'm.text',
        body: 'surviving reply',
        'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
      },
    };
    const bundle = { count: 1, latest_event: reply };
    const original = text(rootId, 100);
    if (mode === 'held root') await saveRoomEventsToCache(sessionId, roomId, [original], 'edge');
    const removed = tombstone(original);
    const raw = {
      ...removed,
      unsigned: { ...removed.unsigned, 'm.relations': { 'm.thread': bundle } },
    };
    room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
    let before: MatrixEvent | undefined;
    request.mockImplementationOnce(async () => {
      before = room.getKnownEvent(rootId);
      if (mode === 'held root') expect(before?.isRedacted()).toBe(false);
      return { start: 'edge', chunk: [raw] };
    });
    await loadRoomStandaloneRoots(options);
    const held = room.getKnownEvent(rootId)!;
    if (mode === 'held root') expect(held).toBe(before);
    expect(held.isRedacted()).toBe(true);
    expect(held.getUnsigned()['m.relations']?.['m.thread']).toEqual(bundle);
    await persistRoomEventCacheSnapshot({ sessionId, room, events: [held] }).write;
    const saved = await loadCachedRoomEvent(sessionId, roomId, rootId);
    expect(saved?.unsigned?.['m.relations']?.['m.thread']).toEqual(bundle);
  }
);

it.each(['one page', 'automatic pages', 'manual pages'] as const)(
  'applies an unbundled edit found on %s without placing or caching it',
  async (paging) => {
    const { room, request, options } = setup();
    const root = { ...text('$question', 100), content: { msgtype: 'm.text', body: 'Monday' } };
    const replacement = edit(root.event_id, 'Tuesday');
    room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
    if (paging === 'one page')
      request.mockResolvedValueOnce({ start: 'edge', chunk: [replacement, root] });
    else
      request
        .mockResolvedValueOnce({ start: 'edge', end: 'older', chunk: [replacement] })
        .mockResolvedValueOnce({ start: 'older', chunk: [root] });
    if (paging === 'manual pages') {
      await loadRoomStandaloneRoots(options, true);
      expect(request).toHaveBeenCalledTimes(1);
      expect(getRoomStandaloneRootsStatus(room)).toBe('partial');
      expect(getRoomStandaloneRoots(room)).toEqual([]);
      await loadRoomStandaloneRoots(options, true);
      expect(request.mock.calls.map(([, from]) => from)).toEqual(['edge', 'older']);
    } else await loadRoomStandaloneRoots(options);
    const cards = withStandaloneThreadRoots([], room, [], getRoomStandaloneRoots(room), () => true);
    expect(cards.map(({ event }) => [event.getId(), event.getContent().body])).toEqual([
      [root.event_id, 'Tuesday'],
    ]);
    for (const id of [root.event_id, replacement.event_id]) {
      expect(room.findTimelineEventById(id)).toBeUndefined();
      expect(await loadCachedRoomEvent(sessionId, roomId, id)).toBeUndefined();
    }
    expect(room.getLiveTimeline().getEvents()).toEqual([]);
  }
);

it('reconciles edits and redactions in committed gap pages for a remote-only root', async () => {
  const { room, mx, options, request, commit } = setup();
  room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
  request.mockResolvedValueOnce({ start: 'edge', chunk: [text('$detached', 100)] });
  await loadRoomStandaloneRoots(options);
  const executor = createGapFillExecutor({
    mx,
    sessionId,
    scheduler: createBackfillScheduler({ mx }),
    canSavePage: async () => true,
    pageAllowance: () => 200,
    reservePage: () => ({ limit: 200, settle: () => undefined }),
    onRoomRecovered: (_roomId, events) => commit(events),
  });
  const roomRedaction = vi.fn();
  room.on(RoomEvent.Redaction, roomRedaction);
  const recover = (token: string, event: IEvent) => {
    request.mockResolvedValueOnce({ start: token, chunk: [event] });
    executor.enqueue({
      roomId,
      reason: 'limited-sync',
      markedAt: event.origin_server_ts,
      prevBatch: token,
    });
  };
  try {
    recover('edit-gap', edit('$detached', 'Recovered edit'));
    await waitFor(() =>
      expect(room.getKnownEvent('$detached')?.getContent().body).toBe('Recovered edit')
    );
    recover('redaction-gap', redaction('$detached'));
    await waitFor(() => expect(getRoomStandaloneRoots(room)).toEqual([]));
    expect(room.findEventById('$detached')?.isRedacted()).toBe(true);
    expect(room.getTimelineForEvent('$detached')).toBeNull();
    expect(roomRedaction).not.toHaveBeenCalled();
  } finally {
    executor.stop();
  }
});

it('re-reads updated cache rows and drops tombstones without dropping older scanned roots', async () => {
  const { room, request, wrapper, commit } = setup();
  const cached = text('$cached', 100);
  room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
  await saveRoomEventsToCache(sessionId, roomId, [cached], 'edge');
  request.mockResolvedValueOnce({ start: 'edge', chunk: [text('$older', 50)] });
  const { result } = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  await waitFor(() => expect(result.current.standaloneRoots).toHaveLength(2));
  await saveRoomEventsToCache(sessionId, roomId, [
    {
      ...cached,
      unsigned: { 'm.relations': { 'm.replace': edit('$cached', 'Revised cache body') } },
    },
  ]);
  act(() => commit([]));
  await waitFor(() =>
    expect(result.current.standaloneRoots[0]?.getContent().body).toBe('Revised cache body')
  );
  await saveRoomEventsToCache(sessionId, roomId, [
    { ...cached, content: {}, unsigned: { redacted_because: redaction('$cached') } },
  ]);
  act(() => commit([]));
  await waitFor(() =>
    expect(result.current.standaloneRoots.map((event) => event.getId())).toEqual(['$older'])
  );
});

it('reconciles SDK edits, detached redactions, and thread replies without a mounted reader', async () => {
  const { mx, room, request, options } = setup();
  const engine = startSyncEngine(mx, room);
  try {
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const target = text('$target', 100);
    const deleted = text('$deleted', 110);
    room.getLiveTimeline().setPaginationToken('live-edge', Direction.Backward);
    request.mockResolvedValueOnce({ start: 'live-edge', chunk: [target, deleted] });
    await loadRoomStandaloneRoots(options);
    expect(room.getTimelineForEvent('$deleted')).toBeNull();
    expect(room.findEventById('$deleted')).toBe(room.getKnownEvent('$deleted'));
    expect(room.getKnownEvent('$deleted')).toBeDefined();

    const roomRedaction = vi.fn();
    room.on(RoomEvent.Redaction, roomRedaction);
    const deliver = async (event: MatrixEvent) => {
      await room.addLiveEvents([event], { addToState: false });
      // SyncApi emits ClientEvent.Event after Room.addLiveEvents has routed the sync chunk.
      mx.emit(ClientEvent.Event, event);
    };
    const other = '@visitor:elsewhere.org';
    room.currentState.setStateEvents([
      new MatrixEvent({
        ...text('$member', 1),
        type: 'm.room.member',
        state_key: other,
        sender: other,
        content: { membership: 'join' },
      }),
      new MatrixEvent({
        ...text('$power', 2),
        type: 'm.room.power_levels',
        state_key: '',
        content: { redact: 50, users_default: 0 },
      }),
    ]);
    const unauthorized = new MatrixEvent(redaction('$deleted', other));
    await deliver(unauthorized);
    expect(unauthorized.getAssociatedId()).toBeUndefined();
    expect(room.getKnownEvent('$deleted')).toBeDefined();
    const pin = new MatrixEvent(structuredClone(deleted));
    const pinnedEntries = () => withStandaloneThreadRoots([], room, [pin], [], () => true);
    expect(pinnedEntries().map(({ event }) => event.getId())).toEqual(['$deleted']);
    await deliver(new MatrixEvent(redaction('$deleted')));
    expect(pin.isRedacted()).toBe(false);
    expect(pinnedEntries()).toEqual([]);
    expect(roomRedaction).toHaveBeenCalledOnce();
    expect(getRoomStandaloneRoots(room).map((event) => event.getId())).toEqual(['$target']);
    expect(room.getKnownEvent('$deleted')?.isRedacted()).toBe(true);

    vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(target);
    const content = { msgtype: 'm.text', body: 'Revised sample' };
    await deliver(
      new MatrixEvent({
        ...text('$edit', 125),
        content: {
          ...content,
          'm.new_content': content,
          'm.relates_to': { rel_type: 'm.replace', event_id: '$target' },
        },
      })
    );
    expect(room.getKnownEvent('$target')?.getContent().body).toBe('Revised sample');
    await deliver(
      new MatrixEvent({
        ...text('$reply', 130),
        content: { ...content, 'm.relates_to': { rel_type: 'm.thread', event_id: '$target' } },
      })
    );
    expect(room.getThread('$target')).toBeDefined();
    expect(getRoomStandaloneRoots(room)).toEqual([]);
  } finally {
    engine.stop();
  }
});

it('keeps a tombstone received by an empty catalog without spending the active root budget', async () => {
  const { room, options, request } = setup();
  const root = text('$deleted', 10);
  await saveRoomEventsToCache(sessionId, roomId, messages(MAX_STANDALONE_ROOTS - 1), 'edge');
  room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
  request
    .mockResolvedValueOnce({
      start: 'edge',
      end: 'last',
      chunk: [{ ...root, content: {}, unsigned: { redacted_because: redaction(root.event_id) } }],
    })
    .mockResolvedValueOnce({ start: 'last', chunk: [root, text('$undiscovered', 5)] });
  await loadRoomStandaloneRoots(options);
  expect(room.getKnownEvent(root.event_id)?.isRedacted()).toBe(true);
  expect(getRoomStandaloneRootsStatus(room)).toBe('complete');
  expect(getRoomStandaloneRoots(room)).toHaveLength(MAX_STANDALONE_ROOTS);
  expect(getRoomStandaloneRoots(room).at(-1)?.getId()).toBe('$undiscovered');
});

const replier = '@replier:example.org';

it('retains cached reply metadata for an answered room-scope root before threads load', async () => {
  const { room, options } = setup();
  const rootId = '$answered';
  const replyTs = 40;
  await saveRoomEventsToCache(sessionId, roomId, [text(rootId, 30)], null);
  await loadRoomStandaloneRoots(options);
  const roots = getRoomStandaloneRoots(room);
  expect(roots.map((root) => root.getId())).toEqual([rootId]);
  expect(roots[0]?.getUnsigned()['m.relations']?.['m.thread']).toBeUndefined();
  expect(room.getThread(rootId)).toBeNull();

  const record = buildStandaloneIndexRecord(rootId, roots, {
    room,
    cachedMetadata: {
      messageCountMap: new Map([[rootId, 1]]),
      latestReplyPreviewMap: new Map([[rootId, 'Cached reply']]),
      latestReplyTsMap: new Map([[rootId, replyTs]]),
      lastSenderIdMap: new Map([[rootId, replier]]),
      lastActivityTsMap: new Map([[rootId, replyTs]]),
      coverageMap: new Map(),
    },
    fallbackParticipantMap: new Map([[rootId, [replier]]]),
  });
  expect(record?.status).toMatchObject({ replyCount: 1, lastActivityTs: replyTs });
  expect(record?.presentation).toMatchObject({
    latestReplyPreviewText: 'Cached reply',
    latestReplyTs: replyTs,
    lastSenderId: replier,
    replyParticipantIds: [replier],
    participantIds: [replier, userId],
  });
});

it.each(['mounted', 'unmounted'])(
  'adopts a thread after last-reply redaction with Compact %s, including after a cache reread',
  async (compact) => {
    const { mx, room, request, wrapper, options, commit } = setup();
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const rootId = '$older';
    const reply = (id: string, ts: number, body = 'Sample reply') =>
      new MatrixEvent({
        ...text(id, ts),
        sender: replier,
        content: {
          msgtype: 'm.text',
          body,
          'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
        },
      });
    const lastReply = reply('$last-reply', 40);
    const root = {
      ...text(rootId, 30),
      unsigned: {
        'm.relations': {
          'm.thread': {
            count: 1,
            latest_event: lastReply.event,
            'io.mindroom.latest_reply': lastReply.event,
          },
        },
      },
    };
    await saveRoomEventsToCache(sessionId, roomId, [root], null);
    await updateRoomOfflineProgress(sessionId, roomId, { exhausted: true });
    vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(root);
    vi.spyOn(mx, 'getOrCreateFilter').mockResolvedValue('thread-filter');
    request.mockResolvedValueOnce({ start: '', chunk: [structuredClone(root)] });
    await room.fetchRoomThreads();
    request.mockClear();
    const thread = room.getThread(rootId)!;
    thread.addEvents([mx.getEventMapper()({ ...lastReply.event })], false);
    expect(thread.length).toBe(1);
    expect(room.findEventById('$last-reply')?.threadRootId).toBe(rootId);
    const onDelete = vi.fn();
    room.on(ThreadEvent.Delete, onDelete);
    const mountCompact = () =>
      renderHook(
        () => ({
          ...useRoomStandaloneRoots(room, true),
          cachedMetadata: useThreadOverviewCachedMetadata(room),
        }),
        { wrapper }
      );
    const first = mountCompact();
    await waitFor(() => expect(first.result.current.settled).toBe(true));
    expect(first.result.current.standaloneRoots).toEqual([]);
    expect(room.getUnfilteredTimelineSet().findEventById(rootId)).toBeUndefined();
    const before = thread.rootEvent?.getUnsigned()['m.relations'];
    expect(before?.['m.thread']).toBeDefined();
    act(() =>
      first.result.current.cachedMetadata.applyUpdate({
        rootId,
        nextReplyPreviewText: 'Sample reply',
        nextReplyTs: lastReply.getTs(),
        nextActivityTs: lastReply.getTs(),
        nextLastSenderId: replier,
        nextMessageCount: 1,
      })
    );
    if (compact === 'unmounted') first.unmount();

    const redactLastReply = redaction('$last-reply', replier);
    await act(async () => {
      await room.addLiveEvents([new MatrixEvent(redactLastReply)], { addToState: false });
    });
    expect(onDelete.mock.calls[0]?.[0]).toBe(thread);
    expect(room.getThread(rootId)).toBeNull();
    expect(before?.['m.thread']).toBeDefined();
    expect(thread.rootEvent?.getUnsigned()['m.relations']?.['m.thread']).toBeUndefined();
    const { result } = compact === 'unmounted' ? mountCompact() : first;
    const checkRecord = () => {
      const { cachedMetadata, standaloneRoots } = result.current;
      expect(standaloneRoots).toEqual([thread.rootEvent]);
      expect(cachedMetadata.latestReplyPreviewMap.get(rootId)).toBe('Sample reply');
      const record = buildStandaloneIndexRecord(rootId, standaloneRoots, {
        room,
        fallbackReplyCountMap: new Map([[rootId, 1]]),
        cachedMetadata,
        fallbackParticipantMap: new Map([[rootId, [replier]]]),
      });
      expect(record?.status).toMatchObject({
        isKnownThreadRoot: true,
        replyCount: 0,
        lastActivityTs: root.origin_server_ts,
      });
      expect(record?.presentation.messageCount).toBe(0);
      expect(record?.presentation.latestReplyPreviewText).toBeUndefined();
      expect(record?.presentation.latestReplyTs).toBeUndefined();
      expect(record?.presentation.lastSenderId).not.toBe(replier);
      expect(record?.presentation.participantIds).not.toContain(replier);
      expect(record?.presentation.peopleIds).not.toContain(replier);
    };
    await waitFor(checkRecord);

    await saveRoomEventsToCache(sessionId, roomId, [redactLastReply]);
    expect(
      (await loadCachedRoomEvent(sessionId, roomId, rootId))?.unsigned?.['m.relations']?.[
        'm.thread'
      ]?.count
    ).toBe(0);
    await act(async () => {
      commit();
      await loadRoomStandaloneRoots(options);
    });
    await waitFor(checkRecord);
    expect(request).not.toHaveBeenCalled();

    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
    await act(async () => {
      await openThread(room, mx, rootId);
    });
    expect(room.getThread(rootId)?.length).toBe(0);
    expect(room.getThread(rootId)?.replyToEvent).toBeFalsy();
    checkRecord();

    await act(async () => {
      await room.addLiveEvents([reply('$new-reply', 150, 'New reply')], { addToState: false });
    });
    await waitFor(() => expect(room.getThread(rootId)?.length).toBeGreaterThan(0));
    await waitFor(() => expect(result.current.standaloneRoots).toEqual([]));
    const answered = buildThreadRecord({ room, threadRootId: rootId });
    expect(answered.status.replyCount).toBe(1);
    expect(answered.presentation.latestReplyPreviewText).toBe('New reply');
  }
);

it('discards a stranded preview from a zero-count cached thread bundle on cold load', async () => {
  const { room, request, options } = setup();
  const rootId = '$older';
  const stale = text('$deleted-reply', 40);
  stale.content = {
    msgtype: 'm.text',
    body: 'Deleted preview',
    'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
  };
  await saveRoomEventsToCache(
    sessionId,
    roomId,
    [
      {
        ...text(rootId, 30),
        unsigned: {
          'm.relations': { 'm.thread': { count: 0, 'io.mindroom.latest_reply': stale } },
        },
      },
    ],
    null
  );
  await loadRoomStandaloneRoots(options);
  const root = room.getKnownEvent(rootId);
  expect(root?.getId()).toBe(rootId);
  expect(root?.getUnsigned()['m.relations']?.['m.thread']).toBeUndefined();
  const record = buildThreadRecord({ room, threadRootId: rootId, threadRootEvent: root! });
  expect(record.presentation.messageCount).toBe(0);
  expect(record.presentation.latestReplyPreviewText ?? '').not.toContain('Deleted preview');
  expect(request).not.toHaveBeenCalled();
});

it('retains a deferred edit when the last reader aborts during decryption', async () => {
  const { mx, room, request, options } = setup();
  const controller = new AbortController();
  const original = text('$older', 100);
  const replacement = edit(original.event_id, 'Edited before discovery');
  const ciphertext = {
    ...replacement,
    type: 'm.room.encrypted',
    content: { ciphertext: 'sample', 'm.relates_to': replacement.content['m.relates_to'] },
  };
  const started = deferred<void>();
  const resume = deferred<void>();
  const decrypt = async (event: MatrixEvent) => {
    event['setClearData']({ clearEvent: { type: replacement.type, content: replacement.content } });
  };
  vi.spyOn(mx, 'decryptEventIfNeeded')
    .mockImplementationOnce(async (event) => {
      started.resolve();
      await resume.promise;
      await decrypt(event);
    })
    .mockImplementation(decrypt);
  room.getLiveTimeline().setPaginationToken('edits', Direction.Backward);
  request
    .mockResolvedValueOnce({ start: 'edits', end: 'target', chunk: [ciphertext] })
    .mockResolvedValue({ start: 'target', chunk: [original] });
  const scan = loadRoomStandaloneRoots({ ...options, signal: controller.signal });
  await started.promise;
  controller.abort();
  resume.resolve();
  await scan;
  expect(room.getKnownEvent(original.event_id)?.getContent().body).toBe(original.content.body);
  await loadRoomStandaloneRoots(options);
  expect(request.mock.calls.map(([, from]) => from)).toEqual(['edits', 'target', 'target']);
  await waitFor(() =>
    expect(room.getKnownEvent(original.event_id)?.getContent().body).toBe('Edited before discovery')
  );
});

it('drops a deferred edit once its target is observed to be a thread reply', async () => {
  const { mx, room, request, options } = setup();
  const target = text('$reply', 100);
  const replacement = edit(target.event_id, 'Reply edit');
  const encryptedEdit = {
    ...replacement,
    type: 'm.room.encrypted',
    content: { ciphertext: 'sample', 'm.relates_to': replacement.content['m.relates_to'] },
  };
  const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded').mockResolvedValue(undefined);
  room.getLiveTimeline().setPaginationToken('edits', Direction.Backward);
  request
    .mockResolvedValueOnce({ start: 'edits', end: 'reply', chunk: [encryptedEdit] })
    .mockResolvedValueOnce({
      start: 'reply',
      end: 'stale',
      chunk: [
        {
          ...target,
          content: {
            ...target.content,
            'm.relates_to': { rel_type: 'm.thread', event_id: '$other-root' },
          },
        },
      ],
    })
    // An inconsistent duplicate must not pull a previously rejected target's edit into the catalog.
    .mockResolvedValueOnce({ start: 'stale', chunk: [target] });
  await loadRoomStandaloneRoots(options);
  expect(getRoomStandaloneRoots(room).map((event) => event.getId())).toEqual([target.event_id]);
  expect(decrypt).not.toHaveBeenCalled();
});
