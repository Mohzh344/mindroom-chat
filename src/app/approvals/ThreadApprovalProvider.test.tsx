import React from 'react';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
import {
  ClientEvent,
  ConnectionError,
  createClient,
  type IEvent,
  type IEventRelation,
  MatrixEvent,
  MatrixEventEvent,
  Room,
  SyncState,
  ThreadEvent,
} from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CryptoBackend } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import {
  hydrateCachedEvents,
  serializeEventsForCache,
} from '../event-store/cache/eventCacheEditUtils';
import {
  ThreadApprovalProvider,
  ThreadApprovals,
  useThreadApprovals,
} from './ThreadApprovalProvider';

const mocks = vi.hoisted(() => ({ backfill: vi.fn(), abort: vi.fn(), persist: vi.fn() }));
let mx: ReturnType<typeof createClient>;
let room: Room;
let ignored: string[];
const IgnoredContext = React.createContext<string[] | undefined>(undefined);
const scheduler = { abort: mocks.abort };
const persist = { persistThreadEventCache: mocks.persist };
vi.mock('../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => mx }));
vi.mock('../matrix/hooks/useIgnoredUsers', () => ({
  useIgnoredUsers: () => React.useContext(IgnoredContext) ?? ignored,
}));
vi.mock('../event-store/engine', () => ({
  enqueueThreadApprovalBackfill: mocks.backfill,
  useSyncEngine: () => ({ scheduler, persist }),
}));
let liveArrive: ((event: MatrixEvent) => void) | undefined;
vi.mock('../event-store/timeline/roomLiveEventArrive', () => ({
  useLiveEventArrive: (_room: Room, onArrive: (event: MatrixEvent) => void) => {
    liveArrive = onArrive;
  },
}));
let current: ThreadApprovals;
let renderer: ReactTestRenderer;
function Probe() {
  current = useThreadApprovals()!;
  return null;
}
const content = {
  approval_id: 'one',
  tool_name: 'invite',
  agent_name: 'assistant',
  arguments: { user: 'Jamie' },
  status: 'pending',
  requested_at: '2026-09-12T12:00:00Z',
  expires_at: '2999-09-12T12:00:00Z',
  thread_id: '$thread',
};
const event = (id = '$approval', value = content) =>
  new MatrixEvent({
    event_id: id,
    room_id: '!room:example.org',
    sender: '@mindroom_router:example.org',
    origin_server_ts: 1,
    type: 'io.mindroom.tool_approval',
    content: structuredClone(value),
  });
const mount = async () => {
  await act(async () => {
    renderer = create(
      <ThreadApprovalProvider room={room} threadId="$thread">
        <Probe />
      </ThreadApprovalProvider>
    );
  });
};

beforeEach(() => {
  mocks.backfill
    .mockReset()
    .mockImplementation(async (_mx, _scheduler, _room, _thread, origins?: MatrixEvent[]) => ({
      events: [],
      repairedEventIds: (origins ?? []).flatMap((origin) => origin.getId() ?? []),
    }));
  mocks.abort.mockReset();
  mocks.persist.mockReset();
  liveArrive = undefined;
  ignored = [];
  mx = createClient({ baseUrl: 'https://matrix.example.org', userId: '@alice:example.org' });
  room = new Room('!room:example.org', mx, '@alice:example.org');
  mx.store.storeRoom(room);
});
afterEach(() => {
  act(() => renderer?.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('thread approval provider lifecycle', () => {
  it('repairs a late-decrypted offscreen origin once through its direct SDK event subscription', async () => {
    const encrypted = new MatrixEvent({
      ...event().event,
      type: 'm.room.encrypted',
      content: { ciphertext: 'late keys' },
    });
    await encrypted.attemptDecryption({
      decryptEvent: async () => {
        throw new Error('Missing room key');
      },
    } as unknown as CryptoBackend);
    expect(encrypted.isDecryptionFailure()).toBe(true);
    const unreadableMessage = new MatrixEvent({
      ...event('$unreadable').event,
      type: 'm.room.encrypted',
      content: { ciphertext: 'another missing key' },
    });
    await unreadableMessage.attemptDecryption({
      decryptEvent: async () => {
        throw new Error('Missing room key');
      },
    } as unknown as CryptoBackend);
    mocks.backfill.mockResolvedValueOnce({
      events: [encrypted, unreadableMessage],
      repairedEventIds: [],
    });
    const edit = new MatrixEvent({
      ...event('$edit').event,
      origin_server_ts: 2,
      content: {
        'm.relates_to': { rel_type: 'm.replace', event_id: '$approval' },
        'm.new_content': { ...content, status: 'approved' },
      },
    });
    mocks.backfill.mockResolvedValueOnce({ events: [edit], repairedEventIds: ['$approval'] });
    await mount();
    expect(current.records).toEqual([]);
    expect(current.loading).toBe(false);
    expect(current.error).toBe('undecryptable');
    expect(encrypted.listenerCount(MatrixEventEvent.Decrypted)).toBe(1);
    await act(async () => {
      await encrypted.attemptDecryption({
        decryptEvent: async () => ({ clearEvent: { type: 'io.mindroom.tool_approval', content } }),
      } as unknown as CryptoBackend);
    });
    expect(mocks.backfill).toHaveBeenCalledTimes(2);
    expect(mocks.backfill.mock.calls[1]![4]).toEqual([encrypted]);
    expect(current.records[0]!.approval.status).toBe('approved');
    // A successful targeted repair cannot conceal another unreadable event.
    expect(current.error).toBe('undecryptable');
    await act(async () => {
      await unreadableMessage.attemptDecryption({
        decryptEvent: async () => ({
          clearEvent: { type: 'm.room.message', content: { body: 'Hello' } },
        }),
      } as unknown as CryptoBackend);
    });
    expect(current.error).toBeUndefined();
    expect(unreadableMessage.listenerCount(MatrixEventEvent.Decrypted)).toBe(0);
    await act(async () => {
      encrypted.emit(MatrixEventEvent.Decrypted, encrypted);
    });
    expect(mocks.backfill).toHaveBeenCalledTimes(2);
    act(() => renderer.unmount());
    expect(encrypted.listenerCount(MatrixEventEvent.Decrypted)).toBe(0);
  });
  it('retains newer bundled replacements when an older fetch completes and removes ignored senders', async () => {
    let finish!: (value: { events: MatrixEvent[]; repairedEventIds: string[] }) => void;
    mocks.backfill.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    await mount();
    await act(async () => {
      current.ingestTimeline([event()]);
    });
    const updated = event();
    updated.makeReplaced(
      new MatrixEvent({
        ...event('$edit').event,
        origin_server_ts: 2,
        content: {
          'm.relates_to': { rel_type: 'm.replace', event_id: '$approval' },
          'm.new_content': { ...content, status: 'approved' },
        },
      })
    );
    await act(async () => {
      current.ingestTimeline([updated]);
      finish({ events: [event()], repairedEventIds: ['$approval'] });
    });
    expect(current.records[0]!.approval.status).toBe('approved');
    expect(updated.getContent().status).toBe('approved');
    ignored = ['@mindroom_router:example.org'];
    await act(async () => {
      renderer.update(
        <ThreadApprovalProvider room={room} threadId="$thread">
          <Probe />
        </ThreadApprovalProvider>
      );
    });
    expect(current.records).toEqual([]);
  });
  it('keeps approval cards only from MindRoom accounts on the viewer homeserver', async () => {
    await mount();
    const from = (id: string, sender: string) => new MatrixEvent({ ...event(id).event, sender });
    await act(async () => {
      current.ingestTimeline([
        event(),
        from('$member', '@mallory:example.org'),
        from('$foreign', '@mindroom_router:other.example'),
      ]);
    });
    expect(current.records.map((record) => record.eventId)).toEqual(['$approval']);
  });
  it('settles local expiry at its deadline without a Matrix edit', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-12T12:00:00Z'));
    mocks.backfill.mockResolvedValue({
      events: [event('$approval', { ...content, expires_at: '2026-09-12T12:00:02Z' })],
      repairedEventIds: ['$approval'],
    });
    await mount();
    expect(current.records[0]!.approval.status).toBe('pending');
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(current.records[0]!.approval.status).toBe('expired');
  });
});

it('keeps a submitted request in review past local expiry until Matrix acknowledges it', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-12T12:00:00Z'));
  vi.spyOn(mx, 'sendEvent').mockResolvedValue({ event_id: '$response' });
  const origin = event('$approval', { ...content, expires_at: '2026-09-12T12:00:02Z' });
  mocks.backfill.mockResolvedValue({ events: [origin], repairedEventIds: ['$approval'] });
  await mount();
  await act(async () => {
    await current.submit(current.records[0]!, { status: 'approved' });
  });
  await act(async () => {
    vi.advanceTimersByTime(2000);
  });
  expect(current.actions.get('$approval')?.status).toBe('submitted');
  expect(current.pendingEventIds.has('$approval')).toBe(true);
  await act(async () => {
    current.ingestTimeline([
      new MatrixEvent({
        ...event('$decision').event,
        origin_server_ts: 2,
        content: {
          'm.relates_to': { rel_type: 'm.replace', event_id: '$approval' },
          'm.new_content': { ...origin.getContent(), status: 'approved' },
        },
      }),
    ]);
  });
  expect(current.records[0]!.approval.status).toBe('approved');
  expect(current.actions.size).toBe(0);
  expect(current.pendingEventIds.size).toBe(0);
});

it('waits for the connection without an error and asks again once the sync gets through', async () => {
  mocks.backfill.mockRejectedValueOnce(new ConnectionError('fetch failed'));
  await mount();
  expect(mocks.backfill).toHaveBeenCalledTimes(1);
  expect(current.error).toBeUndefined();
  expect(current.loading).toBe(true);
  await act(async () => {
    mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Error);
  });
  expect(mocks.backfill).toHaveBeenCalledTimes(2);
  expect(current.error).toBeUndefined();
  expect(current.loading).toBe(false);
});

it('asks again for history that failed to load when the sync gets through again', async () => {
  mocks.backfill.mockResolvedValueOnce({ events: [], repairedEventIds: [], error: 'unloadable' });
  await mount();
  expect(current.error).toBe('unloadable');
  // A sync that keeps going is no return, and a sync that has not got through yet neither.
  await act(async () => {
    mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing);
    mx.emit(ClientEvent.Sync, SyncState.Reconnecting, SyncState.Syncing);
  });
  expect(mocks.backfill).toHaveBeenCalledTimes(1);
  await act(async () => {
    mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Reconnecting);
  });
  expect(mocks.backfill).toHaveBeenCalledTimes(2);
  expect(current.error).toBeUndefined();
  // History that loaded is not asked for again.
  await act(async () => {
    mx.emit(ClientEvent.Sync, SyncState.Error, SyncState.Syncing);
    mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Error);
  });
  expect(mocks.backfill).toHaveBeenCalledTimes(2);
});

