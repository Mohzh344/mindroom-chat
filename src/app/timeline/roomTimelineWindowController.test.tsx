// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import {
  DIRECT_ROOM_TIMELINE_FILTER_STATE,
  NATURAL_ROOM_TIMELINE_FILTER_STATE,
} from '../event-store/timeline/roomTimelineViewState';
import { makeSpaceThreadEntry } from '../threads/all/allThreads.test.shared';
import { useRoomTimelineWindowController } from './roomTimelineWindowController';

type HookProps = Pick<
  Parameters<typeof useRoomTimelineWindowController>[0],
  'eventId' | 'threadFilterState' | 'mode'
>;

afterEach(cleanup);

it('keeps natural paging coordinates when a root is hidden and preserves direct targets', () => {
  const roomId = '!garden:example.org';
  const userId = '@gardener:example.org';
  const client = createClient({ baseUrl: 'https://example.org', userId });
  const room = new Room(roomId, client, userId);
  const root = '$lavender';
  const record = makeSpaceThreadEntry({ roomId, threadRootId: root }).threadRecord;
  record.status.isIgnored = true;
  const renderableEvents = [root, '$sage'].map(
    (event_id) => new MatrixEvent({ event_id, type: 'm.room.message', room_id: roomId })
  );
  const renderableEventEntries = renderableEvents.map((event, absoluteIndex) => ({
    event,
    absoluteIndex,
  }));
  const getThreads = vi.spyOn(room, 'getThreads');
  const { result, rerender } = renderHook<
    ReturnType<typeof useRoomTimelineWindowController>,
    HookProps
  >(
    ({ eventId, threadFilterState, mode }) =>
      useRoomTimelineWindowController({
        mode,
        eventId,
        threadFilterState,
        normalThreadRecordMap: new Map([[root, record]]),
        filteredRoomThreadActive: false,
        filteredRoomOverviewOrderActive: false,
        overviewRefreshCounter: 0,
        overviewThreadRootIds: [],
        renderableEventEntries,
        renderableEvents,
        room,
        roomSurfaceEventEntries: renderableEventEntries,
        roomThreadListThreads: [],
        prefetchDepth: 2,
        threadReplyCountMap: new Map(),
        threadResolutionMap: new Map(),
        timeline: { linkedTimelines: [], range: { start: 1, end: 2 } },
      }),
    {
      initialProps: {
        eventId: undefined,
        threadFilterState: NATURAL_ROOM_TIMELINE_FILTER_STATE,
        mode: 'rows-and-prewarm',
      },
    }
  );
  expect(result.current.threadFilteredEvents).toBe(renderableEvents);
  expect(result.current.activeTimelineRange).toEqual({ start: 1, end: 2 });
  expect(result.current.naturalHiddenThreadRootIds).toEqual(new Set([root]));

  expect(getThreads).toHaveBeenCalled();
  getThreads.mockClear();
  rerender({
    eventId: undefined,
    threadFilterState: NATURAL_ROOM_TIMELINE_FILTER_STATE,
    mode: 'rows',
  });
  expect(result.current.threadFilteredEvents).toBe(renderableEvents);
  expect(result.current.priorityThreadSeedPrewarmRoots).toEqual([]);
  expect(getThreads).not.toHaveBeenCalled();

  rerender({
    eventId: undefined,
    threadFilterState: NATURAL_ROOM_TIMELINE_FILTER_STATE,
    mode: 'none',
  });
  expect(result.current.threadFilteredEvents).toEqual([]);
  expect(result.current.naturalHiddenThreadRootIds.size).toBe(0);
  expect(getThreads).not.toHaveBeenCalled();

  rerender({
    eventId: root,
    threadFilterState: NATURAL_ROOM_TIMELINE_FILTER_STATE,
    mode: 'rows-and-prewarm',
  });
  expect(result.current.naturalHiddenThreadRootIds.size).toBe(0);
  rerender({
    eventId: undefined,
    threadFilterState: DIRECT_ROOM_TIMELINE_FILTER_STATE,
    mode: 'rows-and-prewarm',
  });
  expect(result.current.naturalHiddenThreadRootIds.size).toBe(0);
});
