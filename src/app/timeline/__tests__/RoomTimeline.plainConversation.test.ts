import React from 'react';
import { act } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import {
  createDefaultThreadFilterState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import {
  create,
  flushAsyncWork,
  getRenderedEventIds,
  makeEvent,
  makeRoom,
  roomThreadOverviewType,
  threadLastActivityTsMapMock,
  wrapWithSyncEngine,
} from '../test-utils/RoomTimeline.test.shared';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';
import type { RoomViewMode } from '../../navigation/roomViewMode';

const ignoredGardenThreads = vi.hoisted(() => ({
  $lavender: { ignored_at: 3, watermark_ts: 1 },
}));
vi.mock('../../preferences/roamingIgnoredThreads', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../preferences/roamingIgnoredThreads')>()),
  useRoomIgnoredThreads: () => ignoredGardenThreads,
}));

/** Three threads sent in order, the oldest with the latest reply. */
const makeThreadRoom = () => {
  const first = makeEvent('$first', { isThreadRoot: true, ts: 1 });
  const second = makeEvent('$second', { isThreadRoot: true, ts: 2 });
  const third = makeEvent('$third', { isThreadRoot: true, ts: 3 });
  threadLastActivityTsMapMock.set(first.getId(), 300);
  threadLastActivityTsMapMock.set(second.getId(), 100);
  threadLastActivityTsMapMock.set(third.getId(), 200);
  return makeRoom({ liveEvents: [first, second, third] });
};

const renderThreadedView = async (
  hasMindroomAgents: boolean,
  threadFilterState: ThreadFilterState = createDefaultThreadFilterState(),
  target: { room?: ReturnType<typeof makeRoom>; eventId?: string; viewMode?: RoomViewMode } = {}
) => {
  const { RoomTimeline } = await import('../RoomTimeline');
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(
      wrapWithSyncEngine(
        React.createElement(RoomTimeline as never, {
          room: target.room ?? makeThreadRoom(),
          hasMindroomAgents,
          summaryMap: new Map(),
          onStoreThreadSummary: vi.fn(),
          threadFilterState,
          threadSortFreezeState: null,
          viewMode: target.viewMode ?? 'threaded',
          ...(target.eventId ? { eventId: target.eventId } : {}),
          editor: {} as never,
        })
      )
    );
    await flushAsyncWork(2);
  });
  return renderer!;
};

importBeforeTests(() => import('../RoomTimeline'));

describe('RoomTimeline threaded view and the filter bar', () => {
  it('sorts the threads by their latest reply under the bar in a room with agents', async () => {
    const renderer = await renderThreadedView(true);

    expect(renderer.root.findAllByType(roomThreadOverviewType as never)).toHaveLength(1);
    expect(getRenderedEventIds(renderer)).toEqual(['$first', '$third', '$second']);
  });

  it('keeps a room without agents in the order it was sent, without the toolbar', async () => {
    const renderer = await renderThreadedView(false);

    expect(renderer.root.findAllByType(roomThreadOverviewType as never)).toHaveLength(0);
    expect(getRenderedEventIds(renderer)).toEqual(['$first', '$second', '$third']);
  });

  it('hides ignored roots in plain Threads, but keeps a linked root and Classic visible', async () => {
    const lavender = Object.assign(makeEvent('$lavender', { isThreadRoot: true, ts: 1 }), {
      isState: () => false,
      isDecryptionFailure: () => false,
      isRelation: () => false,
    });
    const sage = makeEvent('$sage', { isThreadRoot: true, ts: 2 });
    const room = makeRoom({ liveEvents: [lavender, sage] });

    const natural = await renderThreadedView(false, undefined, { room });
    expect(getRenderedEventIds(natural)).toEqual(['$sage']);
    act(() => natural.unmount());
    const linked = await renderThreadedView(false, undefined, { room, eventId: '$lavender' });
    expect(getRenderedEventIds(linked)).toEqual(['$lavender', '$sage']);
    act(() => linked.unmount());
    const classic = await renderThreadedView(false, undefined, { room, viewMode: 'classic' });
    expect(getRenderedEventIds(classic)).toEqual(['$lavender', '$sage']);
    act(() => classic.unmount());
  });

  it('ignores a stored pre-upgrade Compact filter in a plain threaded room', async () => {
    const renderer = await renderThreadedView(false, {
      ...createDefaultThreadFilterState(),
      sortBy: 'lastReply',
      resolved: 'exclude',
      forMe: true,
    });

    expect(renderer.root.findAllByType(roomThreadOverviewType as never)).toHaveLength(0);
    expect(getRenderedEventIds(renderer)).toEqual(['$first', '$second', '$third']);
  });
});
