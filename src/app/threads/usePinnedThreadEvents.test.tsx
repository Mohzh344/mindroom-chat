// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MatrixEvent, type IEvent } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { loadCachedRoomEvent, saveRoomEventsToCache } from '../event-store/cache/db';
import { updateRoomOfflineProgress } from '../event-store/cache/db/cacheStoreMeta';
import { MAX_STANDALONE_ROOTS } from '../event-store/cache/db/cacheStoreStandaloneRoots';
import {
  getRoomStandaloneRoots,
  loadRoomStandaloneRoots,
  notifyStandaloneRootRecovery,
} from '../event-store/threads/roomStandaloneRoots';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { getAppliedEdit } from '../matrix/protocol/untrustedContent';
import { useRoomStandaloneRoots } from './overview/useRoomStandaloneRoots';
import {
  deferred,
  edit,
  messages,
  redaction,
  roomId,
  sessionId,
  setup,
  text,
  tombstone,
  waitFor,
} from './overview/useRoomStandaloneRoots.test.shared';
import { usePinnedThreadEvents } from './usePinnedThreadEvents';

const root = text('$pin', 100);
const pinEdit = (id: string, ts: number, body: string) => edit(root.event_id, body, { id, ts });
const withEdit = (replacement: Partial<IEvent>): IEvent => ({
  ...root,
  unsigned: { 'm.relations': { 'm.replace': replacement } },
});
const cached = withEdit(pinEdit('$cached-edit', 130, 'Cached edit'));
const forward = withEdit(pinEdit('$forward-edit', 150, 'Fresh edit'));

const mount = ({ mx, room }: ReturnType<typeof setup>, initial = cached) => {
  const id = initial.event_id;
  room.currentState.setStateEvents([
    new MatrixEvent({
      ...text('$pin-state', 140),
      type: 'm.room.pinned_events',
      state_key: '',
      content: { pinned: [id] },
    }),
  ]);
  const client = new QueryClient();
  const key = [roomId, id, undefined];
  const read = () => client.getQueryData<MatrixEvent>(key);
  client.setQueryData(key, mx.getEventMapper({ decrypt: false })(structuredClone(initial)));
  const { promise, resolve } = deferred<IEvent>();
  const fetch = vi.spyOn(mx, 'fetchRoomEvent').mockReturnValue(promise);
  const view = renderHook(() => usePinnedThreadEvents(room, true), {
    wrapper: ({ children }) => (
      <MatrixClientProvider value={mx}>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </MatrixClientProvider>
    ),
  });
  return {
    ...view,
    read,
    fetch,
    finish: (raw: IEvent) => act(async () => resolve(raw)),
    close: () => {
      view.unmount();
      client.clear();
    },
  };
};

it.each(['forward edit', 'tombstone'] as const)(
  'refreshes both a cached pin and the held root with a %s without writing through',
  async (kind) => {
    const f = setup();
    await saveRoomEventsToCache(sessionId, roomId, [structuredClone(cached)], null);
    await loadRoomStandaloneRoots(f.options);
    const held = f.room.getKnownEvent(root.event_id);
    const view = mount(f);
    try {
      await waitFor(() => expect(view.fetch).toHaveBeenCalledWith(roomId, root.event_id));
      expect(view.result.current[0]?.getContent().body).toBe('Cached edit');
      await view.finish(kind === 'tombstone' ? tombstone(root) : forward);
      if (kind === 'tombstone') {
        await waitFor(() => expect(view.result.current).toEqual([]));
        expect(held?.isRedacted()).toBe(true);
      } else {
        await waitFor(() => expect(view.result.current[0]?.getContent().body).toBe('Fresh edit'));
      }
      expect(view.read()).toBe(held);
      expect(f.room.getKnownEvent(root.event_id)).toBe(held);
      expect(await loadCachedRoomEvent(sessionId, roomId, root.event_id)).toEqual(cached);
      notifyStandaloneRootRecovery(f.room, []);
      await loadRoomStandaloneRoots(f.options);
      expect(getRoomStandaloneRoots(f.room).map((event) => event.getContent().body)).toEqual(
        kind === 'tombstone' ? [] : ['Fresh edit']
      );
    } finally {
      view.close();
    }
  }
);

