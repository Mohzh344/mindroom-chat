import { Activity, StrictMode } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import {
  ClientEvent,
  createClient,
  MatrixEvent,
  ReceiptType,
  Room,
  SyncState,
  type IEvent,
} from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { getThreadUnread } from '../event-store/threads/roomThreadList';
import { buildThreadRecord } from '../event-store/threads/threadRecord';
import { registerNavigationMotion } from '../navigation/motionState';
import { useInitializeOpenThread } from './useInitializeOpenThread';
import { SHOWN_THREAD_DWELL_MS, useInitializeShownThread } from './useInitializeShownThread';

const roomId = '!room:example.org';
const me = '@alice:example.org';
const bob = '@bob:example.org';
const rootId = '$root';

const message = (eventId: string, ts: number, sender = bob, threadRoot?: string): IEvent => ({
  event_id: eventId,
  room_id: roomId,
  sender,
  type: 'm.room.message',
  origin_server_ts: ts,
  unsigned: {},
  content: {
    msgtype: 'm.text',
    body: eventId,
    ...(threadRoot ? { 'm.relates_to': { rel_type: 'm.thread', event_id: threadRoot } } : {}),
  },
});
/** A root as listed by /threads: bob's latest reply at ts 300 is known only from this summary. */
const listedRoot = (count: number): IEvent => ({
  ...message(rootId, 100, me),
  unsigned: {
    'm.relations': {
      'm.thread': {
        count,
        current_user_participated: true,
        latest_event: message('$summary-reply', 300, bob, rootId),
      },
    },
  },
});

const fixture = (createNodeMock: () => unknown = () => ({})) => {
  const requests: string[] = [];
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
  const mx = createClient({
    baseUrl: 'https://example.org',
    userId: me,
    accessToken: 'token',
    timelineSupport: true,
    fetchFn: async (input) => {
      const path = decodeURIComponent(new URL(String(input)).pathname);
      requests.push(path);
      if (path.includes('/event/')) return json(listedRoot(2));
      return json({ chunk: [message('$summary-reply', 300, bob, rootId)], next_batch: 'older' });
    },
  });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const room = new Room(roomId, mx, me, { timelineSupport: true });
  mx.store.storeRoom(room);
  room.processThreadRoots([mx.getEventMapper()(listedRoot(2))], true);
  const thread = room.getThread(rootId)!;
  // Alice read the thread up to ts 200.
  room.addReceipt(
    new MatrixEvent({
      type: 'm.receipt',
      room_id: roomId,
      content: { $read: { [ReceiptType.Read]: { [me]: { thread_id: rootId, ts: 200 } } } },
    })
  );
  const Card = () => <div ref={useInitializeShownThread(roomId, rootId)} />;
  let renderer: ReactTestRenderer | undefined;
  const render = (mode: 'visible' | 'hidden' = 'visible') =>
    act(() => {
      const element = (
        <MatrixClientProvider value={mx}>
          <Activity mode={mode}>
            <Card />
          </Activity>
        </MatrixClientProvider>
      );
      if (renderer) renderer.update(element);
      // Node has no IntersectionObserver, so a mounted card counts as on screen.
      else renderer = create(element, { createNodeMock });
    });
  const unmount = () =>
    act(() => {
      renderer?.unmount();
      renderer = undefined;
    });
  const goLive = (previous = SyncState.Prepared) =>
    act(() => {
      mx.emit(ClientEvent.Sync, SyncState.Syncing, previous);
    });
  const settle = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(SHOWN_THREAD_DWELL_MS);
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
    });
  return { mx, room, thread, requests, render, unmount, goLive, settle };
};

