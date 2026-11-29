import { MatrixEvent, type Room } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { getCompactRootEventsNeedingBackfill } from './threadBootstrap';

const root = (id: string, body = 'Thinking...') =>
  new MatrixEvent({
    event_id: id,
    room_id: '!room:example.org',
    sender: '@agent:example.org',
    type: 'm.room.message',
    content: { msgtype: 'm.text', body },
  });

it('selects incomplete copies in root and source order, scanning the input lists once', () => {
  const a = root('$a');
  const b = root('$b');
  const detached = root('$b');
  const listed = root('$a');
  const attempted = root('$a');
  const ready = root('$resolved', 'Done');
  const unrelated = root('$unrelated');
  const readId = vi.spyOn(unrelated, 'getId');
  const room = {
    getThread: (id: string) => (id === '$b' ? { rootEvent: detached } : undefined),
    getUnfilteredTimelineSet: () => ({
      findEventById: (id: string) => (id === '$a' ? attempted : id === '$b' ? b : undefined),
    }),
  } as unknown as Pick<Room, 'getThread' | 'getUnfilteredTimelineSet'>;
  expect(
    getCompactRootEventsNeedingBackfill({
      room,
      roomSurfaceEventEntries: [unrelated, a, root('$a'), b, ready].map((event) => ({ event })),
      threadRootIds: ['$b', '$a', '$resolved'],
      roomThreadListThreads: [
        { id: '$a', rootEvent: listed },
        { id: '$a', rootEvent: a },
      ],
      attemptedEvents: new WeakMap([[attempted, 1]]),
    })
  ).toEqual([
    { threadRootId: '$b', events: [b, detached] },
    { threadRootId: '$a', events: [a, listed] },
  ]);
  expect(readId).toHaveBeenCalledOnce();
});
