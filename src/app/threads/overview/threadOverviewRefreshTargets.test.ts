import { describe, expect, it } from 'vitest';
import { MessageEvent } from '../../matrix/types/room';
import { resolveThreadOverviewRefreshTargets } from './threadOverviewRefreshTargets';
import type { TimelineEventEntry } from '../../event-store/timeline/roomTimelineEvents';

const makeEvent = (eventId: string, isThreadRoot = true, msgtype = 'm.text') =>
  ({
    getId: () => eventId,
    getContent: () => ({ body: eventId, msgtype }),
    getRelation: () => undefined,
    getTs: () => 1,
    getType: () => MessageEvent.RoomMessage,
    isRedacted: () => false,
    isThreadRoot,
    threadRootId: undefined,
  }) as never;

const makeEntry = (
  eventId: string,
  absoluteIndex: number,
  isThreadRoot = true,
  msgtype = 'm.text'
): TimelineEventEntry => ({
  absoluteIndex,
  event: makeEvent(eventId, isThreadRoot, msgtype),
});

const room = {
  getThread: () => null,
} as never;

describe('resolveThreadOverviewRefreshTargets', () => {
  it('combines visible range roots with overview roots and preserves order', () => {
    const targets = resolveThreadOverviewRefreshTargets({
      activeTimelineRange: { start: 1, end: 3 },
      overviewThreadRootIds: ['$newer', '$visible', '$older'],
      limit: 4,
      newestFirst: true,
      room,
      threadFilteredEventEntries: [
        makeEntry('$before', 0),
        makeEntry('$visible', 1),
        makeEntry('$notice', 2, false, 'm.notice'),
        makeEntry('$after', 3),
      ],
      threadId: undefined,
      threadReplyCountMap: new Map(),
      threadResolutionMap: new Map(),
    });

    expect(targets).toEqual(['$visible', '$newer', '$older']);
  });

  it.each([true, false])(
    'targets the newest 12 visible roots (newest first: %s)',
    (newestFirst) => {
      const rankedIds = Array.from({ length: 24 }, (_, index) => `$rank-${index + 1}`);
      const displayedIds = newestFirst ? rankedIds : rankedIds.toReversed();
      const options = {
        activeTimelineRange: { start: 1, end: 25 },
        overviewThreadRootIds: [],
        limit: 12,
        newestFirst,
        room,
        threadFilteredEventEntries: ['$outside', ...displayedIds].map((id, index) =>
          makeEntry(id, index)
        ),
        threadId: undefined,
        threadReplyCountMap: new Map(),
        threadResolutionMap: new Map(),
      };

      expect(resolveThreadOverviewRefreshTargets(options)).toEqual(rankedIds.slice(0, 12));
    }
  );

  it('uses the newest 12 ordered Compact cards without timeline rows', () => {
    const displayedIds = Array.from({ length: 24 }, (_, index) => `$card-${index + 1}`);
    const targets = resolveThreadOverviewRefreshTargets({
      activeTimelineRange: { start: 0, end: 0 },
      overviewThreadRootIds: displayedIds,
      limit: 12,
      newestFirst: true,
      room,
      threadId: undefined,
      threadReplyCountMap: new Map(),
      threadResolutionMap: new Map(),
    });

    expect(targets).toEqual(displayedIds.slice(0, 12));
  });

  it('returns no room-overview refresh targets while inside a thread', () => {
    const targets = resolveThreadOverviewRefreshTargets({
      activeTimelineRange: { start: 0, end: 1 },
      overviewThreadRootIds: ['$root'],
      limit: 3,
      newestFirst: true,
      room,
      threadFilteredEventEntries: [makeEntry('$visible', 0)],
      threadId: '$thread',
      threadReplyCountMap: new Map(),
      threadResolutionMap: new Map(),
    });

    expect(targets).toEqual([]);
  });
});
