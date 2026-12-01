import { useLayoutEffect, useState } from 'react';
import {
  EventTimeline,
  RoomEvent,
  RoomStateEvent,
  type MatrixEvent,
  type Room,
  type RoomEventHandlerMap,
  type RoomStateEventHandlerMap,
} from 'matrix-js-sdk';

type StateSnapshot = {
  room: Room;
  eventType: string;
  events: MatrixEvent[];
  redacted: boolean[];
};

/** The current state events of `eventType`, one per state key; empty when there are none. */
const takeSnapshot = (room: Room, eventType: string): StateSnapshot => {
  const events =
    room.getLiveTimeline().getState(EventTimeline.FORWARDS)?.getStateEvents(eventType) ?? [];
  return { room, eventType, events, redacted: events.map((event) => event.isRedacted()) };
};

const sameSnapshot = (previous: StateSnapshot, next: StateSnapshot): boolean =>
  previous.room === next.room &&
  previous.eventType === next.eventType &&
  previous.events.length === next.events.length &&
  next.events.every(
    (event, index) =>
      event === previous.events[index] && next.redacted[index] === previous.redacted[index]
  );

/**
 * The room's current state events of `eventType`, read again whenever one of them changes. The
 * array keeps its identity between changes, so callers can key memos and caches on it.
 */
export const useStateEvents = (room: Room, eventType: string): MatrixEvent[] => {
  const [stored, setStored] = useState(() => takeSnapshot(room, eventType));

  // Switching rooms or types reads the new state during render instead of showing the old one.
  const stale = stored.room !== room || stored.eventType !== eventType;
  const snapshot = stale ? takeSnapshot(room, eventType) : stored;
  if (stale) setStored(snapshot);

  useLayoutEffect(() => {
    const refresh = () => {
      const next = takeSnapshot(room, eventType);
      setStored((previous) => (sameSnapshot(previous, next) ? previous : next));
    };
    const handleStateEvent: RoomStateEventHandlerMap[RoomStateEvent.Events] = (event) => {
      if (event.getRoomId() !== room.roomId || event.getType() !== eventType) return;
      refresh();
    };
    // A limited sync replaces the live timeline and with it the current state. The room also passes
    // on each thread's timeline resets, which happen as threads load and leave its state alone.
    const handleReset: RoomEventHandlerMap[RoomEvent.TimelineReset] = (_room, timelineSet) => {
      if (!timelineSet.thread) refresh();
    };
    room.on(RoomStateEvent.Events, handleStateEvent);
    room.on(RoomEvent.TimelineReset, handleReset);
    // Activity disconnects subscriptions while hidden. Re-read before the next visible paint.
    refresh();
    return () => {
      room.removeListener(RoomStateEvent.Events, handleStateEvent);
      room.removeListener(RoomEvent.TimelineReset, handleReset);
    };
  }, [room, eventType]);

  return snapshot.events;
};
