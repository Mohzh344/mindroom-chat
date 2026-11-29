import { Capacitor } from '@capacitor/core';
import { Network } from '@capacitor/network';
import { isDesktopApp } from '../../lib/nativeShell';
import { mobileOrTablet } from '../../lib/user-agent';

export type OfflineConnectionState = { connected: boolean; unmetered: boolean };
export type OfflineConnection = {
  getSnapshot(): OfflineConnectionState;
  subscribe(listener: () => void): () => void;
};
type WebConnection = EventTarget & { type?: string; saveData?: boolean };

const isUnmeteredType = (type: string | undefined): boolean =>
  type === 'wifi' || type === 'ethernet';

const webState = (): OfflineConnectionState => {
  const nav = typeof navigator === 'undefined' ? undefined : navigator;
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the types do not check without it
  const connection = (nav as (Navigator & { connection?: WebConnection }) | undefined)?.connection;
  const { type, saveData } = connection ?? {};
  // effectiveType measures speed, not cost. Use a desktop signal only if the link type is unknown.
  const unknown = type === undefined || type === 'unknown';
  return {
    connected: nav?.onLine !== false,
    unmetered:
      saveData !== true &&
      (unknown
        ? isDesktopApp() ||
          (!mobileOrTablet() &&
            typeof window !== 'undefined' &&
            window.matchMedia?.('(pointer: fine)')?.matches === true)
        : isUnmeteredType(type)),
  };
};

/** One platform adapter; native APIs do not expose metered Wi-Fi/Low Data Mode.
 * Their wifi report still uses the bounded automatic per-visit allowance. */
export const createOfflineConnection = (): OfflineConnection => {
  const native = Capacitor.isNativePlatform();
  let snapshot = native ? { connected: true, unmetered: false } : webState();
  return {
    getSnapshot: () => (native ? snapshot : webState()),
    subscribe: (notify) => {
      if (!native) {
        const connection = (
          typeof navigator === 'undefined'
            ? undefined
            : (navigator as Navigator & { connection?: WebConnection })
        )?.connection;
        const changed = () => notify();
        if (typeof window !== 'undefined') {
          window.addEventListener('online', changed);
          window.addEventListener('offline', changed);
        }
        connection?.addEventListener?.('change', changed);
        return () => {
          if (typeof window !== 'undefined') {
            window.removeEventListener('online', changed);
            window.removeEventListener('offline', changed);
          }
          connection?.removeEventListener?.('change', changed);
        };
      }
      let stopped = false;
      let receivedChange = false;
      const update = (status: { connected: boolean; connectionType: string }) => {
        if (stopped) return;
        snapshot = {
          connected: status.connected,
          unmetered: isUnmeteredType(status.connectionType),
        };
        notify();
      };
      const handle = Network.addListener('networkStatusChange', (status) => {
        receivedChange = true;
        update(status);
      });
      void Network.getStatus()
        .then((status) => {
          if (!receivedChange) update(status);
        })
        .catch(() => undefined);
      void handle.catch(() => undefined);
      return () => {
        stopped = true;
        void handle.then((listener) => listener.remove()).catch(() => undefined);
      };
    },
  };
};
