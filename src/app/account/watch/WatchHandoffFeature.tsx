import { useEffect, useMemo, useRef, useState } from 'react';
import { KnownMembership } from 'matrix-js-sdk';
import { useOptionalClientConfig } from '../../config/useClientConfig';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useClientStartupContext } from '../../matrix/ClientStartupContext';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { OPENED_FROM_OUTSIDE_STATE } from '../../routes/historyStack';
import {
  getWatchStatus,
  isNativeWatchAvailable,
  onWatchOpenThread,
  onWatchStatusChanged,
  sendWatchServerConfig,
  type WatchThread,
} from '../../native/nativeWatch';
import { buildWatchServerConfig } from './watchServerConfig';

/**
 * On the iOS app, opens the thread the Apple Watch hands off ("Open on iPhone") once the first
 * sync is done, as a tapped push opens its message. A room this account is not in, or a thread the
 * watch shows as another account, is ignored. Also keeps this account's paired watch's API
 * configuration synced.
 */
export function WatchHandoffFeature() {
  const mx = useMatrixClient();
  const { navigateRoom } = useRoomNavigate();
  const { hasCompletedInitialSync } = useClientStartupContext();
  const [target, setTarget] = useState<WatchThread>();
  const userId = mx.getSafeUserId();
  const computers = useOptionalClientConfig()?.mindroom?.computers;
  const config = useMemo(() => buildWatchServerConfig(userId, computers), [userId, computers]);
  const lastSync = useRef<string>(undefined);

  useEffect(() => {
    if (!isNativeWatchAvailable()) return undefined;
    let alive = true;
    let check = 0;
    const sync = async () => {
      const id = ++check;
      const status = await getWatchStatus();
      if (!alive || id !== check) return;
      if (!status.paired || !status.installed || status.device?.userId !== config.userId) {
        lastSync.current = undefined;
        return;
      }
      // A device replacing an old one needs the config even if the account did not change.
      const key = JSON.stringify([status.device.deviceId, config]);
      if (lastSync.current === key) return;
      lastSync.current = key;
      try {
        await sendWatchServerConfig(config);
      } catch {
        if (lastSync.current === key) lastSync.current = undefined;
      }
    };
    const refresh = () => {
      if (alive) void sync().catch(() => undefined);
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    // Subscribe first, then read: activation before the subscription is visible in the read;
    // activation after it triggers another read, even if the app never leaves the foreground.
    let stop: (() => void) | undefined;
    void onWatchStatusChanged(refresh).then((remove) => {
      if (!alive) {
        remove();
        return;
      }
      stop = remove;
      refresh();
    }, refresh);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive = false;
      stop?.();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [config]);

  useEffect(() => {
    let stop: (() => void) | undefined;
    let alive = true;
    void onWatchOpenThread(setTarget).then((remove) => {
      if (alive) stop = remove;
      else remove();
    });
    return () => {
      alive = false;
      stop?.();
    };
  }, []);

  useEffect(() => {
    if (!target || !hasCompletedInitialSync) return;
    setTarget(undefined);
    if (target.userId && target.userId !== userId) return;
    if (mx.getRoom(target.roomId)?.getMyMembership() !== KnownMembership.Join) return;
    navigateRoom(target.roomId, target.threadId, { state: OPENED_FROM_OUTSIDE_STATE });
  }, [hasCompletedInitialSync, mx, navigateRoom, target, userId]);

  return null;
}
