import { useQuery } from '@tanstack/react-query';
import type { Room } from 'matrix-js-sdk';
import { useRoomMindroomServer } from '../computer/useRoomMindroomServer';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { EMPTY_STATUS, fetchRoomScheduleStatus } from './roomSchedulesApi';

/** Observed only by the open Schedules overlay. The query cache belongs to the active account. */
export function useRoomScheduleStatus(room: Room) {
  const mx = useMatrixClient();
  const { apiUrl, pending } = useRoomMindroomServer(mx, room.roomId);
  const enabled = room.getMyMembership() === 'join' && !pending && Boolean(apiUrl);
  const { data } = useQuery({
    queryKey: ['room-schedule-status', apiUrl, room.roomId],
    queryFn: ({ signal }) => fetchRoomScheduleStatus(mx, apiUrl ?? '', room.roomId, signal),
    enabled,
    refetchInterval: 30_000,
    staleTime: 10_000,
    retry: false,
  });
  return enabled ? (data ?? EMPTY_STATUS) : EMPTY_STATUS;
}
