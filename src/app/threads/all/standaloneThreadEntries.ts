import type { Room } from 'matrix-js-sdk';
import { isZeroReplyStandaloneThreadRootEvent } from '../../event-store/threads/compactThreadRootData';
import {
  getRoomThreadScheduledStatusMap,
  getThreadScheduledStatus,
} from '../../event-store/threads/threadScheduledStatus';
import { roomActiveRuns } from '../../matrix/protocol/activeRunsContract';
import { getRoomThreadTagSnapshotMap } from '../../threads/tags/threadTagSnapshots';
import {
  buildCrossRoomThreadIndexEntry,
  getCrossRoomThreadIndexKey,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';

export const scanStandaloneThreadEntries = (
  room: Room,
  userId: string
): CrossRoomThreadIndexEntry[] => {
  const entries = new Map<string, CrossRoomThreadIndexEntry>();
  let tagSnapshots: ReturnType<typeof getRoomThreadTagSnapshotMap> | undefined;
  let scheduledStatuses: ReturnType<typeof getRoomThreadScheduledStatusMap> | undefined;
  let activeRunThreads: ReadonlySet<string> | undefined;
  (room.getLiveTimeline?.()?.getEvents?.() ?? []).forEach((event) => {
    const eventId = event.getId?.();
    if (!eventId || !isZeroReplyStandaloneThreadRootEvent(event)) return;
    const key = getCrossRoomThreadIndexKey(room.roomId, eventId);
    if (entries.has(key)) return;
    // Compute room-wide snapshots lazily once per scan, not once per event.
    tagSnapshots ??= getRoomThreadTagSnapshotMap(room);
    scheduledStatuses ??= getRoomThreadScheduledStatusMap(room);
    activeRunThreads ??= roomActiveRuns(room).threads;
    const entry = buildCrossRoomThreadIndexEntry({
      room,
      threadRootId: eventId,
      threadRootEvent: event,
      currentUserId: userId,
      tagSnapshot: tagSnapshots.get(eventId) ?? null,
      scheduledStatus: getThreadScheduledStatus(scheduledStatuses, eventId),
      activeRunThreads,
    });
    if (entry) entries.set(key, entry);
  });
  return [...entries.values()];
};

export const mergeMultiRoomThreadEntries = (
  indexed: ReadonlyMap<string, CrossRoomThreadIndexEntry>,
  standalone: ReadonlyMap<string, CrossRoomThreadIndexEntry[]>,
  roomIds: ReadonlySet<string>,
  ignoredUsers?: ReadonlySet<string>
): CrossRoomThreadIndexEntry[] => {
  const visible = (entry: CrossRoomThreadIndexEntry) =>
    !entry.rootSenderId || !ignoredUsers?.has(entry.rootSenderId);
  const entries: CrossRoomThreadIndexEntry[] = [];
  indexed.forEach((entry) => {
    if (roomIds.has(entry.roomId) && visible(entry)) entries.push(entry);
  });
  standalone.forEach((roomEntries, roomId) => {
    if (!roomIds.has(roomId)) return;
    roomEntries.forEach((entry) => {
      if (!indexed.has(entry.key) && visible(entry)) entries.push(entry);
    });
  });
  return entries;
};
