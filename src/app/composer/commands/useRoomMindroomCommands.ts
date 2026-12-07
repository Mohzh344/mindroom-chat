import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { Room } from 'matrix-js-sdk';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { getCommandCatalogController } from './commandCatalogController';

export const useRoomMindroomCommands = (room: Room, { paused }: { paused?: boolean } = {}) => {
  const controller = getCommandCatalogController(useMatrixClient());
  const subscribe = useCallback(
    (listener: () => void) => (paused ? () => undefined : controller.subscribe(room, listener)),
    [controller, room, paused]
  );
  const snapshot = useMemo(() => {
    const seed = controller.seed(room);
    return () => (paused ? seed : (controller.snapshot(room) ?? seed));
  }, [controller, room, paused]);
  return useSyncExternalStore(subscribe, snapshot);
};
