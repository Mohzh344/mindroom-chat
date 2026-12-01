import { useEffect, useMemo } from 'react';
import { ClientEvent, MatrixEventEvent, RoomEvent, SyncState } from 'matrix-js-sdk';
import type { IEvent, MatrixEvent, Room } from 'matrix-js-sdk';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  loadCachedRoomEvent,
} from '../event-store/cache/eventRepository';
import { createPreferLiveHydrator } from '../event-store/cache/preferLiveHydrator';
import { useOptionalSyncEngine } from '../event-store/engine/engineContext';
import { usePinnedEventIds } from '../event-store/threads/useThreadPinning';
import { isZeroReplyStandaloneThreadRootEvent as isStandaloneRoot } from '../event-store/threads/compactThreadRootData';
import { useForceUpdate } from '../lib/hooks/useForceUpdate';
import { abortableDelay } from '../lib/waitForScheduledWork';
import { threadListRetryDelay } from '../matrix/client/threadListRetryDelay';
import { getAppliedEdit } from '../matrix/protocol/untrustedContent';
import { findPlacedEvent } from '../matrix/room';
import { createSessionId } from '../matrix/session/sessions';
import { useActiveSession } from '../matrix/session/useSessionStore';

/** Pins can outlive the loaded room timeline, including roots with no replies. */
export const usePinnedThreadEvents = (room: Room, enabled: boolean): MatrixEvent[] => {
  const pins = usePinnedEventIds(room);
  const engine = useOptionalSyncEngine();
  const session = useActiveSession();
  const cacheSession = engine?.sessionId ?? session?.sessionId;
  const [version, refresh] = useForceUpdate();
  useEffect(() => {
    if (!enabled || !pins.length) return undefined;
    const { client: mx, roomId } = room;
    const leaseSession = cacheSession ?? createSessionId(mx.getHomeserverUrl(), mx.getSafeUserId());
    const ids = new Set(pins);
    const caughtUp = new WeakSet<MatrixEvent>();
    const requests = new Map<string, AbortController>();
    let cancelled = false;
    const stop = () => {
      cancelled = true;
      requests.forEach((request) => request.abort());
    };
    const load = (id: string, seed = true) => {
      if (cancelled || findPlacedEvent(room, id)) return;
      requests.get(id)?.abort();
      const request = new AbortController();
      requests.set(id, request);
      const lease = captureCacheStoreWriteLease(leaseSession, roomId);
      const current = () =>
        !request.signal.aborted &&
        isCacheStoreWriteLeaseCurrent(lease) &&
        !findPlacedEvent(room, id);
      const hydrate = createPreferLiveHydrator(room, (event) => {
        if (current() && (event.isRedacted() || isStandaloneRoot(event)))
          catchUp(room.addKnownEvent(event));
      });
      const adopt = async (raw?: Partial<IEvent>) => {
        if (
          current() &&
          raw?.event_id === id &&
          (raw.room_id === undefined || raw.room_id === roomId)
        ) {
          await hydrate(raw);
          if (current()) refresh(); // An in-place merge need not emit KnownEventsChanged.
        }
      };
      const fetch = async (retries = 0): Promise<Partial<IEvent> | undefined> => {
        if (!current()) return undefined;
        try {
          return await mx.fetchRoomEvent(roomId, id);
        } catch (error) {
          const delay = retries < 3 ? threadListRetryDelay(error, retries) : undefined;
          if (delay === undefined || delay < 0 || !current()) return undefined;
          await abortableDelay(delay, request.signal);
          return fetch(retries + 1);
        }
      };
      // Let synchronous room deletion/engine teardown finish before using the new lease.
      void Promise.resolve()
        .then(async () => {
          if (current() && seed && cacheSession && !room.findEventById(id))
            await adopt(await loadCachedRoomEvent(cacheSession, roomId, id).catch(() => undefined));
          await adopt(await fetch());
        })
        .catch(() => undefined);
    };
    const catchUp = (root: MatrixEvent) => {
      if (root.isRedacted()) return;
      const targets = [root, getAppliedEdit(root)].flatMap((event) => {
        if (!event || caughtUp.has(event)) return [];
        caughtUp.add(event);
        return event.getId() ?? [];
      });
      if (!targets.length) return;
      // Room reattaches held edits. Replay only redactions that arrived before their target.
      for (const timeline of room.getUnfilteredTimelineSet().getTimelines()) {
        for (const event of timeline.getEvents()) {
          const target = event.getAssociatedId();
          if (event.isRedaction() && target && targets.includes(target))
            room.tryApplyRedaction(event, [], false);
        }
      }
    };
    const onKnown = (_room: Room, changed: readonly string[], initial = false) => {
      const changedPins = changed.filter((id) => ids.has(id));
      for (const id of changedPins) {
        const root = room.findEventById(id);
        // A cache clear can revoke the lease before its IDB delete commits.
        if (initial || !root) load(id, initial);
        if (root) catchUp(root);
      }
      if (changedPins.length) refresh();
    };
    const relevant = (id?: string) =>
      id && (ids.has(id) || pins.some((pin) => room.findEventById(pin)?.replacingEventId() === id));
    const onChange = (event: MatrixEvent) => {
      const id = event.getId();
      if (relevant(id) || relevant(event.getAssociatedId())) refresh();
      if (!id || !ids.has(id)) return;
      const edit = getAppliedEdit(event);
      if (!edit || caughtUp.has(edit)) return;
      // The mapper may emit Replaced before it stores the raw bundle.
      queueMicrotask(() => {
        if (!cancelled && room.findEventById(id) === event) catchUp(event);
      });
    };
    const onSync = (state: SyncState, previous: SyncState | null) => {
      const wasReady = previous === SyncState.Syncing || previous === SyncState.Prepared;
      if (state === SyncState.Prepared || (state === SyncState.Syncing && !wasReady))
        pins.forEach((id) => load(id));
    };
    const onDelete = (id: string) => {
      if (id === roomId) stop();
    };
    const roomChanges = [
      RoomEvent.Timeline,
      RoomEvent.Redaction,
      RoomEvent.RedactionCancelled,
      MatrixEventEvent.BeforeRedaction,
    ] as const;
    const clientChanges = [MatrixEventEvent.Replaced, MatrixEventEvent.Decrypted] as const;
    roomChanges.forEach((name) => room.on(name, onChange));
    clientChanges.forEach((name) => mx.on(name, onChange));
    room.on(RoomEvent.KnownEventsChanged, onKnown);
    mx.on(ClientEvent.Sync, onSync);
    mx.on(ClientEvent.DeleteRoom, onDelete);
    onKnown(room, pins, true);
    return () => {
      stop();
      roomChanges.forEach((name) => room.removeListener(name, onChange));
      clientChanges.forEach((name) => mx.removeListener(name, onChange));
      room.removeListener(RoomEvent.KnownEventsChanged, onKnown);
      mx.removeListener(ClientEvent.Sync, onSync);
      mx.removeListener(ClientEvent.DeleteRoom, onDelete);
    };
  }, [enabled, pins, room, engine, cacheSession, refresh]);
  return useMemo(() => {
    void version;
    return enabled
      ? pins
          .map((id) => room.findEventById(id))
          .filter((event): event is MatrixEvent => isStandaloneRoot(event))
      : [];
  }, [enabled, pins, room, version]);
};
