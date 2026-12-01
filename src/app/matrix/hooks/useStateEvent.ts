import { useCallback, useRef, useSyncExternalStore } from 'react';
import { EventTimeline, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { subscribeStateEvents } from './useStateEventCallback';

/** The room's live state event of `type` at `stateKey`, following changes; `null` skips it. */
export const useStateEvent = (
  room: Room,
  type: string,
  stateKey: string | null = ''
): MatrixEvent | undefined => {
  const snapshot = useRef<{ event: MatrixEvent | undefined; redacted: boolean | undefined }>(
    undefined
  );
  const getSnapshot = useCallback(() => {
    const event =
      stateKey === null
        ? undefined
        : (room
            .getLiveTimeline()
            .getState(EventTimeline.FORWARDS)
            ?.getStateEvents(type, stateKey) ?? undefined);
    const redacted = event?.isRedacted?.();
    const previous = snapshot.current;
    if (previous && previous.event === event && previous.redacted === redacted) return previous;
    return (snapshot.current = { event, redacted });
  }, [room, stateKey, type]);
  const subscribe = useCallback(
    (notify: () => void) => {
      if (stateKey === null) return () => undefined;
      return subscribeStateEvents(room.client, (event) => {
        if (
          event.getRoomId() === room.roomId &&
          event.getType() === type &&
          event.getStateKey() === stateKey
        )
          notify();
      });
    },
    [room, stateKey, type]
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot).event;
};
