import { describe, expect, it } from 'vitest';
import { MatrixEvent, type Room } from 'matrix-js-sdk';
import { getRoomUnreadInfo } from './timelinePagination';

/**
 * A room whose live timeline holds `loaded`, with the reader's receipt on `receiptEventId`; the
 * reader sent the events of `own`, someone else the rest.
 */
const makeRoom = (
  loaded: string[],
  receiptEventId: string | undefined,
  own: string[] = [],
  trailing?: MatrixEvent
) => {
  const timeline = {
    getEvents: () => [
      ...loaded.map((id) => ({
        getId: () => id,
        getSender: () => (own.includes(id) ? '@reader:x' : '@writer:x'),
      })),
      ...(trailing ? [trailing] : []),
    ],
    getNeighbouringTimeline: () => null,
  };
  return {
    myUserId: '@reader:x',
    // As the SDK does: a receipt on an event it has not loaded reads as none.
    getEventReadUpTo: () =>
      receiptEventId && loaded.includes(receiptEventId) ? receiptEventId : null,
    getReadReceiptForUserId: () => (receiptEventId ? { eventId: receiptEventId } : null),
    getUnfilteredTimelineSet: () => ({ getLiveTimeline: () => timeline }),
    getLiveTimeline: () => timeline,
  } as unknown as Room;
};

describe('getRoomUnreadInfo', () => {
  it('points at a loaded read marker', () => {
    expect(getRoomUnreadInfo(makeRoom(['$1', '$2', '$3'], '$2'), true)).toEqual({
      readUptoEventId: '$2',
      inLiveTimeline: true,
      scrollTo: true,
    });
  });

  it('keeps a read marker on an event further back than the loaded rows', () => {
    expect(getRoomUnreadInfo(makeRoom(['$281', '$300'], '$100'))).toEqual({
      readUptoEventId: '$100',
      inLiveTimeline: false,
      scrollTo: false,
    });
  });

  it('has nothing to show when only the reader’s own events follow the marker', () => {
    // Messages the reader sent, or unsent ones a reload put back as local echoes.
    const own = ['~3', '~4'];
    expect(getRoomUnreadInfo(makeRoom(['$1', '$2', ...own], '$2', own))).toBeUndefined();
    expect(getRoomUnreadInfo(makeRoom(['$1', '$2', '$3', '~4'], '$2', ['~4']))).toEqual({
      readUptoEventId: '$2',
      inLiveTimeline: true,
      scrollTo: false,
    });
  });

  it('has nothing to show when the reader read the newest event or has no receipt', () => {
    expect(getRoomUnreadInfo(makeRoom(['$1', '$2'], '$2'))).toBeUndefined();
    expect(getRoomUnreadInfo(makeRoom(['$1', '$2'], undefined))).toBeUndefined();
  });

  it.each(['io.mindroom.scheduled.run', 'm.room.encrypted'])(
    'does not add a New messages marker for a trailing %s silent audit after my message',
    (type) => {
      const afterMyMessage = (content: Record<string, unknown>, eventType = type) =>
        makeRoom(
          ['$read', '$mine'],
          '$read',
          ['$mine'],
          new MatrixEvent({
            event_id: '$later',
            sender: '@writer:x',
            type: eventType,
            content,
          })
        );
      const flagged = afterMyMessage({ 'io.mindroom.silent_scheduled': true });
      expect(getRoomUnreadInfo(flagged, true)).toBeUndefined();
      const genericQuiet = afterMyMessage(
        { 'io.mindroom.suppress_push': true },
        'm.room.encrypted'
      );
      expect(getRoomUnreadInfo(genericQuiet, true)).toEqual({
        readUptoEventId: '$read',
        inLiveTimeline: true,
        scrollTo: true,
      });
    }
  );
});
