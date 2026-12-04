// @vitest-environment jsdom
import { EventEmitter } from 'events';
import { act, renderHook } from '@testing-library/react';
import {
  createClient,
  MatrixEvent,
  ReceiptType,
  RelationType,
  Room,
  RoomEvent,
} from 'matrix-js-sdk';
import type { EventTimelineSet } from 'matrix-js-sdk/lib/models/event-timeline-set';
import { synthesizeReceipt } from 'matrix-js-sdk/lib/models/read-receipt';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { describe, expect, it, vi } from 'vitest';
import { markThreadFinishAsRead } from '../notifications/readReceipts';
import { readThreadSignals } from '../threads/cross-room/threadSignals';
import { EMPTY_TURN_FOLD_VIEW, viewThreadTurnFolds } from './threadTurnFolds';
import type { TimelineListLedger } from './TimelineViewport';
import { threadReplyAboveCandidates, useThreadReplyAbove } from './useThreadReplyAbove';

const VIEWER = '@reader:example.org';
const ROOM_ID = '!reply-above:example.org';

const event = (id: string, ts: number, content = {}) =>
  new MatrixEvent({
    type: 'm.room.message',
    event_id: id,
    room_id: ROOM_ID,
    sender: '@mindroom_scout:example.org',
    origin_server_ts: ts,
    content: {
      msgtype: 'm.text',
      body: id,
      'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      ...content,
    },
  });

const edit = (reply: MatrixEvent, id: string, ts: number, status?: string) =>
  reply.makeReplaced(
    event(id, ts, {
      'm.relates_to': { rel_type: 'm.replace', event_id: reply.getId() },
      'm.new_content': { msgtype: 'm.text', body: 'Revised', 'io.mindroom.stream_status': status },
    })
  );

const options = {
  threadId: '$root',
  indexOffset: 1,
  timelineSet: {
    relations: { getChildEventsForEvent: () => undefined },
  } as unknown as EventTimelineSet,
  isHidden: (row: MatrixEvent) => row.getId() === '$plugin-hidden',
  folds: EMPTY_TURN_FOLD_VIEW,
};

const stream = () => event('$reply', 100, { 'io.mindroom.stream_status': 'streaming' });
const mid = event('$mid', 110);

const offscreenViewport = () => {
  const scroller = document.createElement('div');
  const inner = scroller.appendChild(document.createElement('div'));
  Object.defineProperty(scroller, 'clientHeight', { value: 300 });
  scroller.style.scrollPaddingTop = '20px';
  scroller.getBoundingClientRect = () => new DOMRect(0, 0, 200, 300);
  inner.getBoundingClientRect = () => new DOMRect(0, -200, 200, 550);
  const elementsCache = new Map<string, Element>();
  const list = {
    ledger: { virtualInnerRef: { current: inner } },
    virtualizer: { elementsCache, measurementsCache: [undefined, { key: '$reply', end: 110 }] },
  } as unknown as TimelineListLedger;
  return { scroller, inner, elementsCache, list };
};

const mountRow = (
  { inner, elementsCache }: ReturnType<typeof offscreenViewport>,
  id: string,
  y: number,
  isBreak = false
) => {
  const tile = inner.appendChild(document.createElement('div'));
  elementsCache.set(id, tile);
  const row = isBreak ? tile : tile.appendChild(document.createElement('div'));
  if (!isBreak) row.dataset.messageId = id;
  row.getBoundingClientRect = () => new DOMRect(0, y, 200, 30);
  return row;
};

const renderViewport = (
  viewport: ReturnType<typeof offscreenViewport>,
  events: MatrixEvent[],
  overrides?: Partial<Parameters<typeof useThreadReplyAbove>[0]>
) => {
  const onVisibleFinish = vi.fn();
  const hook = renderHook(() =>
    useThreadReplyAbove({
      ...options,
      viewKey: '$thread',
      enabled: true,
      viewerId: VIEWER,
      scrollElement: viewport.scroller,
      list: viewport.list,
      events,
      onVisibleFinish,
      ...overrides,
    })
  );
  return { ...hook, onVisibleFinish };
};

