// @vitest-environment jsdom
import { act, render, renderHook } from '@testing-library/react';
import { Direction, MatrixEvent, MatrixEventEvent, type IEvent } from 'matrix-js-sdk';
import { useMemo } from 'react';
import { expect, it, vi } from 'vitest';
import { saveRoomEventsToCache } from '../../event-store/cache/db';
import { updateRoomOfflineProgress } from '../../event-store/cache/db/cacheStoreMeta';
import { loadLatestCachedRoomEvents } from '../../event-store/cache/eventRepository';
import {
  getRoomStandaloneRoots,
  getRoomStandaloneRootsStatus,
  loadRoomStandaloneRoots,
} from '../../event-store/threads/roomStandaloneRoots';
import { isRenderableEvent } from '../../event-store/timeline/roomTimelineEvents';
import {
  buildThreadRecordMap,
  createThreadRecordChanges,
  type ThreadRecordChanges,
} from '../../event-store/threads/threadRecord';
import { createDefaultRoomThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import { filterThreadRecordRootIds } from '../../event-store/threads/threadRecordOverview';
import { buildPerTagStateKey, RESOLVED_TAG } from '../../event-store/threads/threadTags';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { setThreadResolved } from '../tags/useMutateThreadTags';
import { useRoomThreadResolutionMap } from '../tags/useRoomThreadTags';
import { CompactRoomView } from './CompactRoomView';
import { useRoomStandaloneRoots } from './useRoomStandaloneRoots';
import { buildThreadRootEventMap, withStandaloneThreadRoots } from './useThreadIndex';
import {
  messages,
  pendingMessages,
  openThread,
  standaloneRootData,
  roomId,
  sessionId,
  setup,
  startSyncEngine,
  text,
  userId,
  waitFor,
} from './useRoomStandaloneRoots.test.shared';

it('discovers 614 resolved roots and one older open root from IDB with no network or remount scan', async () => {
  const { mx, room, request, wrapper } = setup();
  const now = Date.now();
  const roots = Array.from({ length: 615 }, (_, i) => text(`$question${i}`, now - i));
  const tags = roots.slice(0, -1).map((root, i): IEvent => ({
    ...text(`$tag${i}`, root.origin_server_ts + 1),
    type: 'com.mindroom.thread.tags',
    state_key: root.event_id,
    content: { tags: { resolved: { set_by: userId, set_at: '2026-01-01T00:00:00Z' } } },
  }));
  room.currentState.setStateEvents(tags.map((tag) => new MatrixEvent(tag)));
  room
    .getLiveTimeline()
    .getEvents()
    .push(...roots.slice(0, 40).map((root) => new MatrixEvent(root)));
  await saveRoomEventsToCache(sessionId, roomId, [...roots, ...tags], null);
  const cursor = vi.spyOn(IDBIndex.prototype, 'openCursor');
  const first = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  await waitFor(() => expect(first.result.current.settled).toBe(true));
  expect(first.result.current.standaloneRoots).toHaveLength(615);
  expect(first.result.current.hasMore).toBe(false);
  first.unmount();
  const scans = cursor.mock.calls.length;
  const second = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  expect(second.result.current.standaloneRoots).toHaveLength(615);

  const memory = { current: new Map() };
  function Compact() {
    const { standaloneRoots } = useRoomStandaloneRoots(room, true);
    const threadResolutionMap = useRoomThreadResolutionMap(room);
    const { ids, records } = useMemo(() => {
      const entries = withStandaloneThreadRoots([], room, [], standaloneRoots, () => true);
      const data = standaloneRootData(room, entries);
      const records = buildThreadRecordMap({
        room,
        threadRootIds: data.ids,
        threadRootEventMap: buildThreadRootEventMap(entries, data.indexMap),
        threadResolutionMap,
        currentUserId: userId,
      });
      return { ids: data.ids, records };
    }, [standaloneRoots, threadResolutionMap]);
    return (
      <CompactRoomView
        room={room}
        threadRootIds={ids}
        threadRecordMap={records}
        compactRoomScrollStateRef={memory}
        onThreadClick={vi.fn()}
        sectionsNow={now}
        columnsMode
      />
    );
  }
  const { container } = render(
    <MatrixClientProvider value={mx}>
      <Compact />
    </MatrixClientProvider>,
    { wrapper }
  );
  const count = (id: string) =>
    container.querySelector(`[data-workflow-count="${id}"]`)?.lastElementChild?.textContent;
  const openColumn = () => container.querySelector('[data-compact-column="needsYou"]');
  expect(count('done')).toBe('614');
  expect(count('needsYou')).toBe('1');
  expect(openColumn()?.querySelector('[data-thread-root-id="$question614"]')).toBeInstanceOf(
    HTMLElement
  );

  const tag = tags[40]!;
  const rootId = tag.state_key!;
  const stateKey = buildPerTagStateKey(rootId, RESOLVED_TAG);
  const send = vi.spyOn(mx, 'sendStateEvent').mockResolvedValue({ event_id: '$unresolved' });
  expect(room.getTimelineForEvent(rootId)).toBeNull();
  expect(room.findEventById(rootId)?.getId()).toBe(rootId);
  await act(async () => {
    await setThreadResolved(mx, room, rootId, false);
    room.currentState.setStateEvents([
      new MatrixEvent({ ...tag, event_id: '$unresolved', state_key: stateKey, content: {} }),
    ]);
  });
  expect(send).toHaveBeenCalledWith(roomId, tag.type, {}, stateKey);
  await waitFor(() => expect(count('done')).toBe('613'));
  expect(count('needsYou')).toBe('2');
  expect(openColumn()?.querySelector('[data-thread-root-id="$question40"]')).toBeInstanceOf(
    HTMLElement
  );
  expect(cursor).toHaveBeenCalledTimes(scans);
  expect(request).not.toHaveBeenCalled();
});

it('decrypts only wire candidates and keeps plaintext out of the room cache', async () => {
  const { mx, room, options, request } = setup();
  const encrypted = (id: string, ts: number) => ({
    ...text(id, ts),
    type: 'm.room.encrypted',
    content: { ciphertext: id },
  });
  await saveRoomEventsToCache(
    sessionId,
    roomId,
    [encrypted('$encrypted', 100), encrypted('$hidden-reply', 110)],
    null
  );
  const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
    event['setClearData']({
      clearEvent: {
        type: 'm.room.message',
        content: {
          msgtype: 'm.text',
          body: 'Clear sample',
          ...(event.getId() === '$hidden-reply' && {
            'm.relates_to': { rel_type: 'm.thread', event_id: '$encrypted' },
          }),
        },
      },
    });
  });
  await loadRoomStandaloneRoots(options);
  expect(decrypt).toHaveBeenCalledTimes(2);
  expect(getRoomStandaloneRoots(room).map((event) => event.getContent().body)).toEqual([
    'Clear sample',
  ]);
  expect(JSON.stringify(await loadLatestCachedRoomEvents(sessionId, roomId, 10))).not.toContain(
    'Clear sample'
  );
  expect(request).not.toHaveBeenCalled();
});

