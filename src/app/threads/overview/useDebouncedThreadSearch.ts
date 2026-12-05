import { useCallback, useEffect, useRef } from 'react';
import {
  applyThreadSearchQuery,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';

/** The input is immediate; only the canonical query used to filter the list is delayed. */
export const useDebouncedThreadSearch = (
  commit: (update: (state: ThreadFilterState) => ThreadFilterState) => void,
  hasMindroomAgents: boolean | (() => boolean),
  { crossRoom, delayMs }: { crossRoom: boolean; delayMs: number }
) => {
  const pending = useRef<string | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const clear = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
    const query = pending.current;
    pending.current = undefined;
    return query;
  }, []);
  useEffect(() => () => void clear(), [clear]);

  const apply = useCallback(
    (state: ThreadFilterState, query: string | undefined) =>
      query === undefined
        ? state
        : applyThreadSearchQuery(
            state,
            query,
            typeof hasMindroomAgents === 'function' ? hasMindroomAgents() : hasMindroomAgents,
            { crossRoom }
          ),
    [crossRoom, hasMindroomAgents]
  );
  // A discrete filter change composes on top of pending input instead of being overwritten.
  const update = useCallback(
    (mutate: (state: ThreadFilterState) => ThreadFilterState) => {
      const query = clear();
      commit((state) => mutate(apply(state, query)));
    },
    [apply, clear, commit]
  );
  const search = useCallback(
    (query: string) => {
      clear();
      pending.current = query;
      timer.current = setTimeout(() => {
        const value = clear();
        commit((state) => apply(state, value));
      }, delayMs);
    },
    [apply, clear, commit, delayMs]
  );
  const flush = useCallback(
    (query: string, clearFreeText = false) => {
      clear();
      commit((state) => {
        const next = apply(state, query);
        return clearFreeText ? { ...next, freeText: '' } : next;
      });
    },
    [apply, clear, commit]
  );
  return {
    flush,
    update,
    search,
    clear,
    read: (state: ThreadFilterState) => apply(state, pending.current),
  };
};
