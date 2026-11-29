import { useEffect, useState } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { subscribeRoomSignals } from '../cross-room/threadSignalsReader';

const COALESCE_MS = 150;

/** An edit resolving an approval can change a signal without changing the thread index. */
export function useWaitingSignalsVersion(
  mx: MatrixClient,
  roomIds: readonly string[],
  enabled: boolean
): number {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!enabled) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changed = () => {
      timer ??= setTimeout(() => {
        timer = undefined;
        setVersion((value) => value + 1);
      }, COALESCE_MS);
    };
    const unsubscribe = roomIds.map((roomId) => subscribeRoomSignals(mx, roomId, changed));
    return () => {
      clearTimeout(timer);
      unsubscribe.forEach((stop) => stop());
    };
  }, [enabled, mx, roomIds]);
  return version;
}
