import { useEffect, useState } from 'react';

const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export function useQuietClock(enabled: boolean) {
  const [clock, setClock] = useState(() => ({ enabled, now: Date.now() }));
  if (enabled !== clock.enabled) setClock({ enabled, now: enabled ? Date.now() : clock.now });
  return { ...clock, setClock };
}

/** Use after computing the next deadline from the quiet clock. */
export function useQuietClockDeadline(
  { enabled, now, setClock }: ReturnType<typeof useQuietClock>,
  deadline: number | undefined
) {
  useEffect(() => {
    if (deadline === undefined || !Number.isFinite(deadline)) return undefined;
    const timer = setTimeout(
      () => setClock({ enabled, now: Date.now() }),
      Math.max(0, Math.min(deadline - Date.now(), MAX_TIMEOUT_MS))
    );
    return () => clearTimeout(timer);
    // Depend on now so a capped timeout re-arms for the rest of a long wait.
  }, [deadline, enabled, now, setClock]);
}