it('keeps failed discovery visible after a successful targeted repair until full retry succeeds', async () => {
  const encrypted = new MatrixEvent({
    ...event().event,
    type: 'm.room.encrypted',
    content: { ciphertext: 'late keys' },
  });
  const discoveryError = 'unloadable';
  mocks.backfill.mockResolvedValueOnce({
    events: [encrypted],
    repairedEventIds: [],
    error: discoveryError,
  });
  mocks.backfill.mockResolvedValueOnce({ events: [], repairedEventIds: ['$approval'] });
  await mount();
  expect(current.error).toBe(discoveryError);
  await act(async () => {
    await encrypted.attemptDecryption({
      decryptEvent: async () => ({ clearEvent: { type: 'io.mindroom.tool_approval', content } }),
    } as unknown as CryptoBackend);
  });
  expect(mocks.backfill).toHaveBeenCalledTimes(2);
  expect(mocks.backfill.mock.calls[1]![4]).toEqual([encrypted]);
  expect(current.error).toBe(discoveryError);
  mocks.backfill.mockResolvedValueOnce({ events: [encrypted], repairedEventIds: ['$approval'] });
  await act(async () => current.refresh());
  expect(mocks.backfill.mock.calls[2]![4]).toBeUndefined();
  expect(current.error).toBeUndefined();
});

