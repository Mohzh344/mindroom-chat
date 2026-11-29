import type { Room } from 'matrix-js-sdk';
import { isZeroReplyStandaloneThreadRootEvent } from '../../event-store/threads/compactThreadRootData';
import {
  buildCrossRoomThreadIndexEntry,
  createCrossRoomThreadEntrySnapshot,
  getCrossRoomThreadIndexKey,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';

export const scanStandaloneThreadEntries = (
  room: Room,
  userId: string
): CrossRoomThreadIndexEntry[] => {
  const entries = new Map<string, CrossRoomThreadIndexEntry>();
  let snapshot: ReturnType<typeof createCrossRoomThreadEntrySnapshot> | undefined;
  (room.getLiveTimeline?.()?.getEvents?.() ?? []).forEach((event) => {
    const eventId = event.getId?.();
    if (!eventId || !isZeroReplyStandaloneThreadRootEvent(event)) return;
    const key = getCrossRoomThreadIndexKey(room.roomId, eventId);
    if (entries.has(key)) return;
    snapshot ??= createCrossRoomThreadEntrySnapshot(room);
    const entry = buildCrossRoomThreadIndexEntry({
      room,
      threadRootId: eventId,
      threadRootEvent: event,
      currentUserId: userId,
      ...snapshot(eventId),
    });
    if (entry) entries.set(key, entry);
  });
  return [...entries.values()];
};

export type StandaloneRoomEntries = { room: Room; entries: CrossRoomThreadIndexEntry[] };

export const mergeMultiRoomThreadEntries = (
  indexed: ReadonlyMap<string, CrossRoomThreadIndexEntry>,
  standalone: ReadonlyMap<string, StandaloneRoomEntries>,
  roomById: Pick<ReadonlyMap<string, Room>, 'has'>,
  ignoredUsers?: ReadonlySet<string>
): CrossRoomThreadIndexEntry[] => {
  const visible = (entry: CrossRoomThreadIndexEntry) =>
    !entry.rootSenderId || !ignoredUsers?.has(entry.rootSenderId);
  const entries: CrossRoomThreadIndexEntry[] = [];
  indexed.forEach((entry) => {
    if (roomById.has(entry.roomId) && visible(entry)) entries.push(entry);
  });
  standalone.forEach(({ entries: roomEntries }, roomId) => {
    if (!roomById.has(roomId)) return;
    roomEntries.forEach((entry) => {
      if (!indexed.has(entry.key) && visible(entry)) entries.push(entry);
    });
  });
  return entries;
};
