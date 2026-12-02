import { createContext, useContext, useEffect, useReducer, useState } from 'react';
import type { ThreadConversationCost } from './threadConversationCost';

export type CostRead = {
  cost?: ThreadConversationCost;
  status?: 'loading' | 'failed' | 'unavailable';
};
export type ReadConversationCost = (
  signal: AbortSignal,
  publish: (read: CostRead) => void,
  options?: { bypassCache?: boolean }
) => void;
const Context = createContext<
  | (CostRead & {
      read?: ReadConversationCost;
      peek?: () => CostRead | undefined;
    })
  | undefined
>(undefined);

export const ThreadConversationCostProvider = Context.Provider;

/** Only mounted Reply Details owns a read and its live subscriptions. */
export const useThreadConversationCost = (enabled: boolean) => {
  const source = useContext(Context);
  const read = enabled && source?.status !== 'unavailable' ? source?.read : undefined;
  const [attempt, retry] = useReducer((n: number) => n + 1, 0);
  const [result, setResult] = useState(() => {
    const value = read && source?.peek?.();
    return read && value ? { read, value } : undefined;
  });
  useEffect(() => {
    if (!read) return undefined;
    const controller = new AbortController();
    read(
      controller.signal,
      (value) => {
        if (!controller.signal.aborted) setResult({ read, value });
      },
      { bypassCache: attempt > 0 }
    );
    return () => controller.abort();
  }, [attempt, read]);
  return {
    ...(read ? (result?.read === read ? result.value : { status: 'loading' as const }) : source),
    retry: read ? retry : undefined,
  };
};