it('asks for discovery again when the connection returns, after a targeted repair succeeded beside a failed discovery', async () => {
  const pending = event();
  mocks.backfill.mockResolvedValueOnce({
    events: [pending],
    repairedEventIds: [],
    error: 'unloadable',
  });
  mocks.backfill.mockResolvedValueOnce({ events: [], repairedEventIds: ['$approval'] });
  await mount();
  // The pending approval the failed discovery did load gets its targeted repair, which succeeds.
  expect(mocks.backfill).toHaveBeenCalledTimes(2);
  expect(mocks.backfill.mock.calls[1]![4]).toEqual([pending]);
  expect(current.error).toBe('unloadable');

  mocks.backfill.mockResolvedValueOnce({ events: [pending], repairedEventIds: ['$approval'] });
  await act(async () => {
    mx.emit(ClientEvent.Sync, SyncState.Error, SyncState.Syncing);
    mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Error);
  });
  expect(mocks.backfill).toHaveBeenCalledTimes(3);
  expect(mocks.backfill.mock.calls[2]![4]).toBeUndefined();
  expect(current.error).toBeUndefined();
});

it.each([
  ['origin', false],
  ['edit', false],
  ['origin', true],
  ['edit', true],
] as const)(
  'keeps a refreshed %s redaction (encrypted=%s) when stale SDK objects are ingested again',
  async (target, encrypted) => {
    let origin = event();
    let edit = new MatrixEvent({
      ...event('$edit').event,
      origin_server_ts: 2,
      content: {
        'm.relates_to': { rel_type: 'm.replace', event_id: '$approval' },
        'm.new_content': { ...content, status: 'approved' },
      },
    });
    if (encrypted) {
      const wrap = async (plain: MatrixEvent) => {
        const wrapped = new MatrixEvent({
          ...plain.event,
          type: 'm.room.encrypted',
          content: {
            ciphertext: 'encrypted history',
            'm.relates_to': plain.getRelation() as IEventRelation,
          },
        });
        await wrapped.attemptDecryption({
          decryptEvent: async () => ({
            clearEvent: { type: plain.getType(), content: plain.getOriginalContent() },
          }),
        } as unknown as CryptoBackend);
        return wrapped;
      };
      origin = await wrap(origin);
      edit = await wrap(edit);
    }
    origin.makeReplaced(edit);
    mocks.backfill.mockResolvedValueOnce({
      events: [origin, edit],
      repairedEventIds: ['$approval'],
    });
    await mount();
    expect(current.records[0]!.approval.status).toBe('approved');
    const removed = target === 'origin' ? origin : edit;
    const tombstone = new MatrixEvent({
      ...removed.event,
      content: {},
      unsigned: {
        redacted_because: {
          event_id: '$redaction',
          room_id: room.roomId,
          type: 'm.room.redaction',
          sender: '@mindroom_router:example.org',
          content: {},
          redacts: removed.getId(),
        } as IEvent,
      },
    });
    mocks.backfill.mockResolvedValueOnce({ events: [tombstone], repairedEventIds: ['$approval'] });
    await act(async () => current.refresh());
    await act(async () => current.ingestTimeline([origin, edit]));
    expect(current.error).toBeUndefined();
    expect(current.records.map((record) => record.approval.status)).toEqual(
      target === 'origin' ? [] : ['pending']
    );
  }
);

