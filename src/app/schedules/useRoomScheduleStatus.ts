import { useQuery } from '@tanstack/react-query';
import type { Room } from 'matrix-js-sdk';
import { useRoomMindroomServer } from '../computer/useRoomMindroomServer';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { fetchRoomScheduleStatus, type RoomScheduleStatus } from './roomSchedulesApi';

const EMPTY_STATUS: Readonly<Record<string, RoomScheduleStatus>> = {};

/** Observed only by the open Schedules overlay. The query cache belongs to the active account. */
export function useRoomScheduleStatus(room: Room) {
  const mx = useMatrixClient();
  const { apiUrl, pending } = useRoomMindroomServer(mx, room.roomId);
  const enabled = room.getMyMembership() === 'join' && !pending && Boolean(apiUrl);
  const { data } = useQuery({
    queryKey: ['room-schedule-status', apiUrl, room.roomId],
    queryFn: ({ signal }) => fetchRoomScheduleStatus(mx, apiUrl ?? '', room.roomId, signal),
    enabled,
    refetchInterval: ({ state }) => {
      if (state.data === 'unsupported') return false;
      return state.data === null || state.status === 'error' ? 120_000 : 30_000;
    },
    staleTime: 10_000,
    retry: false,
  });
  return enabled && data && data !== 'unsupported' ? data : EMPTY_STATUS;
}