it('keeps an encrypted reference in the catalog but renders it only after visible decryption', async () => {
  const { mx, room, request, wrapper } = setup();
  const engine = startSyncEngine(mx, room);
  try {
    const encrypted = {
      ...text('$late', 100),
      type: 'm.room.encrypted',
      content: {
        ciphertext: 'sample',
        'm.relates_to': { rel_type: 'm.reference', event_id: '$canvas' },
      },
    };
    await saveRoomEventsToCache(sessionId, roomId, [encrypted], null);
    vi.spyOn(mx, 'decryptEventIfNeeded').mockResolvedValue(undefined);
    const { result } = renderHook(
      () => {
        const { standaloneRoots } = useRoomStandaloneRoots(room, true);
        const roomSurfaceEntries = withStandaloneThreadRoots(
          [],
          room,
          [],
          standaloneRoots,
          (event) => isRenderableEvent(event, room, undefined, new Set(), false, false, false)
        );
        return {
          standaloneRoots,
          cards: standaloneRootData(room, roomSurfaceEntries).ids,
        };
      },
      { wrapper }
    );
    await waitFor(() => expect(result.current.standaloneRoots).toHaveLength(1));
    expect(result.current.standaloneRoots[0]?.getType()).toBe('m.room.encrypted');
    expect(result.current.cards).toEqual([]);
    act(() => {
      const candidate = result.current.standaloneRoots[0]!;
      candidate['setClearData']({
        clearEvent: {
          type: 'm.room.message',
          content: { msgtype: 'm.text', body: 'Visible reference' },
        },
      });
      mx.emit(MatrixEventEvent.Decrypted, candidate);
    });
    await waitFor(() => expect(result.current.cards).toEqual(['$late']));
    expect(request).not.toHaveBeenCalled();
  } finally {
    engine.stop();
  }
});

