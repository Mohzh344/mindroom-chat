import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClientEvent, createClient, MatrixEvent, SyncState } from 'matrix-js-sdk';
import { buildSyncFilter, startClient, SYNC_EPHEMERAL_TYPES } from './clientSyncPolicy';
import { closeClient } from './closeClient';

const stateEvent = (eventId: string) =>
  new MatrixEvent({
    type: 'm.room.topic',
    event_id: eventId,
    room_id: '!room:example.org',
    sender: '@alice:example.org',
    state_key: '',
    origin_server_ts: 1,
    content: { topic: eventId },
  });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('sync filter', () => {
  it('asks the homeserver for workflow frames', () => {
    const mx = createClient({ baseUrl: 'https://matrix.example', userId: '@me:example.org' });
    expect(SYNC_EPHEMERAL_TYPES).toContain('io.mindroom.workflow');
    expect(buildSyncFilter(mx).getDefinition().room?.ephemeral?.types).toContain(
      'io.mindroom.workflow'
    );
  });
});

describe('startClient', () => {
  it('stops checking for uploads on beforeunload when the client closes', async () => {
    const page = new EventTarget();
    vi.stubGlobal('addEventListener', page.addEventListener.bind(page));
    vi.stubGlobal('removeEventListener', page.removeEventListener.bind(page));
    const mx = createClient({ baseUrl: 'https://matrix.example', userId: '@me:example.org' });
    vi.spyOn(mx, 'startClient').mockResolvedValue();
    const uploads = vi.spyOn(mx, 'getCurrentUploads');
    await startClient(mx);

    page.dispatchEvent(new Event('beforeunload'));
    expect(uploads).toHaveBeenCalledOnce();
    closeClient(mx);
    uploads.mockClear();
    page.dispatchEvent(new Event('beforeunload'));
    expect(uploads).not.toHaveBeenCalled();
  });

  it('does not attach listeners or start sync after closing during cached version seeding', async () => {
    vi.stubGlobal('localStorage', { getItem: () => '{"versions":["v1.11"]}' });
    const mx = createClient({ baseUrl: 'https://matrix.example', userId: '@me:example.org' });
    const initialSupport = mx.canSupport;
    const start = vi.spyOn(mx, 'startClient').mockResolvedValue();
    const listen = vi.spyOn(mx, 'on');
    const starting = startClient(mx);
    expect(mx.canSupport).toBe(initialSupport);
    closeClient(mx);
    await starting;
    expect(mx.canSupport).not.toBe(initialSupport);
    expect(listen).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  // The page's listener reaches the client: while it stays, the page keeps a client it is done
  // with in memory, and saves that client's store once more.
  it("ends a client's saves of its sync store once it is closed, also the one a hidden page asks for", async () => {
    const page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    vi.stubGlobal('document', page);
    const listening = new Set<unknown>();
    vi.spyOn(page, 'addEventListener').mockImplementation((_type, listener) => {
      listening.add(listener);
    });
    vi.spyOn(page, 'removeEventListener').mockImplementation((_type, listener) => {
      listening.delete(listener);
    });
    const hide = () => {
      page.visibilityState = 'hidden';
      listening.forEach((listener) => (listener as () => void)());
    };
    const mx = createClient({ baseUrl: 'https://matrix.example', userId: '@me:example.org' });
    vi.spyOn(mx, 'startClient').mockResolvedValue();
    const save = vi.spyOn(mx.store, 'save').mockResolvedValue();
    /** One processed sync batch that changed a room's state. */
    const batch = (eventId: string) => {
      mx.emit(ClientEvent.Event, stateEvent(eventId));
      mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing);
    };
    await startClient(mx);
    expect(listening.size).toBe(1);

    batch('$first');
    expect(save).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => {
      // A change after the first save has ended waits out a gap, which a hidden page cuts short.
      batch('$waiting');
      hide();
      expect(save).toHaveBeenCalledTimes(2);
    });
    await Promise.resolve();
    page.visibilityState = 'visible';
    batch('$still-waiting');

    closeClient(mx);

    expect(listening.size).toBe(0);
    batch('$after');
    hide();
    expect(save).toHaveBeenCalledTimes(2);
  });
});
