import type { IEvent, MatrixEvent, Room } from 'matrix-js-sdk';
import { createPreferLiveEventMapper, decryptWithoutCacheWriteThrough } from './eventRepository';

/** Map and decrypt a room observation without triggering a separate cache write. */
export const createPreferLiveHydrator = (room: Room, detached?: MatrixEvent) => {
  const { client } = room;
  // A query-held pin can already know an edit even if Room has no copy yet.
  const map = createPreferLiveEventMapper(
    room,
    client.getEventMapper({ decrypt: false }),
    detached
  );
  return async (raw: Partial<IEvent>) => {
    const event = map({ ...raw, room_id: room.roomId });
    await decryptWithoutCacheWriteThrough(client, event);
    const edit = event.replacingEvent();
    if (edit) {
      edit.event.room_id ??= room.roomId;
      await decryptWithoutCacheWriteThrough(client, edit);
    }
    return event;
  };
};
