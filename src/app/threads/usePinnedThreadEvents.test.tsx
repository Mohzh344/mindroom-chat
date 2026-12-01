// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import {
  ClientEvent,
  MatrixError,
  MatrixEvent,
  RoomEvent,
  SyncState,
  type IEvent,
  type Room,
} from 'matrix-js-sdk';
import { beforeAll, expect, it, vi } from 'vitest';
import {
  deleteCacheStoreDb,
  deleteRoomEventsFromCache,
  loadCachedRoomEvent,
  saveRoomEventsToCache,
} from '../event-store/cache/db';
import { revokeRoomCacheStoreWrites } from '../event-store/cache/db/cacheStoreDb';
import { updateRoomOfflineProgress } from '../event-store/cache/db/cacheStoreMeta';
import { useRoomEvent } from '../event-store/cache/useRoomEvent';
import type { SyncEngine } from '../event-store/engine/types';
import { SyncEngineProvider } from '../event-store/engine/engineContext';
import { useThreadForks } from './fork/useThreadForks';
import { MAX_STANDALONE_ROOTS } from '../event-store/cache/db/cacheStoreStandaloneRoots';
import {
  getRoomStandaloneRoots,
  getRoomStandaloneRootsStatus,
  loadRoomStandaloneRoots,
} from '../event-store/threads/roomStandaloneRoots';
import { getAppliedEdit, installEventContentGuard } from '../matrix/protocol/untrustedContent';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import {
  deferred,
  edit,
  messages,
  redaction,
  roomId,
  sessionId,
  setup,
  startSyncEngine,
  text,
  tombstone,
  waitFor,
} from './overview/useRoomStandaloneRoots.test.shared';
import { usePinnedThreadEvents } from './usePinnedThreadEvents';

beforeAll(installEventContentGuard);
const root = text('$pin', 100);
const pinEdit = (id: string, ts: number, body: string) => edit(root.event_id, body, { id, ts });
const withEdit = (replacement: Partial<IEvent>): IEvent => ({
  ...root,
  unsigned: { 'm.relations': { 'm.replace': replacement } },
});
const cached = withEdit(pinEdit('$cached-edit', 130, 'Cached edit'));
const forward = withEdit(pinEdit('$forward-edit', 150, 'Fresh edit'));

const setPins = (room: Room, pinned: string[]) => {
  room.currentState.setStateEvents([
    new MatrixEvent({
      ...text(pinned.length ? '$pin-state' : '$unpin-state', pinned.length ? 140 : 160),
      type: 'm.room.pinned_events',
      state_key: '',
      content: { pinned },
    }),
  ]);
};

const mount = ({ mx, room, wrapper: Wrapper }: ReturnType<typeof setup>, engine?: SyncEngine) => {
  setPins(room, [root.event_id]);
  const { promise, resolve, reject } = deferred<IEvent>();
  const fetch = vi.spyOn(mx, 'fetchRoomEvent').mockReturnValue(promise);
  const view = renderHook(() => usePinnedThreadEvents(room, true), {
    wrapper: ({ children }) => (
      <MatrixClientProvider value={mx}>
        {engine ? (
          <SyncEngineProvider engine={engine}>{children}</SyncEngineProvider>
        ) : (
          <Wrapper>{children}</Wrapper>
        )}
      </MatrixClientProvider>
    ),
  });
  return {
    read: () => view.result.current[0],
    swap: (next: SyncEngine) => {
      engine = next;
      view.rerender();
    },
    unmount: view.unmount,
    fail: (error: MatrixError) => act(async () => reject(error)),
    known: () => room.getKnownEvent(root.event_id),
    fetch,
    finish: (raw: IEvent) => act(async () => resolve(structuredClone(raw))),
  };
};