it.each(['detached', 'already held'] as const)(
  'keeps a %s edit when the server does not bundle edits',
  async (where) => {
    const f = setup();
    if (where === 'already held')
      f.room.addKnownEvent(f.mx.getEventMapper()(structuredClone(cached)));
    const view = mount(f);
    try {
      await waitFor(() => expect(view.fetch).toHaveBeenCalledOnce());
      // Include an aggregation change so we know the snapshot was merged, not ignored.
      await view.finish({
        ...root,
        unsigned: {
          'm.relations': {
            'm.annotation': { chunk: [{ type: 'm.reaction', key: 'ok', count: 1 }] },
          },
        },
      });
      await waitFor(() =>
        expect(view.read()?.getUnsigned()['m.relations']?.['m.annotation']).toBeDefined()
      );
      expect(view.result.current[0]?.getContent().body).toBe('Cached edit');
      expect(getAppliedEdit(view.read()!)?.getId()).toBe('$cached-edit');
      expect(f.room.redactedBundledEdits.has('$cached-edit')).toBe(false);
      expect(await loadCachedRoomEvent(sessionId, roomId, root.event_id)).toBeUndefined();
    } finally {
      view.close();
    }
  }
);

it('accepts the same cache revision discovered by Compact during /event', async () => {
  const f = setup();
  await saveRoomEventsToCache(sessionId, roomId, [structuredClone(cached)], null);
  const view = mount(f);
  try {
    await waitFor(() => expect(view.fetch).toHaveBeenCalledOnce());
    expect(f.room.findEventById(root.event_id)).toBeUndefined();
    await act(async () => loadRoomStandaloneRoots(f.options));
    const discovered = f.room.findEventById(root.event_id);
    expect(discovered?.getContent().body).toBe('Cached edit');
    expect(discovered).not.toBe(view.read());
    await view.finish(forward);
    await waitFor(() => expect(view.read()).toBe(discovered));
    expect(view.result.current[0]?.getContent().body).toBe('Fresh edit');
  } finally {
    view.close();
  }
});

it.each(['edit', 'redaction'] as const)(
  'preserves a live %s arriving while a pin fetches /event',
  async (kind) => {
    const f = setup();
    const view = mount(f);
    const held = f.room.addKnownEvent(f.mx.getEventMapper()(structuredClone(cached)));
    try {
      await waitFor(() => expect(view.fetch).toHaveBeenCalledOnce());
      const before = view.read();
      expect(before).not.toBe(held);
      await act(async () => {
        await f.room.addLiveEvents(
          [
            new MatrixEvent(
              kind === 'edit' ? pinEdit('$live-edit', 170, 'Live edit') : redaction(root.event_id)
            ),
          ],
          { addToState: false }
        );
      });
      await view.finish(forward);
      expect(view.read()).toBe(before);
      if (kind === 'edit') expect(held.getContent().body).toBe('Live edit');
      else expect(held.isRedacted()).toBe(true);
    } finally {
      view.close();
    }
  }
);

it('decrypts a remote-only pin edit missing room_id without writing room history', async () => {
  const f = setup();
  const bundled = {
    ...pinEdit('$encrypted', 170, 'Decoded edit'),
    type: 'm.room.encrypted',
    content: { ciphertext: 'sample', algorithm: 'm.megolm.v1.aes-sha2' },
  };
  const { room_id: _roomId, ...withoutRoomId } = bundled;
  const decrypt = vi.spyOn(f.mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
    expect(event.getRoomId()).toBe(roomId);
    event['setClearData']({
      clearEvent: {
        type: 'm.room.message',
        content: pinEdit('$encrypted', 170, 'Decoded edit').content,
      },
    });
  });
  const view = mount(f);
  try {
    await waitFor(() => expect(view.fetch).toHaveBeenCalledOnce());
    await view.finish(withEdit(withoutRoomId));
    await waitFor(() => expect(view.result.current[0]?.getContent().body).toBe('Decoded edit'));
    expect(decrypt).toHaveBeenCalledWith(getAppliedEdit(view.read()!));
    expect(f.room.getKnownEvent(root.event_id)).toBe(view.read());
    expect(f.room.getTimelineForEvent(root.event_id)).toBeNull();
    expect(await loadCachedRoomEvent(sessionId, roomId, root.event_id)).toBeUndefined();
  } finally {
    view.close();
  }
});

