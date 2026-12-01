import { useCallback, useRef, useSyncExternalStore } from 'react';
import { ClientEvent, MatrixClient, SyncState, SyncStateData } from 'matrix-js-sdk';

type SyncReading = {
  state: SyncState | null | undefined;
  data: SyncStateData | null | undefined;
};
type ClientSyncReadiness = 'catching-up' | 'live' | 'unavailable';

/**
 * Whether newer server data may still be on its way: sync has not started, has processed only its
 * first (possibly stored) response, is catching up after a lost connection, or is draining queued
 * messages with immediate follow-up requests. A client that is offline or failing counts as done,
 * so views that wait on this give up rather than wait forever.
 */
const mayStillCatchUp = ({ state, data }: SyncReading): boolean => {
  switch (state) {
    case null:
    case undefined:
    case SyncState.Prepared:
    case SyncState.Catchup:
      return true;
    case SyncState.Syncing:
      return data?.catchingUp === true;
    case SyncState.Reconnecting:
    case SyncState.Error:
    case SyncState.Stopped:
      return false;
  }
};

const readReadiness = (reading: SyncReading): ClientSyncReadiness => {
  if (mayStillCatchUp(reading)) return 'catching-up';
  // A failed or reconnecting sync replaces the SDK's last sync data with error data. Only
  // SYNCING proves the client has applied a live response and is still up to date.
  return reading.state === SyncState.Syncing && reading.data?.fromCache !== true
    ? 'live'
    : 'unavailable';
};

const readClient = (mx: MatrixClient | undefined): SyncReading => {
  if (!mx) return { state: undefined, data: undefined };
  // Test stand-ins of the client may have no getSyncStateData.
  const data = typeof mx.getSyncStateData === 'function' ? mx.getSyncStateData() : null;
  return { state: mx.getSyncState(), data };
};

/**
 * True while the client is still catching up with the server (see `mayStillCatchUp`), and without
 * a client; false once sync runs with nothing pending. Follows the client's sync events and turns
 * true again when a later sync catches up. The caller re-renders only when the answer changes.
 */
export function useInitialClientCatchup(mx: MatrixClient | undefined): boolean {
  return useClientSyncReading(mx, mayStillCatchUp);
}

/** `live` requires caught-up server sync; `unavailable` still lets non-destructive views render. */
export function useClientSyncReadiness(mx: MatrixClient | undefined): ClientSyncReadiness {
  return useClientSyncReading(mx, readReadiness);
}

function useClientSyncReading<T>(mx: MatrixClient | undefined, select: (reading: SyncReading) => T) {
  // The newest sync event of the subscribed client, which outranks the client's getters. It ends
  // with its subscription, so a client subscribed again is read afresh.
  const lastEventRef = useRef<{ client: MatrixClient; reading: SyncReading }>(undefined);

  const subscribe = useCallback(
    (onChange: () => void) => {
      if (!mx) return () => undefined;
      const onSync = (state: SyncState, _previous: SyncState | null, data?: SyncStateData) => {
        lastEventRef.current = { client: mx, reading: { state, data } };
        onChange();
      };
      mx.on(ClientEvent.Sync, onSync);
      return () => {
        mx.removeListener(ClientEvent.Sync, onSync);
        lastEventRef.current = undefined;
      };
    },
    [mx]
  );

  // React reads this again right after subscribing, so a sync state reached between the render
  // and the subscription still counts.
  const getSnapshot = useCallback(() => {
    const lastEvent = lastEventRef.current;
    return select(lastEvent && lastEvent.client === mx ? lastEvent.reading : readClient(mx));
  }, [mx, select]);

  return useSyncExternalStore(subscribe, getSnapshot);
}