it('does one /event lookup on a cold miss and adopts it without writing room history', async () => {
  const f = setup();
  const pins = mount(f);
  await waitFor(() => expect(pins.fetch).toHaveBeenCalledWith(roomId, root.event_id));
  await pins.finish(forward);
  expect(pins.fetch).toHaveBeenCalledOnce();
  expect(pins.read()?.getContent().body).toBe('Fresh edit');
  expect(pins.read()).toBe(pins.known());
  expect(f.room.getTimelineForEvent(root.event_id)).toBeNull();
  expect(await loadCachedRoomEvent(sessionId, roomId, root.event_id)).toBeUndefined();
});

it.each([
  ['M_UNKNOWN', 503, true],
  ['M_NOT_FOUND', 404, false],
  ['M_FORBIDDEN', 403, false],
] as const)(
  'retries only transient lookup failures (%s) without a sync transition',
  async (errcode, status, retries) => {
    const f = setup();
    const pins = mount(f);
    await waitFor(() => expect(pins.fetch).toHaveBeenCalledOnce());
    pins.fetch.mockResolvedValue(forward);
    vi.useFakeTimers();
    try {
      await pins.fail(new MatrixError({ errcode }, status));
      await act(async () => vi.advanceTimersByTimeAsync(15_000));
      expect(pins.fetch).toHaveBeenCalledTimes(retries ? 2 : 1);
      expect(pins.read()?.getContent().body).toBe(retries ? 'Fresh edit' : undefined);
    } finally {
      vi.useRealTimers();
    }
  }
);

it('cancels the pending retry when the pin reader unmounts', async () => {
  const f = setup();
  const pins = mount(f);
  await waitFor(() => expect(pins.fetch).toHaveBeenCalledOnce());
  vi.useFakeTimers();
  try {
    await pins.fail(new MatrixError({ errcode: 'M_UNKNOWN' }, 503));
    pins.unmount();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(pins.fetch).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('paints an offline cache seed in Room and revalidates it once when sync resumes', async () => {
  const f = setup();
  await saveRoomEventsToCache(sessionId, roomId, [cached], null);
  const pins = mount(f);
  pins.fetch.mockRejectedValueOnce(new Error('Offline'));
  await waitFor(() => expect(pins.read()?.getContent().body).toBe('Cached edit'));
  const held = pins.known();
  expect(pins.read()).toBe(held);
  act(() => {
    f.mx.emit(ClientEvent.Sync, SyncState.Prepared, SyncState.Error);
    f.mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Prepared);
    f.mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing);
  });
  await pins.finish(forward);
  expect(pins.fetch).toHaveBeenCalledTimes(2);
  expect(pins.read()).toBe(held);
  expect(pins.read()?.getContent().body).toBe('Fresh edit');
  expect(await loadCachedRoomEvent(sessionId, roomId, root.event_id)).toEqual(cached);
});

it('repaints an open pin preview when a reconnect redacts its held root', async () => {
  const f = setup();
  await saveRoomEventsToCache(sessionId, roomId, [root], null);
  const pins = mount(f);
  await waitFor(() => expect(pins.fetch).toHaveBeenCalledOnce());
  await pins.finish(root);
  const held = pins.known()!;
  const queryClient = new QueryClient();
  // Render independently of the pin loader. Read scalars during render, not a mutable event later.
  const preview = renderHook(
    () => {
      const event = useRoomEvent(f.room, root.event_id);
      return { isRedacted: event?.isRedacted(), body: event?.getContent().body };
    },
    {
      wrapper: ({ children }) => (
        <MatrixClientProvider value={f.mx}>
          <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        </MatrixClientProvider>
      ),
    }
  );
  try {
    expect(preview.result.current).toEqual({ isRedacted: false, body: root.content.body });

    // The SDK emits BeforeRedaction for optimistic deletes too. Undoing one must restore the row.
    const pending = new MatrixEvent(redaction(root.event_id));
    await act(async () => held.markLocallyRedacted(pending));
    expect(preview.result.current.isRedacted).toBe(true);
    act(() => {
      held.unmarkLocallyRedacted();
      f.room.emit(RoomEvent.RedactionCancelled, pending, f.room);
    });
    expect(preview.result.current).toEqual({ isRedacted: false, body: root.content.body });

    pins.fetch.mockResolvedValue(tombstone(root));
    await act(async () => f.mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Error));
    expect(pins.known()).toBe(held);
    expect(preview.result.current).toEqual({ isRedacted: true, body: undefined });
  } finally {
    preview.unmount();
    queryClient.clear();
  }
});

