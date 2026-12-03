import { type ReactNode, useLayoutEffect } from 'react';
import { Box, Spinner } from 'folds';
import { Navigate, useLocation, useSearchParams } from 'react-router-dom';
import { useAtomValue, useStore } from 'jotai';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useResolvedRoomIdOrAlias } from '../navigation/useResolvedRoomIdOrAlias';
import { IsDirectRoomProvider, RoomProvider } from '../matrix/hooks/useRoom';
import { mDirectAtom } from '../matrix/state/mDirectList';
import { allRoomsAtom } from '../matrix/state/roomList';
import { JoinBeforeNavigate } from '../rooms/join/JoinBeforeNavigate';
import { getRoomSearchParams } from '../routes/pathSearchParam';
import { getSpacePath } from '../routes/pathUtils';
import { useRoomRouteParams } from '../navigation/useRoomRouteParams';
import { useClientStartupContext } from '../matrix/ClientStartupContext';
import { pendingPluginPanelAtom } from '../plugins/sidePanels';
import { canRenderRoutedRoom, shouldDeferRoomRouteFallback } from '../navigation/routeVisibility';

/** Shown while a room or space alias in the URL resolves to its room ID. */
export function RouteResolving() {
  return (
    <Box grow="Yes" alignItems="Center" justifyContent="Center">
      <Spinner variant="Secondary" size="400" />
    </Box>
  );
}

/**
 * A room route: `children` (the room) inside the room's providers when joined, otherwise its
 * summary with a way to join. The joined rooms list re-renders the route when a join lands, so
 * the room opens without another click.
 */
export function RoomRoute({ children }: { children: ReactNode }) {
  const mx = useMatrixClient();
  const { roomIdOrAlias = '', eventId } = useRoomRouteParams();
  const [searchParams] = useSearchParams();
  const { viaServers, threadId } = getRoomSearchParams(searchParams);
  const { roomId, isResolvingAlias } = useResolvedRoomIdOrAlias(roomIdOrAlias);
  const { hasCompletedInitialSync } = useClientStartupContext();
  const joinedRoomIds = useAtomValue(allRoomsAtom);
  const directs = useAtomValue(mDirectAtom);
  const room = mx.getRoom(roomId ?? '');
  const joined = room && canRenderRoutedRoom(room, joinedRoomIds) ? room : undefined;
  const space = joined?.isSpaceRoom() ?? false;
  const resolving = shouldDeferRoomRouteFallback({
    hasCompletedInitialSync,
    isResolvingAlias,
    room,
    routedRoomIds: joinedRoomIds,
  });
  const showsRoom = !!joined && !space;
  const { key } = useLocation();
  const store = useStore();
  useLayoutEffect(() => {
    // A join preview or space has no Room to take the request. Leave it alone during alias
    // resolution and initial sync, when the same visit may still show the destination room.
    if (!resolving && !showsRoom) store.set(pendingPluginPanelAtom, undefined);
  }, [key, resolving, showsRoom, store]);

  if (resolving) return <RouteResolving />;
  if (!joined) {
    return (
      <JoinBeforeNavigate
        key={roomIdOrAlias}
        roomIdOrAlias={roomIdOrAlias}
        eventId={eventId}
        viaServers={viaServers?.split(',').filter(Boolean)}
        threadId={threadId}
      />
    );
  }

  // A joined space opened by a room address (a link, Join with Address) shows as a space.
  if (space) return <Navigate to={getSpacePath(roomIdOrAlias)} replace />;
  const isDirect = directs.has(joined.roomId);
  return (
    <RoomProvider value={joined}>
      <IsDirectRoomProvider value={isDirect}>{children}</IsDirectRoomProvider>
    </RoomProvider>
  );
}
