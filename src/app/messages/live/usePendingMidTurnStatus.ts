import { useCallback, useSyncExternalStore } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import type { LivePendingMidTurnState } from '../../matrix/protocol/liveFrame';
import { getLiveReplyStore } from './liveReplyStore';

export function usePendingMidTurnStatus(
  mx: MatrixClient,
  roomId: string,
  eventId: string
): LivePendingMidTurnState | undefined {
  const store = getLiveReplyStore(mx);
  const subscribe = useCallback(
    (onChange: () => void) => store.subscribePendingMidTurn(roomId, eventId, onChange),
    [eventId, roomId, store]
  );
  return useSyncExternalStore(subscribe, () => store.getPendingMidTurn(roomId, eventId));
}
