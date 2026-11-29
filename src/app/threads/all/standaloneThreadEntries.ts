import { getRoomThreadSchedules } from '../../event-store/threads/threadScheduledStatus';
import type { Room } from 'matrix-js-sdk';
import { isZeroReplyStandaloneThreadRootEvent } from '../../event-store/threads/compactThreadRootData';
import {
  buildCrossRoomThreadIndexEntry,
  createCrossRoomThreadEntrySnapshot,
  getCrossRoomThreadIndexKey,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';

export type StandaloneRoomEntries = {
  room: Room;
  entries: CrossRoomThreadIndexEntry[];
  nextScheduleExpiryTs?: number | undefined;
};

export const scanStandaloneThreadEntries = (room: Room, userId: string): StandaloneRoomEntries => {
  const entries = new Map<string, CrossRoomThreadIndexEntry>();
  let schedules: ReturnType<typeof getRoomThreadSchedules> | undefined;
  let snapshot: ReturnType<typeof createCrossRoomThreadEntrySnapshot> | undefined;
  (room.getLiveTimeline?.()?.getEvents?.() ?? []).forEach((event) => {
    const eventId = event.getId?.();
    if (!eventId || !isZeroReplyStandaloneThreadRootEvent(event)) return;
    const key = getCrossRoomThreadIndexKey(room.roomId, eventId);
    if (entries.has(key)) return;
    schedules ??= getRoomThreadSchedules(room);
    snapshot ??= createCrossRoomThreadEntrySnapshot(room, schedules.statusMap);
    const entry = buildCrossRoomThreadIndexEntry({
      room,
      threadRootId: eventId,
      threadRootEvent: event,
      currentUserId: userId,
      ...snapshot(eventId),
    });
    if (entry) entries.set(key, entry);
  });
  const roots = [...entries.values()];
  return {
    room,
    entries: roots,
    nextScheduleExpiryTs: roots.some((entry) => entry.threadRecord.status.scheduledTaskCount)
      ? schedules?.nextExpiryTs
      : undefined,
  };
};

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