it('keeps the displaced oldest root when a complete cache refresh truncates', async () => {
  const { room, request, commit, wrapper } = setup();
  await saveRoomEventsToCache(sessionId, roomId, messages(2_000), null);
  await updateRoomOfflineProgress(sessionId, roomId, { exhausted: true });
  const { result } = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  await waitFor(() => expect(getRoomStandaloneRootsStatus(room)).toBe('complete'));
  const oldest = getRoomStandaloneRoots(room).at(-1);
  expect(oldest?.getId()).toBe('$question1999');
  await saveRoomEventsToCache(sessionId, roomId, [text('$newest', 31_000)]);
  act(() => commit([]));
  await waitFor(() => expect(result.current.hasMore).toBe(true));
  expect(getRoomStandaloneRoots(room)).toHaveLength(2_001);
  expect(getRoomStandaloneRoots(room)[0]?.getId()).toBe('$newest');
  expect(getRoomStandaloneRoots(room).at(-1)).toBe(oldest);
  expect(getRoomStandaloneRootsStatus(room)).toBe('partial');
  await act(async () => result.current.loadMore());
  expect(getRoomStandaloneRootsStatus(room)).toBe('complete');
  expect(getRoomStandaloneRoots(room)).toHaveLength(2_001);
  expect(request).not.toHaveBeenCalled();
});

it('caps auto discovery, then preserves newer record identity when the next older page arrives', async () => {
  const { options, request, room, commit } = setup();
  room.getLiveTimeline().setPaginationToken('0', Direction.Backward);
  request.mockImplementation(async (_roomId, from) => {
    const page = Number(from ?? 0);
    return {
      start: String(page),
      end: String(page + 1),
      chunk: messages(page < 10 ? 200 : 5, page * 200),
    };
  });
  await loadRoomStandaloneRoots(options);
  expect(request).toHaveBeenCalledTimes(10);
  expect(getRoomStandaloneRootsStatus(room)).toBe('partial');
  const changes: ThreadRecordChanges = createThreadRecordChanges();
  const records = (previous?: ReturnType<typeof buildThreadRecordMap>) => {
    const entries = withStandaloneThreadRoots(
      [],
      room,
      [],
      getRoomStandaloneRoots(room),
      () => true
    );
    const data = standaloneRootData(room, entries);
    return buildThreadRecordMap({
      room,
      threadRootIds: data.ids,
      absoluteIndexMap: data.indexMap,
      threadRootEventMap: buildThreadRootEventMap(entries, data.indexMap),
      reuse: { previous, changes },
    });
  };
  const first = records();
  // A cache-only recovery must not replace the partial filtered cursor with the offline cursor.
  await updateRoomOfflineProgress(sessionId, roomId, { nextToken: 'offline-cursor' });
  commit([]);
  const pending = pendingMessages();
  request.mockReturnValueOnce(pending.promise);
  const loadingMore = loadRoomStandaloneRoots(options, true);
  await waitFor(() => expect(request.mock.lastCall?.[1]).toBe('10'));
  expect(getRoomStandaloneRootsStatus(room)).toBe('partial');
  pending.resolve({ start: '10', chunk: messages(5, 2_000) });
  await loadingMore;
  expect(getRoomStandaloneRootsStatus(room)).toBe('complete');
  const next = records(first);
  expect(next.size).toBe(2_005);
  expect(first.get('$question0')?.absoluteIndex).toBe(-1);
  expect(next.get('$question0')).toBe(first.get('$question0'));
});

