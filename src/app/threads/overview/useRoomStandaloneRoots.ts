import { RoomEvent, type Room } from 'matrix-js-sdk';
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { useOptionalSyncEngine } from '../../event-store/engine/engineContext';
import { createSessionId } from '../../matrix/session/sessions';
import {
  getRoomStandaloneRoots,
  getRoomStandaloneRootsStatus,
  loadRoomStandaloneRoots,
  subscribeRoomStandaloneRoots,
} from '../../event-store/threads/roomStandaloneRoots';

const canLoadMore = (status: ReturnType<typeof getRoomStandaloneRootsStatus>) =>
  status === 'partial' || status === 'error';

export const useRoomStandaloneRoots = (room: Room, enabled: boolean) => {
  const mx = room.client;
  const engine = useOptionalSyncEngine();
  const subscribe = useCallback(
    (notify: () => void) =>
      enabled ? subscribeRoomStandaloneRoots(room, notify) : () => undefined,
    [enabled, room]
  );
  const readRoots = useCallback(() => getRoomStandaloneRoots(room), [room]);
  const readStatus = useCallback(() => getRoomStandaloneRootsStatus(room), [room]);
  const standaloneRoots = useSyncExternalStore(subscribe, readRoots, readRoots);
  const status = useSyncExternalStore(subscribe, readStatus, readStatus);
  const run = useRef<Parameters<typeof loadRoomStandaloneRoots>[0]>(undefined);
  useEffect(() => {
    if (!enabled || !mx) return undefined;
    const controller = new AbortController();
    const options = {
      room,
      signal: controller.signal,
      offline: engine?.offline,
      sessionId: engine?.sessionId ?? createSessionId(mx.getHomeserverUrl(), mx.getSafeUserId()),
    };
    run.current = options;
    const wake = () => {
      void loadRoomStandaloneRoots(options);
    };
    const onTimeline = () => {
      if (getRoomStandaloneRootsStatus(room) === 'loading') wake();
    };
    const cleanup = [
      subscribeRoomStandaloneRoots(room, (invalidated) => {
        if (invalidated) wake();
      }),
      engine?.offline?.subscribe?.(room.roomId, wake),
    ];
    room.on(RoomEvent.Timeline, onTimeline);
    window.addEventListener('online', wake);
    wake();
    return () => {
      run.current = undefined;
      controller.abort();
      cleanup.forEach((stop) => stop?.());
      room.removeListener(RoomEvent.Timeline, onTimeline);
      window.removeEventListener('online', wake);
    };
  }, [enabled, engine, room, mx]);
  const loadMore = useCallback(async () => {
    const currentStatus = getRoomStandaloneRootsStatus(room);
    if (run.current && canLoadMore(currentStatus)) await loadRoomStandaloneRoots(run.current, true);
  }, [room]);
  return {
    standaloneRoots,
    loading: enabled && status === 'loading',
    settled: status !== 'loading',
    hasMore: canLoadMore(status),
    loadMore,
  };
};