it('merges /event into the copy discovered by the scanner while it was in flight', async () => {
  const f = setup();
  const pins = mount(f);
  await waitFor(() => expect(pins.fetch).toHaveBeenCalledOnce());
  await saveRoomEventsToCache(sessionId, roomId, [cached], null);
  await act(async () => loadRoomStandaloneRoots(f.options));
  const discovered = pins.known();
  expect(pins.read()).toBe(discovered);
  expect(discovered?.getContent().body).toBe('Cached edit');
  await pins.finish(forward);
  expect(pins.read()).toBe(discovered);
  expect(pins.read()?.getContent().body).toBe('Fresh edit');
});

it('does not show a stale bundled edit redacted while a cached pin revalidates', async () => {
  const f = setup();
  await saveRoomEventsToCache(sessionId, roomId, [root], null);
  const pins = mount(f);
  await waitFor(() => expect(pins.fetch).toHaveBeenCalledOnce());
  const held = pins.read();
  expect(held?.getContent().body).toBe(root.content.body);
  await act(async () =>
    f.room.addLiveEvents([new MatrixEvent(redaction('$forward-edit'))], { addToState: false })
  );
  await pins.finish(forward);
  expect(pins.read()).toBe(held);
  expect(pins.read()?.getContent().body).toBe(root.content.body);
  expect(f.room.redactedBundledEdits.has('$forward-edit')).toBe(true);
});

it('drops a redacted timeline edit bundled without room_id on a cold pin lookup', async () => {
  const f = setup();
  const rawEdit = pinEdit('$withdrawn', 120, 'Withdrawn edit');
  const liveEdit = new MatrixEvent(structuredClone(rawEdit));
  await f.room.addLiveEvents([liveEdit], { addToState: false });
  await f.room.addLiveEvents([new MatrixEvent(redaction(rawEdit.event_id))], { addToState: false });
  expect(f.room.getUnfilteredTimelineSet().findEventById(rawEdit.event_id)).toBe(liveEdit);
  expect(liveEdit.isRedacted()).toBe(true);
  expect(f.room.findEventById(root.event_id)).toBeUndefined();

  const { room_id: _roomId, ...bundledEdit } = rawEdit;
  const pins = mount(f);
  await waitFor(() => expect(pins.fetch).toHaveBeenCalledOnce());
  await pins.finish(withEdit(bundledEdit));
  expect(pins.read()).toBe(pins.known());
  expect(pins.read()?.getContent().body).toBe(root.content.body);
  expect(getAppliedEdit(pins.known()!)).toBeNull();
});

it('clears a held pin edit when /event returns its redacted bundle', async () => {
  const f = setup();
  const rawEdit = pinEdit('$withdrawn', 120, 'Withdrawn edit');
  await saveRoomEventsToCache(sessionId, roomId, [withEdit(rawEdit)], null);
  const pins = mount(f);
  await waitFor(() => expect(pins.fetch).toHaveBeenCalledOnce());
  const held = pins.read();
  expect(held?.getContent().body).toBe('Withdrawn edit');

  await pins.finish(withEdit(tombstone(rawEdit)));
  expect(pins.read()).toBe(held);
  expect(pins.read()?.getContent().body).toBe(root.content.body);
});

it('renders the timeline instance if the pin is placed before /event settles', async () => {
  const f = setup();
  const pins = mount(f);
  await waitFor(() => expect(pins.fetch).toHaveBeenCalledOnce());
  const live = new MatrixEvent({ ...root, content: { msgtype: 'm.text', body: 'Live copy' } });
  await act(async () => f.room.addLiveEvents([live], { addToState: false }));
  await pins.finish(forward);
  expect(pins.read()).toBe(live);
  expect(pins.read()?.getContent().body).toBe('Live copy');
  expect(pins.known()).toBeUndefined();
});

