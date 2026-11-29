import { useMemo } from 'react';
import { atom, useAtomValue } from 'jotai';
import { selectAtom } from 'jotai/utils';
import type { Room } from 'matrix-js-sdk';
import type { ThreadRecord } from '../../event-store/threads/types';
import { roomToUnreadAtom } from '../../matrix/state/roomToUnread';
import type { Unread } from '../../matrix/types/room';
import { noEntriesAtom, roomEntriesAtom } from '../cross-room/roomThreadEntries';
import { getThreadSignalsReader } from '../cross-room/threadSignalsReader';
import {
  buildCompactThreadSections,
  type CompactThreadSectionId,
} from './compactThreadSections';
import { useQuietClock, useQuietClockDeadline } from './useQuietClock';

const noUnreadAtom = atom<Unread | undefined>(() => undefined);

const sameUnread = (left: Unread | undefined, right: Unread | undefined): boolean =>
  left === right ||
  (!!left && !!right && left.total === right.total && left.highlight === right.highlight);

/**
 * The Compact room's listed cards in sections (`buildCompactThreadSections`) while `now` is set,
 * else undefined. `now` is the snooze clock the list was filtered at (`useThreadIndex`), so a
 * thread the selected tab admits when its snooze ends is classified as the tab did; Quiet uses a
 * separate wall-clock timer so read, inactive threads fold automatically without shifting snooze
 * parity.
 */
export const useCompactThreadSections = ({
  room,
  now,
  threadRootIds,
  threadRecordMap,
  pinnedRootIds,
  sectionOrder,
}: {
  room: Room;
  now: number | undefined;
  threadRootIds: string[];
  threadRecordMap: ReadonlyMap<string, ThreadRecord>;
  pinnedRootIds: readonly string[];
  sectionOrder?: readonly CompactThreadSectionId[];
}): ReturnType<typeof buildCompactThreadSections> | undefined => {
  const enabled = now !== undefined;
  const entries = useAtomValue(
    useMemo(() => (enabled ? roomEntriesAtom(room.roomId) : noEntriesAtom), [enabled, room.roomId])
  );
  // Unread counts can change with no index change (e.g. read on another device clearing a mention).
  const roomUnread = useAtomValue(
    useMemo(
      () =>
        enabled
          ? selectAtom(roomToUnreadAtom, (unreads) => unreads.get(room.roomId), sameUnread)
          : noUnreadAtom,
      [enabled, room.roomId]
    )
  );
  const quietClock = useQuietClock(enabled);
  const quietNow = now === undefined ? undefined : Math.max(now, quietClock.now);

  const result = useMemo(() => {
    if (now === undefined || quietNow === undefined) return undefined;
    // The client's shared signals cache, which Activity and the sidebar keep filled.
    const reader = getThreadSignalsReader(room.client);
    return buildCompactThreadSections({
      threadRootIds,
      recordMap: threadRecordMap,
      entryOf: (rootId) => entries.get(rootId),
      signalsOf: (entry) => reader.read(room, entry, room.myUserId, quietNow),
      pinnedRootIds,
      now,
      quietNow,
      sectionOrder,
    });
    // roomUnread only triggers the rebuild; the signals read the counts themselves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    entries,
    now,
    pinnedRootIds,
    quietNow,
    room,
    roomUnread,
    sectionOrder,
    threadRecordMap,
    threadRootIds,
  ]);

  useQuietClockDeadline(quietClock, result?.nextQuietWakeTs);

  return result;
};
