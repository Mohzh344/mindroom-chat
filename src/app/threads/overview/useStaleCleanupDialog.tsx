import { Suspense, useCallback, useMemo, useState } from 'react';
import {
  DEFAULT_STALE_THREAD_DAYS,
  type StaleThreadCutoffDays,
} from '../../event-store/threads/staleThreads';
import { lazyPart } from '../../lib/lazyPart';
import { setOverlayOpenerFallback, tabbablesOf } from '../../lib/overlayFocus';
import { Modal500 } from '../../ui/Modal500';
import { PartUnavailable } from '../../ui/PartUnavailable';
import { StaleDialogHeader } from './StaleDialogHeader';
import { useRoomStaleThreads } from './useRoomStaleThreads';

const ResolveOldThreadsDialog = lazyPart(
  () => import('./ResolveOldThreadsDialog'),
  function Unavailable({ opener, onClose, retryLoad }) {
    return (
      <Modal500 narrow fitContent opener={opener} requestClose={onClose}>
        <StaleDialogHeader onClick={onClose} />
        <PartUnavailable retryLoad={retryLoad} />
      </Modal500>
    );
  }
);

type OpenDialog = { roomId: string; opener: HTMLElement; scopeIds?: ReadonlySet<string> };

export function useStaleCleanupDialog({
  triggersFetching,
  ...options
}: Parameters<typeof useRoomStaleThreads>[0] & { triggersFetching: boolean }) {
  const { room, enabled } = options;
  const canSubmit = enabled && !triggersFetching;
  const [dialog, setDialog] = useState<OpenDialog>();
  const open = dialog?.roomId === room.roomId ? dialog : undefined;
  if (dialog && !open) setDialog(undefined);
  // Keep the same-room review and its clock alive while reconnecting, but do not offer writes.
  const { eligibleIds, cutoffTs, classifyForDays, now, refreshNow } = useRoomStaleThreads({
    ...options,
    enabled: enabled || !!open,
  });

  const onOpen = useCallback(
    (opener: HTMLElement, scopeIds?: ReadonlySet<string>) => {
      // Capture the containers before resolving can remove the opener.
      const compact = opener.closest('[data-compact-room-list]');
      const overview = opener.closest('[data-room-thread-overview]');
      setOverlayOpenerFallback(opener, () => {
        // Resolving the last Columns match replaces the view inside this host.
        if (compact) {
          return compact.querySelector<HTMLElement>('[data-compact-room-view][tabindex="-1"]') ?? false;
        }
        const toolbar = overview?.querySelector('[role="toolbar"]');
        return (toolbar && tabbablesOf(toolbar).find((el) => el.matches('button'))) ?? false;
      });
      refreshNow();
      setDialog({ roomId: room.roomId, opener, scopeIds });
    },
    [refreshNow, room.roomId]
  );
  const staleCleanup = useMemo(
    () =>
      enabled && eligibleIds && cutoffTs !== undefined
        ? { count: eligibleIds.size, eligibleIds, cutoffTs, days: DEFAULT_STALE_THREAD_DAYS, onOpen }
        : undefined,
    [cutoffTs, eligibleIds, enabled, onOpen]
  );
  const scopeIds = open?.scopeIds;
  const classifyDialog = useCallback(
    (days: StaleThreadCutoffDays) => classifyForDays(days, scopeIds),
    [classifyForDays, scopeIds]
  );
  return {
    staleCleanup,
    staleDialog: open && (
      <Suspense fallback={null}>
        <ResolveOldThreadsDialog
          room={room}
          classifyForDays={classifyDialog}
          now={now}
          refreshNow={refreshNow}
          opener={open.opener}
          canSubmit={canSubmit}
          onClose={() => setDialog((current) => (current === open ? undefined : current))}
        />
      </Suspense>
    ),
  };
}