it.each(['edit', 'redaction'] as const)(
  'catches up a live %s that arrives before the detached root is known',
  async (kind) => {
    const f = setup();
    const pins = mount(f);
    await waitFor(() => expect(pins.fetch).toHaveBeenCalledOnce());
    await act(async () =>
      f.room.addLiveEvents(
        [
          new MatrixEvent(
            kind === 'edit' ? pinEdit('$live-edit', 170, 'Live edit') : redaction(root.event_id)
          ),
        ],
        { addToState: false }
      )
    );
    await pins.finish(root); // An event response need not bundle edits or know the redaction yet.
    expect(pins.read()?.getContent().body).toBe(kind === 'edit' ? 'Live edit' : undefined);
    expect(pins.known()?.isRedacted()).toBe(kind === 'redaction');
  }
);

const encrypted = (raw: IEvent): IEvent => ({
  ...raw,
  type: 'm.room.encrypted',
  content: {
    algorithm: 'm.megolm.v1.aes-sha2',
    ciphertext: 'pending',
    ...(raw.content['m.relates_to'] ? { 'm.relates_to': raw.content['m.relates_to'] } : {}),
  },
});

it.each(['root', 'live edit', 'bundled edit'] as const)(
  'paints the same canonical pin when a late key decrypts its %s',
  async (kind) => {
    const f = setup();
    const raw = kind === 'root' ? root : pinEdit('$encrypted-edit', 170, 'Decoded edit');
    const decryptEvent = vi.fn().mockRejectedValue(new Error('Missing room key'));
    const crypto = { decryptEvent } as unknown as Parameters<MatrixEvent['attemptDecryption']>[0];
    vi.spyOn(f.mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
      if (event.shouldAttemptDecryption()) await event.attemptDecryption(crypto);
    });
    const { room_id: _roomId, ...editWithoutRoom } = encrypted(raw);
    const pins = mount(f);
    await waitFor(() => expect(pins.fetch).toHaveBeenCalledOnce());
    await pins.finish(
      kind === 'root'
        ? encrypted(root)
        : kind === 'bundled edit'
          ? withEdit(editWithoutRoom)
          : cached
    );
    const held = pins.known()!;
    expect(pins.read()).toBe(held);
    const liveEdit = new MatrixEvent(encrypted(raw));
    if (kind === 'live edit') {
      await act(async () => f.room.addLiveEvents([liveEdit], { addToState: false }));
      expect(pins.read()?.getContent().body).toBe('Cached edit');
    }
    const awaitingKey =
      kind === 'root' ? held : kind === 'bundled edit' ? getAppliedEdit(held)! : liveEdit;
    expect(awaitingKey.getRoomId()).toBe(roomId);
    expect(awaitingKey.getClearContent() === null || awaitingKey.isDecryptionFailure()).toBe(true);
    decryptEvent.mockResolvedValue({ clearEvent: { type: raw.type, content: raw.content } });
    await act(async () => awaitingKey.attemptDecryption(crypto, { isRetry: true }));
    expect(pins.read()).toBe(held);
    expect(pins.read()?.getContent().body).toBe(
      kind === 'root' ? root.content.body : 'Decoded edit'
    );
  }
);

it('keeps a decrypted root and newer live edit when a reconnect returns stale ciphertext', async () => {
  const f = setup();
  const known = new MatrixEvent(encrypted(root));
  await known.attemptDecryption({
    decryptEvent: async () => ({ clearEvent: { type: root.type, content: root.content } }),
  } as unknown as Parameters<MatrixEvent['attemptDecryption']>[0]);
  const live = new MatrixEvent(pinEdit('$live-edit', 170, 'Live edit'));
  known.makeReplaced(live);
  f.room.addKnownEvent(known);
  const pins = mount(f);
  await waitFor(() => expect(pins.fetch).toHaveBeenCalledOnce());
  await pins.finish({ ...encrypted(root), unsigned: forward.unsigned });
  expect(pins.read()).toBe(known);
  expect(known.getClearContent()).toEqual(root.content);
  expect(getAppliedEdit(known)).toBe(live);
});

