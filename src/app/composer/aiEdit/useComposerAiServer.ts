import { useCallback, useEffect, useMemo, useState } from 'react';
import { clientSessions } from '../../computer/clientSessions';
import { useComputerApiUrls } from '../../computer/useComputerApiUrl';
import { useRoomMindroomServer } from '../../computer/useRoomMindroomServer';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import {
  invalidateComposerAiStatus,
  probeComposerAiStatus,
  TRANSIENT_STATUS_TTL,
  type ComposerAiStatus,
} from './api';

export const useComposerAiServer = (roomId: string) => {
  const mx = useMatrixClient();
  const room = useRoomMindroomServer(mx, roomId);
  const computers = useComputerApiUrls();
  // Instance fallback is for rooms without an agent, never an agent room without a usable route.
  const url =
    room.pending || room.unavailable
      ? undefined
      : (room.apiUrl ?? (room.hasAgent ? undefined : computers.urls[0]));
  const scope = room.apiUrl ? roomId : undefined;
  const key = useMemo(
    () => (url ? { sessions: clientSessions(mx, url), roomId: scope } : undefined),
    [mx, scope, url]
  );
  const [result, setResult] = useState<{
    key: NonNullable<typeof key>;
    status: ComposerAiStatus;
  }>();
  const [revision, recheck] = useState(0);
  const revalidate = useCallback(() => {
    if (!key) return;
    invalidateComposerAiStatus(key.sessions, key.roomId);
    setResult(undefined);
    recheck((current) => current + 1);
  }, [key]);
  useEffect(() => {
    if (!key) return undefined;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = TRANSIENT_STATUS_TTL;
    const probe = () => {
      void probeComposerAiStatus(key.sessions, key.roomId, controller.signal).then(
        (status) => {
          if (controller.signal.aborted) return;
          if (status === undefined) {
            timer = setTimeout(probe, delay);
            delay = Math.min(delay * 2, 30_000);
          } else {
            setResult(status ? { key, status } : undefined);
          }
        },
        () => undefined
      );
    };
    probe();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [key, revision]);
  if (!key) return undefined;
  return { key, status: result?.key === key ? result.status : undefined, revalidate };
};
