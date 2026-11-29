import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useAtomValue } from 'jotai';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { useForceUpdate } from '../../lib/hooks/useForceUpdate';
import { createExpiryTimer } from '../../matrix/protocol/activeRunsContract';
import { noEntriesAtom, roomEntriesAtom } from './roomThreadEntries';
import { getThreadSignalsReader, subscribeRoomSignals } from './threadSignalsReader';

const EMPTY: ReadonlySet<string> = new Set();

/** Foreground requests on threads that would otherwise rest in Later. */
export const useRoomWaitingSignals = (
  room: Room,
  mx: MatrixClient,
  userId: string | undefined,
  candidateRootIds: readonly string[]
): ReadonlySet<string> => {
  const enabled = !!userId && typeof mx?.on === 'function' && candidateRootIds.length > 0;
  const entries = useAtomValue(enabled ? roomEntriesAtom(room.roomId) : noEntriesAtom);
  const [version, refresh] = useForceUpdate();
  useEffect(
    () => (enabled ? subscribeRoomSignals(mx, room.roomId, refresh) : undefined),
    [enabled, mx, room.roomId, refresh]
  );

  const { waiting, expiry } = useMemo(() => {
    void version;
    if (!enabled || !userId) return { waiting: EMPTY, expiry: undefined };
    const now = Date.now();
    const next = new Set<string>();
    let expiry: number | undefined;
    const reader = getThreadSignalsReader(mx);
    for (const id of candidateRootIds) {
      const entry = entries.get(id);
      if (!entry) continue;
      const signals = reader.read(room, entry, userId, now);
      if (!signals.pendingApproval && !signals.pendingQuestion) continue;
      next.add(id);
      const { waitsUntil } = signals;
      if (waitsUntil !== undefined && waitsUntil > now)
        expiry = Math.min(expiry ?? Infinity, waitsUntil);
    }
    return { waiting: next, expiry };
  }, [enabled, candidateRootIds, entries, mx, room, userId, version]);

  useEffect(() => {
    if (expiry === undefined) return undefined;
    const timer = createExpiryTimer(() => (Date.now() >= expiry ? refresh() : timer.arm(expiry)));
    timer.arm(expiry);
    return timer.clear;
  }, [expiry, refresh]);

  const previous = useRef(EMPTY);
  const same =
    previous.current.size === waiting.size && [...waiting].every((id) => previous.current.has(id));
  const stable = same ? previous.current : waiting;
  useLayoutEffect(() => {
    previous.current = stable;
  }, [stable]);
  return stable;
};
