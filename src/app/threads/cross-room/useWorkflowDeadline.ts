import { useEffect } from 'react';
import { createExpiryTimer } from '../../matrix/protocol/activeRunsContract';

/** Refresh at an absolute workflow deadline, re-arming if a long timer is capped. */
export function useWorkflowDeadline(refresh: () => void, nextExpiryTs?: number) {
  useEffect(() => {
    if (nextExpiryTs === undefined || !Number.isFinite(nextExpiryTs)) return undefined;
    const timer = createExpiryTimer(() =>
      Date.now() >= nextExpiryTs ? refresh() : timer.arm(nextExpiryTs)
    );
    timer.arm(nextExpiryTs);
    return timer.clear;
  }, [nextExpiryTs, refresh]);
}
