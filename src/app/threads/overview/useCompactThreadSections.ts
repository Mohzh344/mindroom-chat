import { useLayoutEffect, useMemo } from 'react';
import { atom, useAtomValue } from 'jotai';
import { selectAtom } from 'jotai/utils';
import type { Room } from 'matrix-js-sdk';
import type { ThreadRecord } from '../../event-store/threads/types';
import { usePanePaused } from '../../lib/hooks/usePaneCollapsed';
import { roomToUnreadAtom } from '../../matrix/state/roomToUnread';
import type { Unread } from '../../matrix/types/room';
import { noEntriesAtom, roomEntriesAtom } from '../cross-room/roomThreadEntries';
import { getThreadSignalsReader } from '../cross-room/threadSignalsReader';
import { getRoomThreadTagSnapshotMap } from '../tags/threadTagSnapshots';
import {
  buildCompactThreadSections,
  KEEP_EMPTY_NEEDS_YOU,
  type CompactThreadSectionId,
} from './compactThreadSections';
import { useQuietClock, useQuietClockDeadline } from './useQuietClock';

type SectionSnapshot = ReturnType<typeof buildCompactThreadSections>;

// Like the warm thread index, this survives the overview unmounting under a filling thread.
const warmSectionsByRoom = new WeakMap<
  Room,
  {
    threadRootIds: string[];
    sectionOrder: readonly CompactThreadSectionId[] | undefined;
    keepEmptyNeedsYou: boolean;
    result: SectionSnapshot;
  }
>();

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
  keepEmptyNeedsYou = true,
}: {
  room: Room;
  now: number | undefined;
  threadRootIds: string[];
  threadRecordMap: ReadonlyMap<string, ThreadRecord>;
  pinnedRootIds: readonly string[];
  sectionOrder?: readonly CompactThreadSectionId[];
  keepEmptyNeedsYou?: boolean;
}): SectionSnapshot | undefined => {
  const enabled = now !== undefined;
  const paused = usePanePaused();
  const warm = paused && enabled ? warmSectionsByRoom.get(room) : undefined;
  const warmPeek =
    warm &&
    warm.threadRootIds === threadRootIds &&
    warm.sectionOrder === sectionOrder &&
    warm.keepEmptyNeedsYou === keepEmptyNeedsYou
      ? warm.result
      : undefined;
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
  const running = enabled && !paused;
  const quietClock = useQuietClock(running);
  const quietNow = now === undefined ? undefined : Math.max(now, quietClock.now);

  const result = useMemo(() => {
    if (warmPeek) return warmPeek;
    if (now === undefined || quietNow === undefined) return undefined;
    // The client's shared signals cache, which Activity and the sidebar keep filled.
    const reader = getThreadSignalsReader(room.client);
    const tagSnapshots = room.getLiveTimeline?.() ? getRoomThreadTagSnapshotMap(room) : undefined;
    return buildCompactThreadSections({
      threadRootIds,
      recordMap: threadRecordMap,
      entryOf: (rootId) => entries.get(rootId),
      resolvedTsOf: (rootId) => tagSnapshots?.get(rootId)?.resolvedTs,
      signalsOf: (entry) => reader.read(room, entry, room.myUserId, quietNow),
      pinnedRootIds,
      now,
      quietNow,
      sectionOrder,
      keepEmpty: keepEmptyNeedsYou ? KEEP_EMPTY_NEEDS_YOU : undefined,
    });
    // roomUnread only triggers the rebuild; the signals read the counts themselves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    entries,
    keepEmptyNeedsYou,
    now,
    pinnedRootIds,
    quietNow,
    room,
    roomUnread,
    sectionOrder,
    threadRecordMap,
    threadRootIds,
    warmPeek,
  ]);
  useLayoutEffect(() => {
    if (paused) return;
    if (result)
      warmSectionsByRoom.set(room, { threadRootIds, sectionOrder, keepEmptyNeedsYou, result });
    else warmSectionsByRoom.delete(room);
  }, [keepEmptyNeedsYou, paused, result, room, sectionOrder, threadRootIds]);

  useQuietClockDeadline(quietClock, running ? result?.nextQuietWakeTs : undefined);

  return result;
};