const setupBundledFinish = async (corrected = false) => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: VIEWER });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const requests = vi.spyOn(mx.http, 'authedRequest').mockResolvedValue({ chunk: [] });
  const room = new Room(ROOM_ID, mx, VIEWER);
  mx.store.storeRoom(room);
  const root = event('$root', 10, { 'm.relates_to': undefined });
  const reply = stream();
  const below = event('$below', 110);
  edit(reply, '$finish', 120, 'completed');
  const finish = reply.replacingEvent()!;
  if (corrected) edit(reply, '$correction', 130);
  reply.setUnsigned({ 'm.relations': { [RelationType.Replace]: reply.replacingEvent()!.event } });
  reply.makeReplaced(corrected ? finish : undefined);
  room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false });
  const previousSupport = Thread.hasServerSideSupport;
  Thread.hasServerSideSupport = FeatureSupport.Stable;
  let thread: Thread;
  try {
    thread = room.createThread('$root', root, [reply, below], false);
    await vi.waitFor(() => expect(thread.findEventById('$below')).toBe(below));
  } finally {
    Thread.hasServerSideSupport = previousSupport;
  }
  const read = (id: string, ts: number) =>
    room.addReceipt(
      new MatrixEvent({
        type: 'm.receipt',
        room_id: ROOM_ID,
        content: { [id]: { [ReceiptType.Read]: { [VIEWER]: { ts, thread_id: '$root' } } } },
      })
    );
  read('$earlier', 90); // The reader has already used scoped receipts in this room.
  const pending: Promise<void>[] = [];
  const onVisibleFinish = vi.fn((editToRead: MatrixEvent) => {
    // Allow a second call so the test detects a regression without recursing forever.
    if (pending.length < 2) pending.push(markThreadFinishAsRead(mx, thread, editToRead, false));
  });
  const flush = async () => {
    for (const send of pending) await send;
  };
  const unread = () => readThreadSignals(room, '$root', VIEWER).newCount;
  const outgoing = () =>
    requests.mock.calls.filter(([, path]) => String(path).includes('/receipt/'));
  return { room, thread, reply, below, read, unread, outgoing, onVisibleFinish, flush };
};

