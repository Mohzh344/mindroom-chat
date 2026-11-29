import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import {
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  RoomStateEvent,
  type IRoomTimelineData,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { MINDROOM_ACTIVE_RUNS_EVENT, roomActiveRuns } from '../matrix/protocol/activeRunsContract';
import {
  SOURCE_KIND_KEY,
  REACTIVE_TRIGGER_ID_KEY,
  EXTERNAL_TRIGGER_ID_KEY,
} from '../matrix/protocol/triggerWake';
import { useRoomMindroomServer } from '../computer/useRoomMindroomServer';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import {
  deleteRoomTrigger,
  fetchRoomTriggers,
  setRoomTriggerEnabled,
  type RoomTrigger,
} from './roomTriggersApi';

const ROOM_TRIGGERS_QUERY_KEY = 'room-triggers';
const roomTriggersQueryKey = (roomId: string, apiUrl: string) =>
  [ROOM_TRIGGERS_QUERY_KEY, roomId, apiUrl] as const;
const EMPTY: readonly RoomTrigger[] = [];

const liveRooms = new WeakMap<Room, { count: number; dispose: () => void }>();

const isTriggerWake = (event: MatrixEvent): boolean => {
  if (event.getType() !== 'm.room.message' || event.isRelation(RelationType.Replace)) return false;
  const content = event.getContent<Record<string, unknown>>();
  const kind = content[SOURCE_KIND_KEY];
  return (
    kind === 'reactive_trigger' ||
    kind === 'external_trigger' ||
    REACTIVE_TRIGGER_ID_KEY in content ||
    EXTERNAL_TRIGGER_ID_KEY in content
  );
};

const subscribe = (mx: MatrixClient, room: Room, queryClient: QueryClient) => {
  let subscription = liveRooms.get(room);
  if (!subscription) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const invalidate = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        void queryClient.invalidateQueries({ queryKey: [ROOM_TRIGGERS_QUERY_KEY, room.roomId] });
      }, 250);
    };
    const encryptedLive = new WeakSet<MatrixEvent>();
    const onTimeline = (
      event: MatrixEvent,
      _room?: Room,
      toStart?: boolean,
      removed?: boolean,
      data?: IRoomTimelineData
    ) => {
      if (removed) encryptedLive.delete(event);
      if (toStart || removed || data?.liveEvent === false) return;
      if (isTriggerWake(event)) invalidate();
      else if (event.getType() === 'm.room.encrypted' || event.isDecryptionFailure())
        encryptedLive.add(event);
    };
    const onDecrypted = (event: MatrixEvent) => {
      // A failed attempt may be retried when the room key arrives.
      if (event.isDecryptionFailure() || !encryptedLive.delete(event)) return;
      if (isTriggerWake(event)) invalidate();
    };
    const runKeys = () =>
      new Set(
        roomActiveRuns(room).runs.map(({ agentId, threadId }) =>
          JSON.stringify([agentId, threadId])
        )
      );
    let previous = runKeys();
    const onState = (event: MatrixEvent) => {
      if (event.getType() !== MINDROOM_ACTIVE_RUNS_EVENT) return;
      const next = runKeys();
      if ([...previous].some((key) => !next.has(key))) invalidate();
      previous = next;
    };
    room.on(RoomEvent.Timeline, onTimeline);
    room.on(RoomStateEvent.Events, onState);
    const canListenForDecryption = typeof mx.on === 'function';
    if (canListenForDecryption) mx.on(MatrixEventEvent.Decrypted, onDecrypted);
    subscription = {
      count: 0,
      dispose: () => {
        clearTimeout(timer);
        room.removeListener(RoomEvent.Timeline, onTimeline);
        room.removeListener(RoomStateEvent.Events, onState);
        if (canListenForDecryption) mx.removeListener(MatrixEventEvent.Decrypted, onDecrypted);
      },
    };
    liveRooms.set(room, subscription);
  }
  const current = subscription;
  current.count += 1;
  return () => {
    if (--current.count > 0) return;
    current.dispose();
    liveRooms.delete(room);
  };
};

/** Fetches and caches a room's triggers per room, exposing refetch and owner mutations. */
export function useRoomTriggers(room: Room) {
  const mx = useMatrixClient();
  const queryClient = useQueryClient();
  const { apiUrl, pending } = useRoomMindroomServer(mx, room.roomId);
  const joined = room.getMyMembership() === 'join';
  const enabled = Boolean(joined && !pending && apiUrl);
  const queryKey = useMemo(
    () => roomTriggersQueryKey(room.roomId, apiUrl ?? ''),
    [room.roomId, apiUrl]
  );

  const query = useQuery({
    queryKey,
    enabled,
    retry: false,
    staleTime: 30_000,
    gcTime: 10 * 60_000,
    queryFn: ({ signal }) =>
      joined && apiUrl ? fetchRoomTriggers(mx, apiUrl, room.roomId, signal) : null,
  });

  useEffect(() => {
    if (enabled && typeof room.on === 'function') return subscribe(mx, room, queryClient);
    return undefined;
  }, [enabled, mx, room, queryClient]);

  const enabledRef = useRef(enabled);
  useLayoutEffect(() => {
    enabledRef.current = enabled;
  }, [enabled]);
  const { refetch: queryRefetch } = query;
  const refetch = useCallback(
    () => (enabledRef.current ? queryRefetch() : Promise.resolve()),
    [queryRefetch]
  );

  const mutate = async (fn: (url: string) => Promise<void>) => {
    if (!apiUrl) throw new Error('No MindRoom server available for this room.');
    await fn(apiUrl);
    await queryClient.invalidateQueries({ queryKey: [ROOM_TRIGGERS_QUERY_KEY] });
  };

  const toggleTrigger = (triggerId: string, nextEnabled: boolean) =>
    mutate((url) => setRoomTriggerEnabled(mx, url, room.roomId, triggerId, nextEnabled));

  const deleteTrigger = (triggerId: string) =>
    mutate((url) => deleteRoomTrigger(mx, url, room.roomId, triggerId));

  const loaded = enabled && Array.isArray(query.data);
  const loading = joined && (pending || (enabled && query.isFetching));
  const failed = enabled && query.isError;
  return {
    triggers: loaded ? query.data! : EMPTY,
    loading,
    loadFailed: loaded ? failed : !loading,
    refetch,
    toggleTrigger,
    deleteTrigger,
  };
}
