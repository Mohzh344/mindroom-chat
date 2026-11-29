import { useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { KnownMembership, type Room } from 'matrix-js-sdk';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { allRoomsAtom } from '../../matrix/state/roomList';
import {
  loadRoomThreads,
  roomThreadListHasFirstPage,
  roomThreadListIsListed,
} from '../../event-store/threads/roomThreadList';
import { matchesEnum } from '../../lib/matchesEnum';
import { abortableDelay } from '../../lib/waitForScheduledWork';
import { isNavigationMotionActive, waitForInteractionIdle } from '../../navigation/interactionIdle';

/** Rooms whose lists load at the same time; the rest wait their turn. */
const PARALLEL_ROOMS = 3;
const BACKGROUND_ROOM_GAP_MS = 500;
const shouldPauseBackgroundListing = () =>
  (typeof document !== 'undefined' && document.hidden) || isNavigationMotionActive();

/** A joined room that is not a space: the rooms whose thread lists this hook loads. */
export const isListedRoom = (room: Room | null): room is Room =>
  !!room && matchesEnum(room.getMyMembership(), KnownMembership.Join) && !room.isSpaceRoom();

/**
 * The newest page of each joined room's thread list, or with `allPages` (the Threads and Space
 * Threads pages) every page, fetched while the caller is mounted. When `roomIds` is provided, only
 * those rooms are fetched and checked; otherwise all joined rooms (`allRoomsAtom`) are covered.
 *
 * The client lists the threads it knows. A room that was not opened since the app started knows
 * only the threads its synced messages touched, and those count each synced reply on top of the
 * server's count. A room's thread list adds its other threads and resets their counts to the
 * server's, as opening the room does. Each room loads once per visit, a few at a time.
 *
 * With `allPages`, answers whether every targeted list has arrived or this visit's attempts ended.
 */
export const useJoinedRoomThreadLists = (
  allPages = false,
  roomIds?: readonly string[],
  enabled = true,
  mode: 'foreground' | 'background' = 'foreground'
): boolean => {
  const mx = useMatrixClient();
  const joinedRoomIds = useAtomValue(allRoomsAtom);
  const roomIdsKey = (roomIds ?? joinedRoomIds).join('\0');
  const targetRoomIds = useMemo(() => (roomIdsKey ? roomIdsKey.split('\0') : []), [roomIdsKey]);
  const listedRef = useRef<{ client: typeof mx; rooms: Set<string> }>(undefined);
  const targetRooms = useMemo(
    () => targetRoomIds.map((roomId) => mx.getRoom(roomId)).filter(isListedRoom),
    [mx, targetRoomIds]
  );
  const [finishedRooms, setFinishedRooms] = useState<Room[]>();

  useEffect(() => {
    if (!enabled) return undefined;
    if (listedRef.current?.client !== mx) listedRef.current = { client: mx, rooms: new Set() };
    const listed = listedRef.current.rooms;
    const background = mode === 'background';
    const needsList = (room: Room) =>
      !listed.has(room.roomId) && (!background || !roomThreadListHasFirstPage(room));
    const waiting = targetRooms.filter(needsList);
    if (allPages) setFinishedRooms(waiting.length === 0 ? targetRooms : undefined);
    if (waiting.length === 0) return undefined;
    const lastActive = new Map(waiting.map((room) => [room, room.getLastActiveTimestamp?.() ?? 0]));
    waiting.sort((a, b) => lastActive.get(b)! - lastActive.get(a)!);

    const visit = new AbortController();
    const listNext = async (): Promise<void> => {
      if (background && shouldPauseBackgroundListing()) {
        await waitForInteractionIdle(visit.signal, shouldPauseBackgroundListing);
      }
      let room = waiting.shift();
      while (room && !needsList(room)) room = waiting.shift();
      if (!room || visit.signal.aborted) return;
      // Without `allPages`, only the first page: this consumer leaves once it arrives, and the
      // room view, when it is open too, keeps paging through the rest.
      const page = new AbortController();
      const leave = () => page.abort();
      visit.signal.addEventListener('abort', leave, { once: true });
      try {
        await loadRoomThreads(room, allPages ? undefined : leave, page.signal);
        if ((allPages || page.signal.aborted) && !visit.signal.aborted) listed.add(room.roomId);
      } catch {
        // A room whose list fails keeps the threads it knows; the others go on.
      } finally {
        visit.signal.removeEventListener('abort', leave);
      }
      if (background && waiting.length > 0) {
        await abortableDelay(BACKGROUND_ROOM_GAP_MS, visit.signal);
      }
      if (waiting.length > 0 && !visit.signal.aborted) await listNext();
    };
    const lanes = Array.from({ length: background ? 1 : PARALLEL_ROOMS }, listNext);
    if (allPages) {
      // A refused list can finish without being listed. Settle this visit without changing
      // shared list readiness or retry behavior for other callers.
      void Promise.all(lanes).then(() => {
        if (!visit.signal.aborted) setFinishedRooms(targetRooms);
      });
    }

    // A room the room list changed under, or the page left, before its first page arrived is
    // listed by the next run; the shared load keeps a room from being requested twice meanwhile.
    return () => visit.abort();
  }, [mx, targetRooms, allPages, enabled, mode]);

  return (allPages && finishedRooms === targetRooms) || targetRooms.every(roomThreadListIsListed);
};