it.each(['room cache clear', 'session cache clear', 'room delete'] as const)(
  'never registers a pre-clear response after %s',
  async (kind) => {
    const f = setup();
    const pins = mount(f);
    await waitFor(() => expect(pins.fetch).toHaveBeenCalledOnce());
    if (kind === 'room cache clear') revokeRoomCacheStoreWrites(sessionId, roomId);
    else if (kind === 'session cache clear') await deleteCacheStoreDb(sessionId);
    else f.mx.emit(ClientEvent.DeleteRoom, roomId);
    await pins.finish(forward);
    expect(pins.known()).toBeUndefined();
    expect(pins.read()).toBeUndefined();
  }
);

it('reloads a detached pin when a warm client swaps engines in the same session', async () => {
  const f = setup();
  f.mx.store.storeRoom(f.room);
  const first = startSyncEngine(f.mx, f.room);
  const pins = mount(f, first);
  let second: SyncEngine | undefined;
  try {
    await waitFor(() => expect(pins.fetch).toHaveBeenCalledOnce());
    await pins.finish(root);
    const held = pins.known();
    pins.fetch.mockResolvedValue(forward);
    await act(async () => {
      second = startSyncEngine(f.mx, f.room);
      expect(second.sessionId).toBe(first.sessionId);
      expect(second.isLiveMode()).toBe(true);
      expect(pins.known()).toBeUndefined();
      pins.swap(second);
    });
    await waitFor(() => expect(pins.read()?.getContent().body).toBe('Fresh edit'));
    expect(pins.read()).not.toBe(held);
    expect(pins.fetch).toHaveBeenCalledTimes(2);
  } finally {
    pins.unmount();
    second?.stop();
    first.stop();
    await deleteCacheStoreDb(first.sessionId);
  }
});

it('reloads a forgotten pin under a fresh lease without reseeding from the cache being cleared', async () => {
  const f = setup();
  await saveRoomEventsToCache(sessionId, roomId, [cached], null);
  const pins = mount(f);
  await waitFor(() => expect(pins.fetch).toHaveBeenCalledOnce());
  expect(pins.read()?.getContent().body).toBe('Cached edit');
  const afterClear = deferred<IEvent>();
  pins.fetch.mockReturnValue(afterClear.promise);
  await act(async () => {
    revokeRoomCacheStoreWrites(sessionId, roomId);
    f.room.clearKnownEvents();
  });
  expect(pins.fetch).toHaveBeenCalledTimes(2);
  expect(pins.read()).toBeUndefined();
  await pins.finish(withEdit(pinEdit('$stale-edit', 500, 'Old request')));
  expect(pins.known()).toBeUndefined();
  await act(async () => afterClear.resolve(forward));
  expect(pins.read()?.getContent().body).toBe('Fresh edit');
  expect(pins.read()).toBe(pins.known());
});

it('keeps a discovered pin in Compact after a truncated reread and unpinning', async () => {
  const f = setup();
  await saveRoomEventsToCache(
    sessionId,
    roomId,
    [...messages(MAX_STANDALONE_ROOTS - 1), cached],
    null
  );
  await updateRoomOfflineProgress(sessionId, roomId, { exhausted: true });
  await loadRoomStandaloneRoots(f.options);
  const pins = mount(f);
  await waitFor(() => expect(pins.fetch).toHaveBeenCalledOnce());
  const held = pins.known();
  expect(getRoomStandaloneRoots(f.room).at(-1)).toBe(held);

  await saveRoomEventsToCache(sessionId, roomId, [text('$new-root', 31_000)], null);
  await act(async () => {
    f.commit([]);
    await loadRoomStandaloneRoots(f.options);
  });
  expect(getRoomStandaloneRootsStatus(f.room)).toBe('partial');
  expect(getRoomStandaloneRoots(f.room)).toContain(held);

  await pins.finish(forward);
  act(() => setPins(f.room, []));
  expect(pins.read()).toBeUndefined();
  expect(getRoomStandaloneRoots(f.room)).toContain(held);
  await act(async () => loadRoomStandaloneRoots(f.options, true));
  expect(getRoomStandaloneRoots(f.room).at(-1)).toBe(held);
  expect(held?.getContent().body).toBe('Fresh edit');
});