describe('useInitializeShownThread', () => {
  let support: FeatureSupport;
  let unregisterMotion: (() => void) | undefined;
  beforeEach(() => {
    vi.useFakeTimers();
    support = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
  });
  afterEach(() => {
    unregisterMotion?.();
    unregisterMotion = undefined;
    vi.useRealTimers();
    Thread.hasServerSideSupport = support;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('loads a shown thread once after the first live sync', async () => {
    const f = fixture();
    // A summary-only thread already reflects its newest reply in counts and unread state.
    expect(f.thread.length).toBe(2);
    expect(getThreadUnread(f.thread, me)).toBe(true);
    expect(
      buildThreadRecord({ room: f.room, threadRootId: rootId, currentUserId: me }).status.isUnread
    ).toBe(true);

    f.render();
    await f.settle();
    expect(f.requests).toEqual([]);

    f.goLive();
    await f.settle();
    expect(f.thread.initialEventsFetched).toBe(true);
    const loaded = f.requests.length;
    expect(loaded).toBe(2);

    f.render();
    f.unmount();
    f.render();
    f.goLive(SyncState.Syncing);
    await f.settle();
    expect(f.requests).toHaveLength(loaded);

    // A live reply on the shown thread counts once and stays unread.
    await f.room.addLiveEvents([new MatrixEvent(message('$live', 400, bob, rootId))], {
      addToState: false,
    });
    await f.settle();
    expect(f.thread.length).toBe(3);
    expect(f.thread.replyToEvent?.getId()).toBe('$live');
    expect(getThreadUnread(f.thread, me)).toBe(true);
    expect(f.requests).toHaveLength(loaded);
    f.unmount();
  });

  // The viewport observer is shared across cards and persists between mounts.
  let report!: (card: Element, visible: boolean) => void;
  const stubObserver = () =>
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: (entries: Array<Partial<IntersectionObserverEntry>>) => void) {
          report = (target, visible) => callback([{ target, isIntersecting: visible }]);
        }

        observe = vi.fn();

        unobserve = vi.fn();
      }
    );

  it('loads only cards that stay on screen', async () => {
    stubObserver();
    const card = {} as Element;
    const f = fixture(() => card);
    const initialize = vi.spyOn(f.thread, 'initialize').mockReturnValue(undefined);
    f.render();
    f.goLive();
    await f.settle();
    // Rendered below the fold.
    expect(initialize).not.toHaveBeenCalled();

    act(() => report(card, true));
    act(() => report(card, false));
    await f.settle();
    expect(initialize).not.toHaveBeenCalled();

    act(() => report(card, true));
    await f.settle();
    expect(initialize).toHaveBeenCalledOnce();
    f.unmount();
  });

  it('limits shown cards, drops stale work, and lets explicit opens bypass the queue', async () => {
    stubObserver();
    const cards = Array.from({ length: 5 }, () => {
      const element = {} as Element;
      const f = fixture(() => element);
      const initialize = vi.spyOn(f.thread, 'initialize').mockReturnValue(undefined);
      f.render();
      f.goLive();
      return { ...f, element, initialize };
    });
    const first = cards[0]!;
    const second = cards[1]!;
    const hidden = cards[2]!;
    const removed = cards[3]!;
    const waiting = cards[4]!;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    first.initialize.mockReturnValue(pending);
    second.initialize.mockReturnValue(pending);
    await first.settle();
    expect(cards.every(({ initialize }) => initialize.mock.calls.length === 0)).toBe(true);

    act(() => cards.forEach(({ element }) => report(element, true)));
    await first.settle();
    expect(cards.map(({ initialize }) => initialize.mock.calls.length)).toEqual([1, 1, 0, 0, 0]);

    unregisterMotion = registerNavigationMotion(() => true);
    act(() => report(hidden.element, false));
    removed.unmount();
    const Open = () => {
      useInitializeOpenThread(hidden.room, rootId);
      return null;
    };
    let opened!: ReactTestRenderer;
    act(() => {
      opened = create(<Open />);
    });
    expect(hidden.initialize).toHaveBeenCalledOnce();

    release();
    await first.settle();
    expect(waiting.initialize).not.toHaveBeenCalled();
    unregisterMotion();
    await first.settle();
    expect(cards.map(({ initialize }) => initialize.mock.calls.length)).toEqual([1, 1, 1, 0, 1]);

    act(() => opened.unmount());
    cards.forEach((card) => void card.unmount());
  });

  it.each([true, false])(
    'initializes and retries without rendering (IntersectionObserver: %s)',
    async (withObserver) => {
      if (withObserver) stubObserver();
      const f = fixture();
      const card = {} as Element;
      const rendered = vi.fn();
      const root = '$later';
      const Card = () => {
        rendered();
        return <div ref={useInitializeShownThread(roomId, root)} />;
      };
      const tree = () => (
        <MatrixClientProvider value={f.mx}>
          <Card />
        </MatrixClientProvider>
      );
      let renderer!: ReactTestRenderer;
      act(() => {
        renderer = create(tree(), { createNodeMock: () => card });
      });
      expect(rendered).toHaveBeenCalledOnce();
      if (withObserver) act(() => report(card, true));
      f.goLive();
      act(() => {
        f.room.processThreadRoots(
          [f.mx.getEventMapper()({ ...listedRoot(1), event_id: root })],
          true
        );
      });
      const initialize = vi.spyOn(f.room.getThread(root)!, 'initialize').mockReturnValue(undefined);
      expect(rendered).toHaveBeenCalledOnce();

      // An unrelated render now sees the same thread that arrived through ThreadEvent.New.
      const halfDwell = SHOWN_THREAD_DWELL_MS / 2;
      act(() => {
        vi.advanceTimersByTime(halfDwell);
      });
      expect(initialize).not.toHaveBeenCalled();
      act(() => renderer.update(tree()));
      act(() => {
        vi.advanceTimersByTime(halfDwell);
      });
      expect(initialize).toHaveBeenCalledOnce();
      await f.settle();
      expect(initialize).toHaveBeenCalledOnce();

      f.goLive(SyncState.Reconnecting);
      await f.settle();
      expect(initialize).toHaveBeenCalledTimes(2);
      f.goLive(SyncState.Reconnecting);
      act(() => renderer.unmount());
      await f.settle();
      expect(initialize).toHaveBeenCalledTimes(2);
      expect(rendered).toHaveBeenCalledTimes(2);
    }
  );

  it('observes a ref that attaches after an initially missing room appears in StrictMode', async () => {
    const f = fixture();
    const getRoom = vi.spyOn(f.mx, 'getRoom').mockReturnValue(null);
    const initialize = vi.spyOn(f.thread, 'initialize').mockReturnValue(undefined);
    const Card = () => {
      const ref = useInitializeShownThread(roomId, rootId);
      return f.mx.getRoom(roomId) ? <div ref={ref} /> : null;
    };
    const tree = () => (
      <StrictMode>
        <MatrixClientProvider value={f.mx}>
          <Card />
        </MatrixClientProvider>
      </StrictMode>
    );
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(tree(), { createNodeMock: () => ({}) });
    });
    f.goLive();
    await f.settle();
    expect(initialize).not.toHaveBeenCalled();
    getRoom.mockReturnValue(f.room);
    act(() => renderer.update(tree()));
    await f.settle();
    expect(initialize).toHaveBeenCalledOnce();
    act(() => renderer.unmount());
  });

  it('starts a fresh dwell after an Activity hides the card', () => {
    const f = fixture();
    const initialize = vi.spyOn(f.thread, 'initialize').mockReturnValue(undefined);
    const advance = (ms: number) =>
      act(() => {
        vi.advanceTimersByTime(ms);
      });
    f.render();
    f.goLive();
    advance(SHOWN_THREAD_DWELL_MS / 2);
    f.render('hidden');
    advance(SHOWN_THREAD_DWELL_MS);
    expect(initialize).not.toHaveBeenCalled();

    f.render();
    advance(SHOWN_THREAD_DWELL_MS - 1);
    expect(initialize).not.toHaveBeenCalled();
    advance(1);
    expect(initialize).toHaveBeenCalledOnce();
    f.unmount();
  });

  it('skips cards scrolled past and retries a failed load after reconnecting', async () => {
    const f = fixture();
    f.render();
    f.goLive();
    f.unmount();
    await f.settle();
    expect(f.requests).toEqual([]);

    const initialize = vi.spyOn(f.thread, 'initialize').mockReturnValue(undefined);
    f.render();
    await f.settle();
    expect(initialize).toHaveBeenCalledOnce();
    f.goLive(SyncState.Reconnecting);
    await f.settle();
    expect(initialize).toHaveBeenCalledTimes(2);
    f.unmount();
  });
});