it('preserves concurrent arrivals while a refresh learns an old origin was redacted', async () => {
  const origin = event();
  mocks.backfill.mockResolvedValueOnce({ events: [origin], repairedEventIds: ['$approval'] });
  await mount();
  let finish!: (value: { events: MatrixEvent[]; repairedEventIds: string[] }) => void;
  mocks.backfill.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  await act(async () => current.refresh());
  expect(mocks.backfill.mock.calls[1]![5]).toEqual([origin]);
  await act(async () => current.ingestTimeline([event('$new')]));
  await act(async () =>
    finish({
      events: [
        new MatrixEvent({
          ...origin.event,
          content: {},
          unsigned: {
            redacted_because: {
              event_id: '$redaction',
              room_id: room.roomId,
              type: 'm.room.redaction',
              sender: '@mindroom_router:example.org',
              content: {},
              redacts: '$approval',
            } as IEvent,
          },
        }),
      ],
      repairedEventIds: [],
    })
  );
  expect(current.records.map((record) => record.eventId)).toEqual(['$new']);
});

it('includes cached approvals in the first recovery snapshot before passive ingestion runs', async () => {
  const cached = event();
  room.getLiveTimeline().getEvents().push(cached);
  await mount();
  expect(mocks.backfill.mock.calls[0]![5]).toEqual([cached]);
});

it('keeps pending encrypted replies quiet until they decrypt', async () => {
  const unrelated = new MatrixEvent({
    ...event('$unrelated').event,
    type: 'm.room.encrypted',
    content: { 'm.relates_to': { rel_type: 'm.thread', event_id: '$other' } },
  });
  const relevant = new MatrixEvent({
    ...event('$relevant').event,
    type: 'm.room.encrypted',
    content: { 'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' } },
  });
  await mount();
  await act(async () => {
    liveArrive!(unrelated);
    liveArrive!(relevant);
  });
  expect(current.error).toBeUndefined();
  expect(unrelated.listenerCount(MatrixEventEvent.Decrypted)).toBe(0);
  expect(relevant.listenerCount(MatrixEventEvent.Decrypted)).toBe(1);
  await act(async () => {
    await relevant.attemptDecryption({
      decryptEvent: async () => ({
        clearEvent: { type: 'm.room.message', content: { body: 'Hello' } },
      }),
    } as unknown as CryptoBackend);
  });
  expect(current.error).toBeUndefined();
  expect(relevant.listenerCount(MatrixEventEvent.Decrypted)).toBe(0);
});

it('keeps send completion bound to committed records during a suspended transition', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let finish!: (value: { event_id: string }) => void;
  vi.spyOn(mx, 'sendEvent').mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  mocks.backfill.mockResolvedValue({ events: [event()], repairedEventIds: ['$approval'] });
  const suspended = new Promise<void>(() => {});
  const hiddenUsers = ['@mindroom_router:example.org'];
  const visibleUsers: string[] = [];
  let attemptedHiddenRender = false;
  function Gate({ block }: { block: boolean }) {
    if (block) {
      attemptedHiddenRender = true;
      throw suspended;
    }
    return null;
  }
  const tree = (block: boolean) => (
    <React.Suspense fallback={null}>
      <IgnoredContext value={block ? hiddenUsers : visibleUsers}>
        <ThreadApprovalProvider room={room} threadId="$thread">
          <Probe />
          <Gate block={block} />
        </ThreadApprovalProvider>
      </IgnoredContext>
    </React.Suspense>
  );
  await act(async () => {
    renderer = create(tree(false), {
      unstable_isConcurrent: true,
    } as unknown as Parameters<typeof create>[1]);
  });
  let sending!: Promise<void>;
  await act(async () => {
    sending = current.submit(current.records[0]!, { status: 'approved' });
  });
  await act(async () => {
    React.startTransition(() => renderer.update(tree(true)));
  });
  expect(attemptedHiddenRender).toBe(true);
  await act(async () => {
    finish({ event_id: '$response' });
    await sending;
  });
  await act(async () => renderer.update(tree(false)));
  expect(current.records).toHaveLength(1);
  expect(current.actions.get('$approval')?.status).toBe('submitted');
});

it.each(['during', 'after'] as const)(
  'repairs and persists the exact cached original ingested %s discovery',
  async (timing) => {
    let finish!: (value: { events: MatrixEvent[]; repairedEventIds: string[] }) => void;
    mocks.backfill.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const cached = event();
    const edit = new MatrixEvent({
      ...event('$edit').event,
      origin_server_ts: 2,
      content: {
        'm.relates_to': { rel_type: 'm.replace', event_id: '$approval' },
        'm.new_content': { ...content, status: 'approved' },
      },
    });
    await mount();
    if (timing === 'during') await act(async () => current.ingestTimeline([cached]));
    await act(async () => finish({ events: [event(), edit], repairedEventIds: ['$approval'] }));
    if (timing === 'after') await act(async () => current.ingestTimeline([cached]));
    expect(cached.getContent().status).toBe('approved');
    expect(current.records[0]!.approval.status).toBe('approved');
    const saved = mocks.persist.mock.lastCall![2] as MatrixEvent[];
    expect(saved).toContain(cached);
    const reopened = serializeEventsForCache(room, saved).map((raw) => new MatrixEvent(raw));
    hydrateCachedEvents({ room, events: reopened });
    expect(reopened.find((item) => item.getId() === '$approval')!.getContent().status).toBe(
      'approved'
    );
  }
);

