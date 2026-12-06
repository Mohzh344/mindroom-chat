import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { subscribeStateEvents } from '../matrix/hooks/useStateEventCallback';
import { readRoomSettingValue, ROOM_SETTINGS_EVENT } from '../matrix/protocol/roomSettings';
import { getPassiveModelController } from './modelController';

export const useRoomModels = (mx: MatrixClient, room: Room | undefined) => {
  const roomId = room?.roomId;
  const controller = roomId ? getPassiveModelController(mx) : undefined;
  const subscribe = useCallback(
    (listener: () => void) =>
      (roomId && controller?.watchRoomModels(roomId, listener)) || (() => {}),
    [controller, roomId]
  );
  const getSnapshot = useCallback(
    () => (roomId && controller?.getRoomModelVersion(roomId)) || 0,
    [controller, roomId]
  );
  const version = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const watchSetting = useCallback(
    (notify: () => void) => {
      if (!roomId || !controller) return () => {};
      return subscribeStateEvents(mx, (event) => {
        if (
          event.getRoomId() === roomId &&
          event.getType() === ROOM_SETTINGS_EVENT &&
          event.getStateKey() === 'model'
        )
          notify();
      });
    },
    [controller, roomId, mx]
  );
  const readSetting = useCallback(
    () =>
      readRoomSettingValue(
        room?.currentState?.getStateEvents?.(ROOM_SETTINGS_EVENT, 'model')?.getContent()
      ),
    [room]
  );
  const roomModel = useSyncExternalStore(watchSetting, readSetting, readSetting);
  return useMemo(() => {
    void version;
    if (!roomId) return undefined;
    return {
      roomModel,
      catalogs: controller?.getRoomModels(roomId) ?? [],
      threadOverrides: (threadId: string) =>
        controller?.getThreadModelOverrides(roomId, threadId) ?? [],
    };
  }, [controller, roomId, roomModel, version]);
};
