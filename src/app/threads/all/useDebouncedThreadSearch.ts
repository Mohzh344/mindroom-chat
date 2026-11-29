import { useCallback, useEffect, useRef } from 'react';
import {
  applyThreadSearchQuery,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';

const SEARCH_DELAY_MS = 250;

/** The input is immediate; only the canonical query used to filter the list is delayed. */
export const useDebouncedThreadSearch = (
  commit: (update: (state: ThreadFilterState) => ThreadFilterState) => void,
  hasMindroomAgents: boolean,
  crossRoom = false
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
        : applyThreadSearchQuery(state, query, hasMindroomAgents, { crossRoom }),
    [crossRoom, hasMindroomAgents]
  );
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
      }, SEARCH_DELAY_MS);
    },
    [apply, clear, commit]
  );
  return {
    update,
    search,
    clear,
    read: (state: ThreadFilterState) => apply(state, pending.current),
  };
};