it('applies a recovered tombstone to the detached cached original and persists it', async () => {
  const cached = event();
  await mount();
  await act(async () => current.ingestTimeline([cached]));
  const removed = event();
  removed.makeRedacted(
    new MatrixEvent({
      event_id: '$redaction',
      room_id: room.roomId,
      sender: '@mindroom_router:example.org',
      type: 'm.room.redaction',
      content: {},
      redacts: '$approval',
    }),
    room
  );
  mocks.backfill.mockResolvedValueOnce({ events: [removed], repairedEventIds: [] });
  await act(async () => current.refresh());
  expect(cached.isRedacted()).toBe(true);
  expect(current.records).toEqual([]);
  const saved = mocks.persist.mock.lastCall![2] as MatrixEvent[];
  expect(saved.find((item) => item.getId() === '$approval')!.isRedacted()).toBe(true);
});

it('hydrates a late-decrypted edit into the same cached original', async () => {
  const cached = event();
  const encryptedEdit = new MatrixEvent({
    ...event('$edit').event,
    origin_server_ts: 2,
    type: 'm.room.encrypted',
    content: {
      ciphertext: 'late keys',
      'm.relates_to': { rel_type: 'm.replace', event_id: '$approval' },
    },
  });
  await encryptedEdit.attemptDecryption({
    decryptEvent: async () => {
      throw new Error('Missing key');
    },
  } as unknown as CryptoBackend);
  mocks.backfill.mockResolvedValueOnce({
    events: [event(), encryptedEdit],
    repairedEventIds: ['$approval'],
  });
  await mount();
  await act(async () => current.ingestTimeline([cached]));
  expect(cached.getContent().status).toBe('pending');
  await act(async () => {
    await encryptedEdit.attemptDecryption({
      decryptEvent: async () => ({
        clearEvent: {
          type: 'io.mindroom.tool_approval',
          content: {
            'm.relates_to': { rel_type: 'm.replace', event_id: '$approval' },
            'm.new_content': { ...content, status: 'approved' },
          },
        },
      }),
    } as unknown as CryptoBackend);
  });
  expect(cached.getContent().status).toBe('approved');
  expect(current.records[0]!.approval.status).toBe('approved');
  expect(current.error).toBeUndefined();
  expect(mocks.persist.mock.lastCall![2]).toContain(cached);
});

it('keeps foreign approval edits and room redactions out of this thread cache', async () => {
  const own = event();
  const foreign = event('$foreign', { ...content, thread_id: '$another' });
  const foreignEdit = new MatrixEvent({
    ...event('$foreign-edit').event,
    content: {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$foreign' },
      'm.new_content': { ...content, thread_id: '$another', status: 'approved' },
    },
  });
  const foreignRedaction = new MatrixEvent({
    event_id: '$foreign-redaction',
    room_id: room.roomId,
    type: 'm.room.redaction',
    sender: '@mindroom_router:example.org',
    content: {},
    redacts: '$foreign',
  });
  room.getLiveTimeline().getEvents().push(foreign);
  await mount();
  await act(async () => current.ingestTimeline([own, foreignEdit, foreignRedaction]));
  const saved = mocks.persist.mock.lastCall![2] as MatrixEvent[];
  expect(saved.map((item) => item.getId())).toEqual(['$approval']);
  expect(foreign.getContent().status).toBe('pending');
});

it('redacts an undecrypted cached original when its same-ID tombstone is recovered', async () => {
  const cached = new MatrixEvent({
    ...event().event,
    type: 'm.room.encrypted',
    content: {
      ciphertext: 'missing key',
      'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' },
    },
  });
  await mount();
  await act(async () => current.ingestTimeline([cached]));
  const removed = new MatrixEvent({
    ...cached.event,
    content: {},
    unsigned: {
      redacted_because: {
        event_id: '$redaction',
        room_id: room.roomId,
        sender: '@mindroom_router:example.org',
        type: 'm.room.redaction',
        content: {},
        redacts: '$approval',
      } as IEvent,
    },
  });
  mocks.backfill.mockResolvedValueOnce({ events: [removed], repairedEventIds: [] });
  await act(async () => current.refresh());
  expect(cached.isRedacted()).toBe(true);
  expect(current.records).toEqual([]);
});

it('repairs a plaintext origin learned after discovery omitted it', async () => {
  await mount();
  const cached = event();
  const edit = new MatrixEvent({
    ...event('$edit').event,
    origin_server_ts: 2,
    content: {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$approval' },
      'm.new_content': { ...content, status: 'approved' },
    },
  });
  mocks.backfill.mockResolvedValueOnce({ events: [edit], repairedEventIds: ['$approval'] });
  await act(async () => current.ingestTimeline([cached]));
  expect(mocks.backfill).toHaveBeenCalledTimes(2);
  expect(mocks.backfill.mock.calls[1]![4]).toEqual([cached]);
  expect(cached.getContent().status).toBe('approved');
});

