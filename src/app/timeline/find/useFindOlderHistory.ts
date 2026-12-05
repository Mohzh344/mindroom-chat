import { useEffect, useMemo, useRef, useState } from 'react';
import { useLatestRef } from '../../lib/hooks/useLatestRef';

export type FindOlderHistory = {
  load: () => Promise<void | boolean>;
  hasMore: boolean;
  pending?: boolean;
  auto?: boolean;
  cursor?: string | null;
  count?: number;
};

/** One shared pagination request at a time, stopping auto Find if history ceases to advance. */
export function useFindOlderHistory(
  older: FindOlderHistory | undefined,
  search: string | undefined,
  settled: boolean
) {
  const history = useLatestRef(older);
  const checkpoints = useMemo(() => (search ? new Set<string>() : undefined), [search]);
  const [stopped, setStopped] = useState<Set<string>>();
  const [loading, setLoading] = useState(false);
  const busy = useRef(false);
  const searchingOlder = !!checkpoints && checkpoints !== stopped && !!older?.auto && older.hasMore;
  const load = async (auto?: Set<string>) => {
    const before = history.current;
    if (!before?.hasMore || before.pending || busy.current) return;
    if (auto) {
      const checkpoint = JSON.stringify([before.cursor, before.count]);
      if (auto.has(checkpoint)) {
        setStopped(auto);
        return;
      }
      auto.add(checkpoint);
    }
    busy.current = true;
    setLoading(true);
    try {
      const ok = (await before.load()) !== false;
      if (auto) {
        // Read the cursor and row count after the shared paginator's commit has rendered.
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const after = history.current;
        if (!ok || (after?.cursor === before.cursor && after?.count === before.count))
          setStopped(auto);
      }
    } catch {
      if (auto) setStopped(auto);
    } finally {
      busy.current = false;
      setLoading(false);
    }
  };
  const loadRef = useLatestRef(load);
  useEffect(() => {
    if (!searchingOlder || !settled || older?.pending || loading) return undefined;
    const timer = window.setTimeout(() => void loadRef.current(checkpoints), 80);
    return () => window.clearTimeout(timer);
  }, [
    checkpoints,
    loadRef,
    loading,
    older?.cursor,
    older?.count,
    older?.pending,
    searchingOlder,
    settled,
  ]);

  return {
    searchingOlder,
    loadingOlder: loading || older?.pending,
    onLoadOlder: older ? () => void load() : undefined,
  };
}
