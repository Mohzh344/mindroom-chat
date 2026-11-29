import { useEffect, useState } from 'react';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { logger } from 'matrix-js-sdk/lib/logger';

const MAX_PARALLEL = 4;
const COALESCE_MS = 250;
type Load = { room: Room; listeners: Set<(succeeded: boolean) => void>; running: boolean };
type Queue = { loads: Map<string, Load>; active: number };
const queues = new WeakMap<MatrixClient, Queue>();

const loadMembers = async (room: Room): Promise<boolean> => {
  try {
    await room.loadMembersIfNeeded();
    return true;
  } catch (error) {
    logger.warn('[useLoadedRoomMembers] Failed to load room members', error);
    return false;
  }
};

const drain = (queue: Queue): void => {
  for (const [id, load] of queue.loads) {
    if (queue.active >= MAX_PARALLEL) break;
    if (load.running) continue;
    load.running = true;
    queue.active += 1;
    const finish = (succeeded: boolean) => {
      queue.active -= 1;
      queue.loads.delete(id);
      drain(queue);
      load.listeners.forEach((listener) => listener(succeeded));
    };
    void loadMembers(load.room).then(finish);
  }
};

/** Hydrates lazy-loaded members in request order, sharing four lanes across each client. */
export const useLoadedRoomMembers = (mx: MatrixClient, roomIds: readonly string[]): number => {
  const [version, setVersion] = useState(0);
  const key = [...new Set(roomIds)].join('\0');

  useEffect(() => {
    if (!key) return undefined;
    let queue = queues.get(mx);
    if (!queue) queues.set(mx, (queue = { loads: new Map(), active: 0 }));
    const requested: Load[] = [];
    let remaining = 0;
    let dirty = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      clearTimeout(timer);
      timer = undefined;
      if (!dirty) return;
      dirty = false;
      setVersion((count) => count + 1);
    };
    const settled = (succeeded: boolean) => {
      remaining -= 1;
      dirty ||= succeeded;
      if (remaining === 0) flush();
      else if (dirty) timer ??= setTimeout(flush, COALESCE_MS);
    };
    for (const id of key.split('\0')) {
      let load = queue.loads.get(id);
      if (!load) {
        const room = mx.getRoom(id);
        if (!room || room.membersLoaded?.()) continue;
        if (typeof room.loadMembersIfNeeded !== 'function') continue;
        queue.loads.set(id, (load = { room, listeners: new Set(), running: false }));
      }
      load.listeners.add(settled);
      requested.push(load);
      remaining += 1;
    }
    drain(queue);
    return () => {
      clearTimeout(timer);
      requested.forEach((load) => {
        load.listeners.delete(settled);
        if (!load.running && load.listeners.size === 0) queue.loads.delete(load.room.roomId);
      });
    };
  }, [key, mx]);

  return version;
};
