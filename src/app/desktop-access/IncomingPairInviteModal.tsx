import { Suspense, lazy, useCallback, useState } from 'react';
import { useAtomValue } from 'jotai';
import { tryDesktopAccountKey } from '../lib/desktopAccountKey';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { incomingPairInviteAtom } from './incomingPairInviteAtom';

const LazyIncomingPairInviteModalDialog = lazy(() =>
  import('./IncomingPairInviteModalDialog').then((mod) => ({
    default: mod.IncomingPairInviteModalDialog,
  }))
);

/**
 * Tiny shell wrapper that watches `incomingPairInviteAtom` and lazy-loads the Mac consent dialog
 * only when a verified browser pairing invite arrives.
 */
export function IncomingPairInviteModal() {
  const mx = useMatrixClient();
  const accountKey = tryDesktopAccountKey(mx.getHomeserverUrl(), mx.getUserId());
  if (!accountKey) return null;
  return <AccountPairInviteModal key={accountKey} accountKey={accountKey} />;
}

function AccountPairInviteModal({ accountKey }: { accountKey: string }) {
  const candidate = useAtomValue(incomingPairInviteAtom);
  const incoming =
    candidate &&
    tryDesktopAccountKey(candidate.invite.homeserver, candidate.invite.user_id) === accountKey
      ? candidate
      : null;
  const [mounted, setMounted] = useState(incoming !== null);
  if (incoming !== null && !mounted) {
    setMounted(true);
  }
  const handleDismiss = useCallback(() => setMounted(false), []);
  if (!mounted) return null;
  return (
    <Suspense fallback={null}>
      <LazyIncomingPairInviteModalDialog
        accountKey={accountKey}
        incoming={incoming}
        onDismiss={handleDismiss}
      />
    </Suspense>
  );
}