it('opens the same detached zero-reply root twice offline, but reports missing known replies', async () => {
  const { mx, room, request, options } = setup();
  await saveRoomEventsToCache(sessionId, roomId, [text('$detached', 100)], null);
  await loadRoomStandaloneRoots(options);
  const context = vi.spyOn(mx, 'getEventTimeline').mockRejectedValue(new Error('offline'));
  vi.spyOn(mx, 'paginateEventTimeline').mockRejectedValue(new Error('offline'));
  vi.spyOn(mx, 'fetchRelations').mockRejectedValue(new Error('offline'));
  vi.spyOn(mx, 'fetchRoomEvent').mockRejectedValue(new Error('offline'));
  const threadId = '$detached';
  const onBootstrap = vi.fn();
  const open = () => openThread(room, mx, threadId, onBootstrap);
  expect(room.getTimelineForEvent(threadId)).toBeNull();
  expect(room.findEventById(threadId)?.getId()).toBe(threadId);
  expect(room.getThread(threadId)).toBeNull();
  await open();
  const thread = room.getThread(threadId)!;
  expect(thread.rootEvent?.getContent().body).toBe('Sample question');
  expect(thread.length).toBe(0);
  expect(onBootstrap).toHaveBeenCalledWith({ kind: 'root-ready' });
  expect(onBootstrap).not.toHaveBeenCalledWith({ kind: 'load-error' });

  onBootstrap.mockClear();
  await open();
  expect(room.getThread(threadId)).toBe(thread);
  expect(onBootstrap).toHaveBeenCalledWith({ kind: 'root-ready' });
  expect(onBootstrap).not.toHaveBeenCalledWith({ kind: 'load-error' });

  // The SDK knows there are replies, but none of their events are loaded.
  vi.spyOn(thread, 'length', 'get').mockReturnValue(1);
  onBootstrap.mockClear();
  await open();
  expect(onBootstrap).toHaveBeenCalledExactlyOnceWith({ kind: 'load-error' });
  expect(context).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

it('keeps an old detached root in Today after a recent edit', async () => {
  const { room, request, options } = setup();
  const now = Date.parse('2026-01-04T18:00:00Z');
  const editedAt = Date.parse('2026-01-04T12:00:00Z');
  const root = text('$older', Date.parse('2026-01-01T12:00:00Z'));
  const editContent = { msgtype: 'm.text', body: 'Updated plan' };
  const edit = {
    ...text('$updated', editedAt),
    content: {
      ...editContent,
      'm.new_content': editContent,
      'm.relates_to': { rel_type: 'm.replace', event_id: root.event_id },
    },
  };
  room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
  request.mockResolvedValueOnce({
    start: 'edge',
    chunk: [{ ...root, unsigned: { 'm.relations': { 'm.replace': edit } } }],
  });
  await loadRoomStandaloneRoots(options);
  const [detached] = getRoomStandaloneRoots(room);
  expect(detached?.getId()).toBe(root.event_id);
  expect(room.getTimelineForEvent(root.event_id)).toBeNull();
  expect(room.findEventById(root.event_id)?.getId()).toBe(root.event_id);
  const ids = [root.event_id];
  const records = buildThreadRecordMap({
    room,
    threadRootIds: ids,
    threadRootEventMap: new Map([[root.event_id, detached!]]),
  });
  const filters = {
    ...createDefaultRoomThreadFilterState('compact'),
    time: { kind: 'within', days: 1 } as const,
  };
  expect(records.get(root.event_id)?.status.lastActivityTs).toBe(editedAt);
  expect(filterThreadRecordRootIds(ids, filters, records, now)).toEqual(ids);
});