it.each(['redaction', 'tombstone'] as const)(
  'keeps an early %s authoritative when a stale cached approval arrives later',
  async (kind) => {
    const cached = event();
    const redaction = new MatrixEvent({
      event_id: '$redaction',
      room_id: room.roomId,
      sender: '@mindroom_router:example.org',
      type: 'm.room.redaction',
      content: {},
      redacts: '$approval',
    });
    const evidence =
      kind === 'redaction'
        ? redaction
        : new MatrixEvent({
            ...event().event,
            content: {},
            unsigned: { redacted_because: redaction.event as IEvent },
          });
    room.getLiveTimeline().getEvents().push(evidence);
    await mount();
    expect(mocks.persist).not.toHaveBeenCalled();
    await act(async () => current.ingestTimeline([cached]));
    expect(current.pendingEventIds.size).toBe(0);
    expect(current.records).toEqual([]);
    expect(cached.isRedacted()).toBe(true);
    const saved = mocks.persist.mock.lastCall![2] as MatrixEvent[];
    expect(saved.find((item) => item.getId() === '$approval')!.isRedacted()).toBe(true);
  }
);

it('publishes an approved replacement attached to a later SDK original', async () => {
  const cached = event();
  await mount();
  await act(async () => current.ingestTimeline([cached]));
  const newer = event();
  const edit = new MatrixEvent({
    ...event('$sdk-edit').event,
    origin_server_ts: 2,
    content: {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$approval' },
      'm.new_content': { ...content, status: 'approved' },
    },
  });
  newer.makeReplaced(edit);
  await act(async () => {
    mx.emit(MatrixEventEvent.Replaced, newer);
  });
  expect(current.records[0]!.approval.status).toBe('approved');
  expect(cached.getContent().status).toBe('approved');
  const saved = serializeEventsForCache(room, mocks.persist.mock.lastCall![2]);
  const reopened = saved.map((raw) => new MatrixEvent(raw));
  hydrateCachedEvents({ room, events: reopened });
  expect(reopened.find((item) => item.getId() === '$approval')!.getContent().status).toBe(
    'approved'
  );
});

it.each(['bundled', 'attached'] as const)(
  'keeps a %s encrypted edit out of approval hydration until its keys arrive',
  async (kind) => {
    const cached = event();
    const approved = new MatrixEvent({
      ...event('$approved').event,
      origin_server_ts: 2,
      content: {
        'm.relates_to': { rel_type: 'm.replace', event_id: '$approval' },
        'm.new_content': { ...content, status: 'approved' },
      },
    });
    cached.makeReplaced(approved);
    const ciphertext = {
      ...event('$encrypted-edit').event,
      origin_server_ts: 3,
      type: 'm.room.encrypted',
      content: {
        ciphertext: 'pending key',
        'm.relates_to': { rel_type: 'm.replace', event_id: '$approval' },
      },
    };
    const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded').mockResolvedValue(undefined);
    await mount();
    await act(async () => current.ingestTimeline([cached]));
    if (kind === 'bundled') cached.setUnsigned({ 'm.relations': { 'm.replace': ciphertext } });
    else cached.makeReplaced(new MatrixEvent(ciphertext));
    await act(async () => current.ingestTimeline([cached]));
    expect(cached.getContent().status).toBe('approved');
    expect(current.records[0]!.approval.status).toBe('approved');
    expect(current.error).toBeUndefined();
    const saved = serializeEventsForCache(room, mocks.persist.mock.lastCall![2]);
    expect(JSON.stringify(saved)).not.toContain('pending key');
    const retained = decrypt.mock.calls.find(([item]) => item.getId() === '$encrypted-edit')?.[0];
    expect(retained).toBeDefined();
    await act(async () => {
      await retained!.attemptDecryption({
        decryptEvent: async () => ({
          clearEvent: {
            ...approved.event,
            event_id: '$encrypted-edit',
            content: {
              ...approved.event.content,
              'm.new_content': { ...content, status: 'denied' },
            },
          },
        }),
      } as unknown as CryptoBackend);
    });
    expect(cached.getContent().status).toBe('denied');
    expect(current.error).toBeUndefined();
  }
);

it('leaves ordinary-message encrypted replacement bundles with their timeline owner', async () => {
  const ordinary = new MatrixEvent({
    ...event('$ordinary').event,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: 'original' },
    unsigned: {
      'm.relations': {
        'm.replace': {
          ...event('$ordinary-edit').event,
          type: 'm.room.encrypted',
          origin_server_ts: 2,
          content: {
            ciphertext: 'ordinary edit',
            'm.relates_to': { rel_type: 'm.replace', event_id: '$ordinary' },
          },
        },
      },
    },
  });
  const frozen = structuredClone(ordinary.event);
  await mount();
  await act(async () => current.ingestTimeline([event(), ordinary]));
  expect(ordinary.event).toEqual(frozen);
  expect(
    (mocks.persist.mock.lastCall![2] as MatrixEvent[]).some((item) => item.getId() === '$ordinary')
  ).toBe(false);
});

