import { useEffect, useMemo, useState } from 'react';
import type { ThreadTimeFilter } from '../../event-store/threads/roomThreadOverviewModel';
import { DAY_MS } from '../../event-store/threads/threadTimeFilter';

const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/** Both comparisons change at activity + window + 1ms. No timer runs without a time filter. */
export function useThreadTimeNow(
  time: ThreadTimeFilter | undefined,
  activity: readonly (number | undefined)[],
  paused: boolean
): number {
  const { kind, days } = time ?? {};
  const [clock, setClock] = useState(() => ({ kind, days, now: days ? Date.now() : 0 }));
  let { now } = clock;
  if (kind !== clock.kind || days !== clock.days) {
    now = days ? Date.now() : 0;
    setClock({ kind, days, now });
  }
  const wake = useMemo(() => {
    let next = Infinity;
    if (days && !paused) {
      const windowMs = days * DAY_MS;
      for (const ts of activity) {
        if (ts === undefined) continue;
        const boundary = ts + windowMs + 1;
        if (boundary > now && boundary < next) next = boundary;
      }
    }
    return next;
  }, [activity, days, now, paused]);
  useEffect(() => {
    if (!Number.isFinite(wake)) return undefined;
    const timer = setTimeout(
      () => setClock({ kind, days, now: Date.now() }),
      Math.min(Math.max(0, wake - Date.now()), MAX_TIMEOUT_MS)
    );
    return () => clearTimeout(timer);
  }, [wake, now, kind, days]);
  return now;
}