it('keeps a refreshed pin’s newer edit when the scanner reaches its older cached copy', async () => {
  const f = setup();
  const monday = { ...root, content: { ...root.content, body: 'Monday' } };
  await saveRoomEventsToCache(sessionId, roomId, [...messages(MAX_STANDALONE_ROOTS), monday], null);
  await updateRoomOfflineProgress(sessionId, roomId, { exhausted: true });
  await loadRoomStandaloneRoots(f.options);
  expect(f.room.findEventById(root.event_id)).toBeUndefined();

  const pins = mount(f, monday);
  try {
    await waitFor(() => expect(pins.fetch).toHaveBeenCalledOnce());
    await pins.finish({
      ...withEdit(pinEdit('$tuesday', 150, 'Tuesday')),
      content: monday.content,
    });
    await waitFor(() => expect(pins.result.current[0]?.getContent().body).toBe('Tuesday'));
    const refreshed = pins.read();
    expect(f.room.getKnownEvent(root.event_id)).toBe(refreshed);
    expect(getRoomStandaloneRoots(f.room).some((event) => event === refreshed)).toBe(false);

    await act(async () => loadRoomStandaloneRoots(f.options, true));
    expect(f.room.findEventById(root.event_id)).toBe(refreshed);
    expect(getRoomStandaloneRoots(f.room).at(-1)?.getContent().body).toBe('Tuesday');
    expect(await loadCachedRoomEvent(sessionId, roomId, root.event_id)).toEqual(monday);
  } finally {
    pins.close();
  }
});

it('applies a recovered edit redaction to a refreshed pin outside the standalone catalog', async () => {
  const f = setup();
  await loadRoomStandaloneRoots(f.options);
  const pins = mount(f);
  try {
    await waitFor(() => expect(pins.fetch).toHaveBeenCalledOnce());
    await pins.finish(forward);
    await waitFor(() => expect(pins.result.current[0]?.getContent().body).toBe('Fresh edit'));
    const pin = f.room.getKnownEvent(root.event_id)!;
    expect(getRoomStandaloneRoots(f.room)).not.toContain(pin);
    expect(pin.getUnsigned()['m.relations']?.['m.replace']?.event_id).toBe('$forward-edit');

    act(() => notifyStandaloneRootRecovery(f.room, [new MatrixEvent(redaction('$forward-edit'))]));

    expect(f.room.redactedBundledEdits.has('$forward-edit')).toBe(true);
    expect(getAppliedEdit(pin)).toBeNull();
    expect(pins.result.current[0]?.getContent().body).toBe(root.content.body);
  } finally {
    pins.close();
  }
});

it('does not rediscover a stale cached root after a pinned refresh returns its tombstone', async () => {
  const f = setup();
  const oldPin = text('$old-pin', 10);
  const older = text('$even-older', 5);
  await saveRoomEventsToCache(
    sessionId,
    roomId,
    [...messages(MAX_STANDALONE_ROOTS), oldPin, older],
    null
  );
  await updateRoomOfflineProgress(sessionId, roomId, { exhausted: true });
  const catalog = renderHook(() => useRoomStandaloneRoots(f.room, true), { wrapper: f.wrapper });
  await waitFor(() => expect(catalog.result.current.hasMore).toBe(true));
  expect(f.room.getKnownEvent(oldPin.event_id)).toBeUndefined();
  const pins = mount(f, oldPin);
  try {
    await waitFor(() => expect(pins.fetch).toHaveBeenCalledOnce());
    await pins.finish(tombstone(oldPin));
    await waitFor(() => expect(f.room.getKnownEvent(oldPin.event_id)?.isRedacted()).toBe(true));
    await act(async () => catalog.result.current.loadMore());
    expect(catalog.result.current.hasMore).toBe(false);
    expect(catalog.result.current.standaloneRoots).toHaveLength(MAX_STANDALONE_ROOTS + 1);
    expect(catalog.result.current.standaloneRoots.at(-1)?.getId()).toBe(older.event_id);
    expect(pins.result.current).toEqual([]);
    expect(f.request).not.toHaveBeenCalled();
  } finally {
    pins.close();
    catalog.unmount();
  }
});
