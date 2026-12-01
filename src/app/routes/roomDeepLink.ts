import {
  EventTimeline,
  MatrixClient,
  MatrixEvent,
  RelationType,
  Room,
  Thread,
} from 'matrix-js-sdk';
import to from 'await-to-js';

export const getTimelineEventById = (
  linkedTimelines: readonly EventTimeline[],
  eventId: string
): MatrixEvent | undefined => {
  for (const timeline of linkedTimelines) {
    const event = timeline.getEvents().find((mEvent) => mEvent.getId() === eventId);
    if (event) {
      return event;
    }
  }

  return undefined;
};

const getRoomEventById = (
  room: Room,
  eventId: string,
  linkedTimelines?: EventTimeline[]
): MatrixEvent | undefined =>
  room.findEventById(eventId) ??
  (linkedTimelines ? getTimelineEventById(linkedTimelines, eventId) : undefined);

const getThreadRootIdForEventTarget = ({
  eventId,
  event,
  room,
  roomThreads,
}: {
  eventId: string;
  event: MatrixEvent | undefined;
  room: Room;
  roomThreads?: Array<Pick<Thread, 'id' | 'rootEvent'>>;
}): string | undefined => {
  const threadRootId = event?.threadRootId;
  if (threadRootId && threadRootId !== eventId) {
    return threadRootId;
  }

  if (event?.isThreadRoot || room.getThread(eventId)) {
    return eventId;
  }

  return roomThreads?.some((thread) => thread.id === eventId) ? eventId : undefined;
};

export const getRoomEventThreadOpenTarget = ({
  eventId,
  room,
  linkedTimelines,
  roomThreads,
}: {
  eventId: string;
  room: Room;
  linkedTimelines?: EventTimeline[];
  roomThreads?: Array<Pick<Thread, 'id' | 'rootEvent'>>;
}):
  | {
      threadId: string;
      eventId?: string;
    }
  | undefined => {
  const targetEvent = getRoomEventById(room, eventId, linkedTimelines);
  const directThreadRootId = getThreadRootIdForEventTarget({
    eventId,
    event: targetEvent,
    room,
    roomThreads,
  });
  if (directThreadRootId) {
    return {
      threadId: directThreadRootId,
      eventId: directThreadRootId === eventId ? undefined : eventId,
    };
  }

  const relatedEventId = targetEvent?.getAssociatedId() ?? targetEvent?.getRelation()?.event_id;
  if (!relatedEventId) return undefined;

  const relatedEvent = getRoomEventById(room, relatedEventId, linkedTimelines);
  const relatedThreadRootId = getThreadRootIdForEventTarget({
    eventId: relatedEventId,
    event: relatedEvent,
    room,
    roomThreads,
  });
  if (!relatedThreadRootId) return undefined;

  return {
    threadId: relatedThreadRootId,
    eventId: relatedThreadRootId === relatedEventId ? undefined : relatedEventId,
  };
};

type RoomEventThreadRedirectMode = {
  classicView: boolean;
  focusEventInRoom?: boolean;
  threadId?: string;
};

export const isRoomEventThreadRedirectActive = ({
  classicView,
  focusEventInRoom,
  threadId,
}: RoomEventThreadRedirectMode): boolean => !classicView && !focusEventInRoom && !threadId;

// The thread an event is in and the event to show there (the one an edit replaces), from the
// relations of the events: of the room's copy of one it holds, else of the server's (cleartext).
export const fetchRoomEventThreadTarget = async (
  mx: Pick<MatrixClient, 'fetchRoomEvent'>,
  room: Pick<Room, 'roomId' | 'findEventById'>,
  eventId: string
): Promise<{ threadId: string; eventId: string } | undefined> => {
  const relationOf = async (id: string) => {
    const loaded = room.findEventById(id);
    const fetched = loaded ? undefined : (await to(mx.fetchRoomEvent(room.roomId, id)))[1];
    const relation = loaded ? loaded.getRelation() : fetched?.content?.['m.relates_to'];
    const relatedId: unknown = relation?.event_id;
    return typeof relatedId === 'string' && relatedId !== id
      ? { type: relation?.rel_type, relatedId }
      : undefined;
  };
  let relation = await relationOf(eventId);
  const target = relation?.type === RelationType.Replace ? relation.relatedId : eventId;
  if (target !== eventId) relation = await relationOf(target);
  return relation?.type === RelationType.Thread
    ? { threadId: relation.relatedId, eventId: target }
    : undefined;
};

export const resolveRoomEventThreadRedirect = ({
  eventId,
  room,
  linkedTimelines,
  roomThreads,
  redirectThreadRoots,
  ...mode
}: RoomEventThreadRedirectMode & {
  eventId: string;
  room: Room;
  linkedTimelines?: EventTimeline[];
  roomThreads?: Array<Pick<Thread, 'id' | 'rootEvent'>>;
  redirectThreadRoots: boolean;
}):
  | {
      threadId: string;
      eventId?: string;
    }
  | undefined => {
  if (!isRoomEventThreadRedirectActive(mode)) return undefined;

  const target = getRoomEventThreadOpenTarget({
    eventId,
    room,
    linkedTimelines,
    roomThreads,
  });
  // Non-Classic views never show replies inline. A root may stay in the room.
  return redirectThreadRoots || target?.eventId !== undefined ? target : undefined;
};
