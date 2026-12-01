import { useCallback, useLayoutEffect, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Room } from 'matrix-js-sdk';
import { useRoomMindroomServer } from '../computer/useRoomMindroomServer';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import {
  deleteRoomTrigger,
  fetchRoomTriggers,
  setRoomTriggerEnabled,
  type RoomTrigger,
} from './roomTriggersApi';
import {
  clientTriggersOptions,
  invalidateTriggerQueries,
  isClientTriggersUnsupported,
  roomTriggersQueryKey,
  triggerCacheOptions,
  useTriggerInvalidation,
} from './useClientTriggers';

const EMPTY: readonly RoomTrigger[] = [];

/** Reads the shared server cache, using the room endpoint only on older servers. */
export function useRoomTriggers(room: Room) {
  const mx = useMatrixClient();
  const queryClient = useQueryClient();
  const { apiUrl, pending } = useRoomMindroomServer(mx, room.roomId);
  const joined = room.getMyMembership() === 'join';
  const enabled = joined && !pending && Boolean(apiUrl);
  const unsupported = apiUrl !== undefined && isClientTriggersUnsupported(apiUrl);
  const clientQuery = useQuery({
    ...clientTriggersOptions(mx, apiUrl ?? ''),
    enabled: enabled && !unsupported,
  });
  // Older cross-origin servers can reject the preflight instead of returning a readable 404.
  const useFallback =
    unsupported ||
    clientQuery.data === 'unsupported' ||
    (clientQuery.errorUpdatedAt > 0 && clientQuery.data == null);
  const roomQuery = useQuery({
    ...triggerCacheOptions,
    queryKey: roomTriggersQueryKey(
      mx,
      useFallback ? (apiUrl ?? '') : '',
      useFallback ? room.roomId : ''
    ),
    enabled: enabled && useFallback,
    queryFn: ({ signal }) => fetchRoomTriggers(mx, apiUrl ?? '', room.roomId, signal),
  });
  useTriggerInvalidation(mx, enabled);

  const query = useFallback ? roomQuery : clientQuery;
  const { refetch: queryRefetch } = query;
  const refetchRef = useRef(enabled ? queryRefetch : undefined);
  useLayoutEffect(() => {
    refetchRef.current = enabled ? queryRefetch : undefined;
  }, [enabled, queryRefetch]);
  const refetch = useCallback(() => refetchRef.current?.() ?? Promise.resolve(), []);

  const mutate = async (fn: (url: string) => Promise<void>) => {
    if (!enabled || !apiUrl) throw new Error('No MindRoom server available for this room.');
    await fn(apiUrl);
    await invalidateTriggerQueries(queryClient, mx, apiUrl);
  };

  const toggleTrigger = (triggerId: string, nextEnabled: boolean) =>
    mutate((url) => setRoomTriggerEnabled(mx, url, room.roomId, triggerId, nextEnabled));

  const deleteTrigger = (triggerId: string) =>
    mutate((url) => deleteRoomTrigger(mx, url, room.roomId, triggerId));

  const clientRooms = clientQuery.data;
  const rows = useFallback
    ? roomQuery.data
    : clientRooms && clientRooms !== 'unsupported'
      ? (clientRooms[room.roomId] ?? EMPTY)
      : undefined;
  const loaded = enabled && rows != null;
  const triggersFetching = enabled && query.isFetching;
  const loading = joined && (pending || triggersFetching);
  return {
    triggers: loaded ? rows : EMPTY,
    triggersReady: !joined || (!pending && (!apiUrl || (loaded && !query.isError))),
    triggersFetching,
    loading,
    loadFailed: loaded ? query.isError : !loading,
    refetch,
    toggleTrigger,
    deleteTrigger,
  };
}