it('applies a standalone redaction to a cached ciphertext approval before keys arrive', async () => {
  const cached = new MatrixEvent({
    ...event().event,
    type: 'm.room.encrypted',
    content: {
      ciphertext: 'pending key',
      'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' },
    },
  });
  const redaction = new MatrixEvent({
    event_id: '$redaction',
    room_id: room.roomId,
    sender: '@mindroom_router:example.org',
    type: 'm.room.redaction',
    content: {},
    redacts: '$approval',
  });
  await cached.attemptDecryption({
    decryptEvent: async () => {
      throw new Error('Missing room key');
    },
  } as unknown as CryptoBackend);
  await mount();
  await act(async () => current.ingestTimeline([cached]));
  expect(current.error).toBe('undecryptable');
  await act(async () => current.ingestTimeline([cached, redaction]));
  expect(cached.isRedacted()).toBe(true);
  expect(current.error).toBeUndefined();
  const saved = mocks.persist.mock.lastCall![2] as MatrixEvent[];
  expect(saved.find((item) => item.getId() === '$approval')!.isRedacted()).toBe(true);
});

it('redacts a ciphertext timeline copy when retained approval evidence is already readable', async () => {
  const readable = event();
  mocks.backfill.mockResolvedValueOnce({ events: [readable], repairedEventIds: ['$approval'] });
  await mount();
  const cached = new MatrixEvent({
    ...event().event,
    type: 'm.room.encrypted',
    content: {
      ciphertext: 'pending key',
      'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' },
    },
  });
  const redaction = new MatrixEvent({
    event_id: '$redaction',
    room_id: room.roomId,
    sender: '@mindroom_router:example.org',
    type: 'm.room.redaction',
    content: {},
    redacts: '$approval',
  });
  await act(async () => current.ingestTimeline([cached, redaction]));
  expect(readable.isRedacted()).toBe(true);
  expect(cached.isRedacted()).toBe(true);
  expect(current.records).toEqual([]);
  expect(current.error).toBeUndefined();
});

