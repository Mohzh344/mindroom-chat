import { useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { useAtomValue } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import {
  getSpaceThreadsDraftKey,
  homeAskHasActivityAtom,
  spaceThreadsHasDraftAtom,
} from '../../composer/roomInputDrafts';
import { useInitialClientCatchup } from '../../matrix/hooks/useInitialClientCatchup';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useServerSyncApplied } from '../../matrix/hooks/useServerSyncApplied';
import { AllThreadsContent } from './AllThreadsView';
import { ALL_THREADS_SCOPE, ALL_THREADS_SCOPE_KEY } from './roomCatalog';
import { useAllThreadsController } from './useAllThreadsController';

// The latch belongs to the signed-in client, not the route mount. It is discarded at sign-out.
const clientsWithActivity = new WeakSet<MatrixClient>();

export function HomeAllThreadsPage({
  welcome,
  onboardingSlot,
}: {
  welcome: ReactNode;
  onboardingSlot?: ReactNode;
}) {
  const mx = useMatrixClient();
  const serverSyncApplied = useServerSyncApplied(mx);
  const catchingUp = useInitialClientCatchup(mx);
  const controller = useAllThreadsController(ALL_THREADS_SCOPE, !serverSyncApplied || catchingUp);
  const userId = mx.getSafeUserId();
  const draftKey = getSpaceThreadsDraftKey(userId, ALL_THREADS_SCOPE_KEY);
  const hasDraft = useAtomValue(useMemo(() => spaceThreadsHasDraftAtom(draftKey), [draftKey]));
  const hasAskActivity = useAtomValue(useMemo(() => homeAskHasActivityAtom(userId), [userId]));
  const hasThreads = controller.unfilteredThreadCount > 0;
  const hasOverviewActivity = hasThreads || hasDraft;
  const [welcomeMountMx, setWelcomeMountMx] = useState<MatrixClient | null>(null);

  // A cold room-only snapshot is not yet an active overview: show its loading state without
  // briefly mounting the room toolbar or composer before deciding whether to show Welcome.
  const showActiveHome =
    hasOverviewActivity ||
    clientsWithActivity.has(mx) ||
    Boolean(controller.result.effectiveFilterState.scope);
  // A room join or question echo can change the index after this mount entered Welcome.
  const enteredWelcome = welcomeMountMx === mx;
  const canEnterWelcome = controller.isSettled && !showActiveHome;
  const showWelcome = canEnterWelcome || (enteredWelcome && (!showActiveHome || hasAskActivity));
  const nextWelcomeMountMx = showWelcome ? mx : null;
  if (welcomeMountMx !== nextWelcomeMountMx) setWelcomeMountMx(nextWelcomeMountMx);

  useLayoutEffect(() => {
    if (hasOverviewActivity && !showWelcome) clientsWithActivity.add(mx);
  }, [hasOverviewActivity, mx, showWelcome]);

  if (showWelcome) return welcome;
  return (
    <AllThreadsContent
      scope={ALL_THREADS_SCOPE}
      controller={controller}
      showRoomControls={showActiveHome}
      showBackToHome={false}
      onboardingSlot={showActiveHome ? onboardingSlot : undefined}
    />
  );
}