it('keeps an out-of-range pinned fork linked until its tombstone arrives', async () => {
  const f = setup();
  const fork = {
    ...cached,
    content: {
      ...cached.content,
      'io.mindroom.fork': { thread_id: '$parent', event_id: '$point' },
    },
  };
  await saveRoomEventsToCache(sessionId, roomId, [...messages(MAX_STANDALONE_ROOTS), fork], null);
  await updateRoomOfflineProgress(sessionId, roomId, { exhausted: true });
  await loadRoomStandaloneRoots(f.options);
  expect(f.room.getKnownEvent(root.event_id)).toBeUndefined();
  const forks = renderHook(() => useThreadForks(f.room, '$parent'), {
    wrapper: ({ children }) => <MatrixClientProvider value={f.mx}>{children}</MatrixClientProvider>,
  });
  const pins = mount(f);
  await waitFor(() => expect(pins.fetch).toHaveBeenCalledOnce());
  const held = pins.known();
  expect(pins.read()).toBe(held);
  expect(getRoomStandaloneRoots(f.room)).toHaveLength(MAX_STANDALONE_ROOTS);
  expect(getRoomStandaloneRoots(f.room)).not.toContain(held);
  expect(forks.result.current.get('$point')).toEqual([
    { threadId: root.event_id, ts: root.origin_server_ts },
  ]);

  await pins.finish(forward);
  expect(pins.read()?.getContent().body).toBe('Fresh edit');
  await act(async () => {
    f.commit([new MatrixEvent(redaction('$forward-edit'))]);
    await loadRoomStandaloneRoots(f.options);
  });
  expect(pins.read()?.getContent().body).toBe(root.content.body);
  expect(getRoomStandaloneRoots(f.room)).not.toContain(held);
  expect(forks.result.current.has('$point')).toBe(true);

  pins.fetch.mockResolvedValue(tombstone(root));
  await act(async () => f.mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Error));
  expect(pins.known()).toBe(held);
  expect(held?.isRedacted()).toBe(true);
  expect(pins.read()).toBeUndefined();
  expect(forks.result.current.has('$point')).toBe(false);

  await act(async () => loadRoomStandaloneRoots(f.options, true));
  expect(getRoomStandaloneRoots(f.room)).not.toContain(held);
});

it('prunes an evicted cached pin from an exhaustive reread without forgetting it', async () => {
  const f = setup();
  setPins(f.room, [root.event_id]);
  const survivor = text('$survivor', 200);
  await saveRoomEventsToCache(sessionId, roomId, [cached, survivor], null);
  await updateRoomOfflineProgress(sessionId, roomId, { exhausted: true });
  await loadRoomStandaloneRoots(f.options);
  const held = f.room.getKnownEvent(root.event_id);
  expect(getRoomStandaloneRoots(f.room)).toContain(held);

  await deleteRoomEventsFromCache(sessionId, roomId, [root.event_id]);
  f.commit([]);
  await loadRoomStandaloneRoots(f.options);
  expect(getRoomStandaloneRootsStatus(f.room)).toBe('complete');
  expect(getRoomStandaloneRoots(f.room).map((event) => event.getId())).toEqual([survivor.event_id]);
  expect(f.room.getKnownEvent(root.event_id)).toBe(held);
});