describe('thread approval provider rescans', () => {
  const nextTask = () =>
    new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  const recordIds = () => current.records.map((record) => record.eventId).sort();

  it('rescans the room and thread once per burst of SDK thread events', async () => {
    await mount();
    // The SDK emits one per event it adds to a thread, e.g. a reconcile's backfill.
    const thread = { events: [event()] };
    const rescans = vi.spyOn(room, 'getThread').mockReturnValue(thread as never);
    const burst = (signal: ThreadEvent.Update | ThreadEvent.NewReply) =>
      act(async () => {
        for (let i = 0; i < 100; i += 1) room.emit(signal, thread as never);
        await nextTask();
      });

    await burst(ThreadEvent.Update);
    expect(rescans).toHaveBeenCalledTimes(1);
    expect(recordIds()).toEqual(['$approval']);

    thread.events.push(event('$second', { ...content, approval_id: 'two' }));
    await burst(ThreadEvent.NewReply);
    expect(rescans).toHaveBeenCalledTimes(2);
    expect(recordIds()).toEqual(['$approval', '$second']);
  });

  it('skips state updates on no-op live events and rescans while still ingesting real approvals', async () => {
    const onRender = vi.fn();
    const message = (id: string) =>
      new MatrixEvent({ ...event(id).event, type: 'm.room.message', content: { body: id } });
    vi.spyOn(room, 'getThread').mockReturnValue({ events: [message('$existing')] } as never);
    await act(async () => {
      renderer = create(
        <React.Profiler id="approvals" onRender={onRender}>
          <ThreadApprovalProvider room={room} threadId="$thread">
            <Probe />
          </ThreadApprovalProvider>
        </React.Profiler>
      );
    });
    onRender.mockClear();

    await act(async () => {
      for (let i = 0; i < 5; i += 1) liveArrive!(message(`$live-${i}`));
      room.emit(ThreadEvent.Update, {} as never);
      await nextTask();
    });
    expect(onRender).not.toHaveBeenCalled();

    await act(async () => {
      liveArrive!(event());
    });
    expect(recordIds()).toEqual(['$approval']);
  });

  it('drops a queued rescan when the provider unmounts', async () => {
    await mount();
    const rescans = vi.spyOn(room, 'getThread');
    room.emit(ThreadEvent.Update, {} as never);
    act(() => renderer.unmount());
    await nextTask();
    expect(rescans).not.toHaveBeenCalled();
  });

  it("leaves a thread's history load running for the other provider of that thread, and the last one cancels it", async () => {
    // The room's page and another view of the room (a plugin's thread view) show one thread.
    const Both = ({ page, view }: { page: boolean; view: boolean }) => (
      <>
        {page && (
          <ThreadApprovalProvider room={room} threadId="$thread">
            {undefined}
          </ThreadApprovalProvider>
        )}
        {view && (
          <ThreadApprovalProvider room={room} threadId="$thread">
            <Probe />
          </ThreadApprovalProvider>
        )}
      </>
    );
    let finish!: (result: { events: MatrixEvent[]; repairedEventIds: string[] }) => void;
    mocks.backfill.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    await act(async () => {
      renderer = create(<Both page view />);
    });
    act(() => renderer.update(<Both page={false} view />));
    expect(mocks.abort).not.toHaveBeenCalled();
    await act(async () => finish({ events: [event()], repairedEventIds: [] }));
    expect(current.records.map((record) => record.eventId)).toEqual(['$approval']);
    // Discovery finished and queued the follow-up repair load for the pending approval.
    expect(current.loading).toBe(true);

    const aborted = mocks.abort.mock.calls.length;
    act(() => renderer.update(<Both page={false} view={false} />));
    expect(mocks.abort).toHaveBeenCalledTimes(aborted + 1);
    // Its last load repairs the pending approval it found.
    expect(mocks.abort).toHaveBeenLastCalledWith(room.roomId, '$thread', 'thread-approval-repair');
  });

  it("cancels a thread view's discovery as it unmounts while the room page's repair of that thread runs", async () => {
    const Both = ({ view }: { view: boolean }) => (
      <>
        <ThreadApprovalProvider room={room} threadId="$thread">
          {undefined}
        </ThreadApprovalProvider>
        {view && (
          <ThreadApprovalProvider room={room} threadId="$thread">
            {undefined}
          </ThreadApprovalProvider>
        )}
      </>
    );
    // The page's discovery finds a pending approval and repairs it; later loads stay running.
    mocks.backfill
      .mockImplementation(() => new Promise(() => undefined))
      .mockResolvedValueOnce({ events: [event()], repairedEventIds: [] });
    await act(async () => {
      renderer = create(<Both view={false} />);
    });
    expect(mocks.backfill).toHaveBeenLastCalledWith(
      mx,
      scheduler,
      room.roomId,
      '$thread',
      [expect.any(MatrixEvent)],
      expect.any(Array)
    );
    await act(async () => renderer.update(<Both view />));
    mocks.abort.mockClear();

    act(() => renderer.update(<Both view={false} />));
    expect(mocks.abort.mock.calls).toEqual([[room.roomId, '$thread', 'thread-approvals']]);
  });

  it('defers approval history backfill while passive and starts it on activation without remounting children', async () => {
    let childMounts = 0;
    function Child() {
      React.useEffect(() => {
        childMounts += 1;
      }, []);
      return null;
    }

    await act(async () => {
      renderer = create(
        <ThreadApprovalProvider room={room} threadId="$thread" passive>
          <Child />
        </ThreadApprovalProvider>
      );
    });
    expect(childMounts).toBe(1);
    expect(mocks.backfill).not.toHaveBeenCalled();

    await act(async () => {
      renderer.update(
        <ThreadApprovalProvider room={room} threadId="$thread" passive={false}>
          <Child />
        </ThreadApprovalProvider>
      );
    });
    expect(childMounts).toBe(1);
    expect(mocks.backfill).toHaveBeenCalledTimes(1);
  });

  it('runs full discovery (not an origins-only repair) on passive activation when a cached approval is already present', async () => {
    const cached = event('$cached-approval');
    room.getLiveTimeline().getEvents().push(cached);
    mocks.backfill.mockImplementationOnce(async () => ({
      events: [cached, event('$older-approval', { ...content, approval_id: 'two' })],
      repairedEventIds: ['$cached-approval', '$older-approval'],
    }));

    await act(async () => {
      renderer = create(
        <ThreadApprovalProvider room={room} threadId="$thread" passive>
          <Probe />
        </ThreadApprovalProvider>
      );
    });
    // Neither discovery nor targeted repair runs while passive.
    expect(mocks.backfill).not.toHaveBeenCalled();

    await act(async () => {
      renderer.update(
        <ThreadApprovalProvider room={room} threadId="$thread" passive={false}>
          <Probe />
        </ThreadApprovalProvider>
      );
    });
    // First backfill on activation must be full thread discovery (`origins === undefined`).
    expect(mocks.backfill).toHaveBeenCalledTimes(1);
    expect(mocks.backfill).toHaveBeenCalledWith(
      mx,
      scheduler,
      room.roomId,
      '$thread',
      undefined,
      expect.arrayContaining([cached])
    );
    expect(current.records.map((record) => record.approval.approvalId)).toEqual(['one', 'two']);
  });

  it('ignores MatrixEventEvent.Replaced for unrelated rooms and ordinary messages', async () => {
    vi.useFakeTimers();
    try {
      await mount();
      const liveSpy = vi.spyOn(room, 'getLiveTimeline');
      liveSpy.mockClear();

      const plainInRoom = new MatrixEvent({
        event_id: '$plain',
        room_id: room.roomId,
        sender: '@mindroom_router:example.org',
        type: 'm.room.message',
        content: { msgtype: 'm.text', body: 'streaming chunk' },
      });
      const approvalOtherRoom = new MatrixEvent({
        ...event('$other-approval').event,
        room_id: '!other:example.org',
      });

      act(() => {
        mx.emit(MatrixEventEvent.Replaced, plainInRoom);
        mx.emit(MatrixEventEvent.Replaced, approvalOtherRoom);
        vi.runAllTimers();
      });
      expect(liveSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