describe('a reply above newer rows', () => {
  it('ranks a finish after a newer row but never shows historical or hidden replies', () => {
    const reply = stream();
    const hidden = event('$plugin-hidden', 140);
    const candidates = (...events: MatrixEvent[]) =>
      threadReplyAboveCandidates({ ...options, events });
    expect(candidates(reply, hidden)).toEqual([]);
    expect(candidates(reply, mid)).toMatchObject([
      { replyId: '$reply', kind: 'streaming', index: 1 },
    ]);
    edit(reply, '$finish', 120, 'interrupted');
    const other = event('$other', 105, { 'io.mindroom.stream_status': 'streaming' });
    edit(hidden, '$hidden-finish', 150, 'completed');
    expect(candidates(reply, other, mid, hidden)).toMatchObject([
      { replyId: '$reply', kind: 'stopped', canNotify: true, ts: 120 },
      { replyId: '$other', kind: 'streaming' },
    ]);
    expect(candidates(reply, mid, event('$same-time', 120))).toMatchObject([{ canNotify: false }]);
    const newer = event('$newer', 130);
    reply.setUnsigned({ 'm.relations': { [RelationType.Replace]: reply.replacingEvent()!.event } });
    edit(reply, '$typo', 140);
    const [candidate] = candidates(reply, mid, newer);
    expect(candidate).toMatchObject({ canNotify: false, ts: 120 });
    expect(candidate && 'finish' in candidate && candidate.finish.getId()).toBe('$finish');
  });

  it('suppresses receipts on or beyond the finish, but not on an older reply', () => {
    const reply = stream();
    edit(reply, '$finish', 120, 'error');
    const { scroller, inner, elementsCache, list } = offscreenViewport();
    const getReadReceiptForUserId = vi.fn<
      () => { eventId: string; data: { thread_id: string } } | undefined
    >(() => ({ eventId: '$finish', data: { thread_id: '$root' } }));
    const later = event('$later', 130);
    const getEventReadUpTo = vi.fn(() => '$later');
    const thread = {
      getReadReceiptForUserId,
      getEventReadUpTo,
      events: [mid, later],
    } as unknown as Thread;
    const onVisibleFinish = vi.fn();
    const { result, rerender, unmount } = renderHook(
      ({ viewKey }) =>
        useThreadReplyAbove({
          ...options,
          viewKey,
          enabled: true,
          viewerId: VIEWER,
          scrollElement: scroller,
          thread,
          list,
          events: [reply, mid],
          onVisibleFinish,
        }),
      { initialProps: { viewKey: '$read' } }
    );
    expect(result.current.shown).toBeUndefined();
    getReadReceiptForUserId.mockReturnValue(undefined);
    rerender({ viewKey: '$later-read' });
    expect(result.current.shown).toBeUndefined();
    getEventReadUpTo.mockReturnValue('$mid');
    rerender({ viewKey: '$unread' });
    expect(result.current.shown).toMatchObject({ kind: 'failed' });
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    document.body.append(scroller);
    try {
      act(() => result.current.clear());
      expect(result.current.shown).toBeUndefined();
      expect(onVisibleFinish).not.toHaveBeenCalled();
      const row = inner
        .appendChild(document.createElement('div'))
        .appendChild(document.createElement('div'));
      row.dataset.messageId = '$reply';
      elementsCache.set('$reply', row.parentElement!);
      row.getBoundingClientRect = () => new DOMRect(0, 0, 200, 20);
      act(() => {
        scroller.dispatchEvent(new Event('scroll'));
      });
      expect(onVisibleFinish).not.toHaveBeenCalled();
      row.getBoundingClientRect = () => new DOMRect(0, 1, 200, 20);
      act(() => {
        scroller.dispatchEvent(new Event('scroll'));
      });
      expect(onVisibleFinish).toHaveBeenCalledWith(reply.replacingEvent());
    } finally {
      focus.mockRestore();
      unmount();
      scroller.remove();
    }
  });

  it('refreshes coverage as soon as the reader’s receipt arrives, without scrolling', () => {
    const viewerId = '@reader:example.org';
    const room = new EventEmitter();
    const reply = stream();
    edit(reply, '$finish', 120, 'completed');
    const later = event('$later', 130);
    const getEventReadUpTo = vi.fn(() => '$mid');
    const thread = {
      room,
      getEventReadUpTo,
      getReadReceiptForUserId: () => undefined,
      events: [mid, later],
    } as unknown as Thread;
    const { scroller, list } = offscreenViewport();
    const onVisibleFinish = vi.fn();
    const { result, unmount } = renderHook(() =>
      useThreadReplyAbove({
        ...options,
        viewKey: '$thread',
        enabled: true,
        viewerId,
        scrollElement: scroller,
        thread,
        list,
        events: [reply, mid],
        onVisibleFinish,
      })
    );
    expect(result.current.shown).toMatchObject({ finishId: '$finish' });
    getEventReadUpTo.mockReturnValue('$later');
    const receive = (userId: string) =>
      act(() => {
        room.emit(RoomEvent.Receipt, synthesizeReceipt(userId, later, ReceiptType.Read), room);
      });
    receive('@neighbor:example.org');
    expect(result.current.shown).toBeDefined();
    receive(viewerId);
    expect(result.current.shown).toBeUndefined();
    expect(onVisibleFinish).not.toHaveBeenCalled();
    unmount();
    expect(room.listenerCount(RoomEvent.Receipt)).toBe(0);
  });

  it('dispatches once when the SDK emits a receipt but rejects its local echo', async () => {
    const { room, thread, reply, below, read, outgoing, onVisibleFinish, flush } =
      await setupBundledFinish();
    expect(thread.findEventById('$finish')).toBeUndefined();
    read('$below', 140); // The receipt was taken later than the bundled edit's timestamp.
    const reentered = vi.fn();
    room.on(RoomEvent.Receipt, reentered);
    const viewport = offscreenViewport();
    document.body.append(viewport.scroller);
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const { result, unmount } = renderViewport(viewport, [reply, below], {
      thread,
      onVisibleFinish,
    });
    try {
      expect(result.current.shown).toMatchObject({ finishId: '$finish' });
      mountRow(viewport, '$reply', 50);
      await act(async () => {
        viewport.scroller.dispatchEvent(new Event('scroll'));
        await flush();
      });
      expect(reentered).toHaveBeenCalledOnce();
      expect(thread.getReadReceiptForUserId(VIEWER)?.eventId).toBe('$below');
      expect(onVisibleFinish).toHaveBeenCalledOnce();
      expect(outgoing()).toHaveLength(1);
    } finally {
      room.removeListener(RoomEvent.Receipt, reentered);
      focus.mockRestore();
      unmount();
      viewport.scroller.remove();
    }
  });

  it('a receipt naming the bundled correction clears the pill and Activity', async () => {
    const { thread, reply, below, read, unread, onVisibleFinish } = await setupBundledFinish(true);
    expect(thread.findEventById('$correction')).toBeUndefined();
    const viewport = offscreenViewport();
    document.body.append(viewport.scroller);
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const { result, unmount } = renderViewport(viewport, [reply, below], {
      thread,
      onVisibleFinish,
    });
    try {
      expect(result.current.shown).toMatchObject({ finishId: '$finish' });
      act(() => read('$correction', 150));
      expect(unread()).toBe(0);
      expect(result.current.shown).toBeUndefined();
      mountRow(viewport, '$reply', 50);
      act(() => {
        viewport.scroller.dispatchEvent(new Event('scroll'));
      });
      expect(onVisibleFinish).not.toHaveBeenCalled();
    } finally {
      focus.mockRestore();
      unmount();
      viewport.scroller.remove();
    }
  });

  it.each(['view', 'dismiss'])(
    'preserves the choice to %s after reading the intervening reply',
    async (action) => {
      const { thread, reply, below, read, unread, onVisibleFinish, outgoing, flush } =
        await setupBundledFinish();
      const viewport = offscreenViewport();
      document.body.append(viewport.scroller);
      const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
      const { result, unmount } = renderViewport(viewport, [reply, below], {
        thread,
        onVisibleFinish,
      });
      const scroll = () => {
        viewport.scroller.dispatchEvent(new Event('scroll'));
      };
      try {
        expect(unread()).toBe(2);
        expect(result.current.shown).toMatchObject({ finishId: '$finish' });
        act(() => result.current.clear()); // Both buttons hide the notice immediately.
        if (action === 'view') {
          const row = mountRow(viewport, '$reply', 50);
          act(scroll); // The finish is visible, but the unread reply below is not.
          row.getBoundingClientRect = () => new DOMRect(0, -50, 200, 30);
          act(scroll);
        }
        expect(onVisibleFinish).not.toHaveBeenCalled();
        await act(async () => {
          mountRow(viewport, '$below', 210);
          read('$below', 115);
          expect(unread()).toBe(1);
          await flush();
        });
        if (action === 'view') {
          expect(onVisibleFinish).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ event: expect.objectContaining({ event_id: '$finish' }) })
          );
          expect(outgoing()).toHaveLength(1);
          expect(unread()).toBe(0);
        } else {
          expect(onVisibleFinish).not.toHaveBeenCalled();
          expect(outgoing()).toHaveLength(0);
          expect(unread()).toBe(1);
        }
        expect(result.current.shown).toBeUndefined();
      } finally {
        focus.mockRestore();
        unmount();
        viewport.scroller.remove();
      }
    }
  );

  it('applies held virtualizer offset only to an unmounted reply', () => {
    const viewport = offscreenViewport();
    const { scroller, inner, list } = viewport;
    inner.getBoundingClientRect = () => new DOMRect(0, -70, 200, 550);
    document.body.append(scroller);
    const { result, rerender, unmount } = renderViewport(viewport, [stream(), mid]);
    try {
      expect(result.current.shown).toBeUndefined(); // Estimated end: 40, below the top inset (20).
      Object.assign(list.virtualizer, { _holdOffset: 40 });
      rerender();
      expect(result.current.shown).toMatchObject({ replyId: '$reply' });

      mountRow(viewport, '$reply', 5); // The real end (35) already includes the held offset.
      rerender();
      expect(result.current.shown).toBeUndefined();
    } finally {
      unmount();
      scroller.remove();
    }
  });

  it.each(['mounted off-screen', 'unmounted'])(
    'does not read intervening replies that are %s',
    (mode) => {
      const viewport = offscreenViewport();
      const { scroller } = viewport;
      document.body.append(scroller);
      mountRow(viewport, '$reply', 50);
      const offscreen = mode === 'mounted off-screen' ? mountRow(viewport, '$mid', 350) : undefined;
      const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
      const reply = stream();
      edit(reply, '$finish', 120, 'completed');
      const { onVisibleFinish, rerender, unmount } = renderViewport(viewport, [reply, mid]);
      try {
        expect(onVisibleFinish).not.toHaveBeenCalled();
        const visible = offscreen ?? mountRow(viewport, '$mid', 180);
        visible.getBoundingClientRect = () => new DOMRect(0, 180, 200, 30);
        rerender();
        expect(onVisibleFinish).toHaveBeenCalledExactlyOnceWith(reply.replacingEvent());
      } finally {
        focus.mockRestore();
        unmount();
        scroller.remove();
      }
    }
  );

  it.each([false, true])(
    'allows past a read row unless it has an unread finish (%s)',
    (hasFinish) => {
      const viewport = offscreenViewport();
      const { scroller } = viewport;
      document.body.append(scroller);
      mountRow(viewport, '$reply', 50);
      const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
      const reply = stream();
      const other = event('$other', 110);
      edit(reply, '$finish', 120, 'completed');
      if (hasFinish) edit(other, '$other-finish', 115, 'completed');
      const thread = {
        id: '$root',
        events: [reply, other],
        getEventReadUpTo: () => '$other',
        getReadReceiptForUserId: () => undefined,
      } as unknown as Thread;
      const { onVisibleFinish, unmount } = renderViewport(viewport, [reply, other], { thread });
      try {
        if (hasFinish) expect(onVisibleFinish).not.toHaveBeenCalled();
        else expect(onVisibleFinish).toHaveBeenCalledExactlyOnceWith(reply.replacingEvent());
      } finally {
        focus.mockRestore();
        unmount();
        scroller.remove();
      }
    }
  );

  it.each([0, 1])(
    'reads a finish represented by a closed, visible turn break (reply %s)',
    (finishedAt) => {
      const viewport = offscreenViewport();
      const { scroller } = viewport;
      document.body.append(scroller);
      mountRow(viewport, '$a', 50, true);
      mountRow(viewport, '$c', 150);
      const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
      const replies = [event('$a', 100), event('$b', 105), event('$c', 110)];
      const reply = replies[finishedAt]!;
      edit(reply, '$finish', 120, 'completed');
      const folds = viewThreadTurnFolds(
        [{ key: '$turn', hiddenIds: ['$a', '$b'], count: 2 }],
        () => false
      );
      const { result, onVisibleFinish, unmount } = renderViewport(viewport, replies, { folds });
      try {
        expect(result.current.shown).toBeUndefined();
        expect(onVisibleFinish).toHaveBeenCalledExactlyOnceWith(reply.replacingEvent());
      } finally {
        focus.mockRestore();
        unmount();
        scroller.remove();
      }
    }
  );

  it('reads a finish from post-commit geometry, including the last row when it mounts', () => {
    const reply = stream();
    edit(reply, '$finish', 120, 'completed');
    const scroller = document.body.appendChild(document.createElement('div'));
    const inner = scroller.appendChild(document.createElement('div'));
    const tile = inner.appendChild(document.createElement('div'));
    const elementsCache = new Map([['$reply', tile]]);
    Object.defineProperty(scroller, 'clientHeight', { value: 300 });
    scroller.getBoundingClientRect = () => new DOMRect(0, 0, 200, 300);
    const list = {
      ledger: { virtualInnerRef: { current: inner } },
      virtualizer: {
        elementsCache,
        measurementsCache: [],
      },
    } as unknown as TimelineListLedger;
    const onVisibleFinish = vi.fn();
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const { rerender, unmount } = renderHook(() =>
      useThreadReplyAbove({
        ...options,
        viewKey: '$thread',
        enabled: true,
        viewerId: VIEWER,
        scrollElement: scroller,
        list,
        events: [reply],
        onVisibleFinish,
      })
    );
    try {
      expect(onVisibleFinish).not.toHaveBeenCalled();
      const row = tile.appendChild(document.createElement('div'));
      row.dataset.messageId = '$reply';
      row.getBoundingClientRect = () => new DOMRect(0, 100, 200, 50);
      rerender();
      expect(onVisibleFinish).toHaveBeenCalledWith(reply.replacingEvent());
    } finally {
      focus.mockRestore();
      unmount();
      scroller.remove();
    }
  });
});
