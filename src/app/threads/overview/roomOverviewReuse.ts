import { useLayoutEffect, useReducer, useRef } from 'react';
import type { Room } from 'matrix-js-sdk';
import { usePanePaused } from '../../lib/hooks/usePaneCollapsed';
import {
  createThreadRecordChanges,
  markThreadRecordChange,
} from '../../event-store/threads/threadRecord';
import { listenThreadOverview, type ThreadOverviewRefresh } from './threadOverviewRefreshCounter';
import type { ThreadIndexRecordMaps } from './threadIndexRecords';

type OverviewCache = {
  baseRecordMaps?: ThreadIndexRecordMaps;
  threadUnreads?: ReadonlyMap<string, boolean>;
  filterBarHeights?: Partial<Record<'compact' | 'threads', number>>;
};

const createRoomOverviewReuse = (room: Room) => {
  const overviewChanges = createThreadRecordChanges();
  const reuseCacheRef: { current: OverviewCache } = { current: {} };
  const listeners = new Set<() => void>();
  let count = 0;
  let paused = true;
  const publish = () => listeners.forEach((listener) => listener());
  const bump = () => {
    count += 1;
    if (!paused) publish();
  };
  return {
    overviewChanges,
    reuseCacheRef,
    getCounter: () => count,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setPaused(next: boolean) {
      if (paused === next) return;
      paused = next;
      if (!paused) publish();
    },
    listen() {
      const stop = listenThreadOverview(room, overviewChanges, bump, false);
      count += 1;
      // A surface waiting for readiness must wake even if its owner is paused for a slide.
      publish();
      return stop;
    },
    setOverviewRefreshCounter: ((next) => {
      markThreadRecordChange(overviewChanges);
      count = typeof next === 'function' ? next(count) : next;
      if (!paused) publish();
    }) satisfies ThreadOverviewRefresh['setOverviewRefreshCounter'],
    markThreadChanged(id: string) {
      markThreadRecordChange(overviewChanges, id);
      bump();
    },
  };
};

export type RoomOverviewReuse = ReturnType<typeof createRoomOverviewReuse>;

/** The room's listener and committed builds outlive its collapsible conversation surface. */
export const useRoomOverviewReuse = (room: Room, enabled: boolean, paused: boolean) => {
  const inactive = usePanePaused() || paused;
  const held = useRef<{ room: Room; reuse: RoomOverviewReuse }>(undefined);
  if (held.current?.room !== room) held.current = { room, reuse: createRoomOverviewReuse(room) };
  const reuse = enabled ? held.current.reuse : undefined;
  useLayoutEffect(() => {
    reuse?.setPaused(inactive);
  }, [inactive, reuse]);
  useLayoutEffect(() => {
    if (!reuse) return undefined;
    const stop = reuse.listen();
    return () => {
      stop();
      reuse.reuseCacheRef.current = {};
    };
  }, [reuse]);
  return reuse;
};

/** Only the surface subscribes to live refreshes, not the surrounding page or thread. */
export const useReusedRoomOverview = (
  reuse: RoomOverviewReuse | undefined
): ThreadOverviewRefresh | undefined => {
  const paused = usePanePaused();
  const [, refresh] = useReducer((version: number) => version + 1, 0);
  const count = reuse?.getCounter() ?? 0;
  const rendered = useRef(count);
  useLayoutEffect(() => {
    rendered.current = count;
  }, [count]);
  useLayoutEffect(() => {
    if (!reuse || paused) return undefined;
    const update = () => {
      if (reuse.getCounter() !== rendered.current) refresh();
    };
    const stop = reuse.subscribe(update);
    update();
    return stop;
  }, [reuse, paused]);
  return (
    reuse && {
      overviewRefreshCounter: count,
      overviewChanges: reuse.overviewChanges,
      setOverviewRefreshCounter: reuse.setOverviewRefreshCounter,
    }
  );
};
