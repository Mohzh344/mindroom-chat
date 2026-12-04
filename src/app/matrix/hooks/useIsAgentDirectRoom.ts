import { RoomEvent, RoomStateEvent, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { useCallback, useSyncExternalStore } from 'react';
import { isAgentDirectRoom } from '../protocol/agentDirectRoom';
import { isAgentTrustStateEvent } from '../protocol/agentRoomState';
import { useMDirectContent } from '../state/mDirectList';

/** Follow live changes to the DM partner, active membership and the trusted agent roster. */
export const useIsAgentDirectRoom = (room: Room): boolean => {
  const mDirect = useMDirectContent();
  const getSnapshot = useCallback(() => isAgentDirectRoom(room, mDirect), [room, mDirect]);
  const subscribe = useCallback(
    (onChange: () => void) => {
      const onState = (event: MatrixEvent) => {
        if (isAgentTrustStateEvent(event.getType())) onChange();
      };
      room.on(RoomStateEvent.Events, onState);
      room.on(RoomStateEvent.Members, onChange);
      room.on(RoomEvent.Summary, onChange);
      room.on(RoomEvent.CurrentStateUpdated, onChange);
      room.on(RoomEvent.Redaction, onChange);
      return () => {
        room.removeListener(RoomStateEvent.Events, onState);
        room.removeListener(RoomStateEvent.Members, onChange);
        room.removeListener(RoomEvent.Summary, onChange);
        room.removeListener(RoomEvent.CurrentStateUpdated, onChange);
        room.removeListener(RoomEvent.Redaction, onChange);
      };
    },
    [room]
  );
  return useSyncExternalStore(subscribe, getSnapshot);
};
