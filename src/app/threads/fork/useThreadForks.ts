import { useCallback, useEffect, useSyncExternalStore } from 'react';
import {
  MatrixEventEvent,
  RoomEvent,
  ThreadEvent,
  type EventTimelineSet,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type RoomEventHandlerMap,
  type Thread,
} from 'matrix-js-sdk';
import { getLinkedTimelines } from '../../event-store/timeline/linkedTimelines';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import {
  getRoomStandaloneRoots,
  subscribeRoomStandaloneRoots,
} from '../../event-store/threads/roomStandaloneRoots';
import { parseThreadForkRef } from '../../event-store/threads/threadFork';
import { getRoomPinnedEventIds } from '../../event-store/threads/threadPinning';

export type ThreadFork = { threadId: string; ts: number };

/**
 * The roots among `roots` that fork `threadId`, grouped by the message each was made at (the fork
 * point), oldest first. A root's reference is read from its original content: an edit of it keeps
 * the key, and the original is the one that counts. Replies, redacted events, the thread itself
 * and references that do not parse are not forks.
 */
export const groupThreadForks = (
  roots: Iterable<MatrixEvent>,
  threadId: string,
  roomId?: string
): Map<string, ThreadFork[]> => {
  const seen = new Set<string>();
  const found: Array<{ pointId: string; fork: ThreadFork }> = [];
  for (const root of roots) {
    const rootId = root.getId();
    if (!rootId || rootId === threadId || seen.has(rootId)) continue;
    seen.add(rootId);
    // A reply or an edit relates to another event; a root relates to none.
    if (root.isRedacted() || root.getRelation()?.rel_type) continue;
    const ref = parseThreadForkRef(root.getOriginalContent());
    if (ref?.threadId === threadId && (!ref.roomId || ref.roomId === roomId)) {
      found.push({ pointId: ref.eventId, fork: { threadId: rootId, ts: root.getTs() } });
    }
  }
  found.sort((a, b) => a.fork.ts - b.fork.ts);
  const byPoint = new Map<string, ThreadFork[]>();
  found.forEach(({ pointId, fork }) => {
    byPoint.set(pointId, [...(byPoint.get(pointId) ?? []), fork]);
  });
  return byPoint;
};

const NO_FORKS = new Map<string, ThreadFork[]>();

/** The roots in threads, loaded timelines, standalone history, or pinned outside that history. */
const knownRoots = (room: Room): MatrixEvent[] => [
  ...room.getThreads().flatMap(({ rootEvent }) => rootEvent ?? []),
  ...getLinkedTimelines(room.getUnfilteredTimelineSet().getLiveTimeline()).flatMap((timeline) =>
    timeline.getEvents()
  ),
  ...getRoomStandaloneRoots(room),
  ...getRoomPinnedEventIds(room).flatMap((id) => room.getKnownEvent?.(id) ?? []),
];

const readFork = (room: Room, event: MatrixEvent) => {
  const id = event.getId();
  if (!id || event.isRedacted() || event.getRelation()?.rel_type) return undefined;
  const ref = parseThreadForkRef(event.getOriginalContent());
  if (!ref || ref.threadId === id || (ref.roomId && ref.roomId !== room.roomId)) return undefined;
  return { id, parent: ref.threadId, point: ref.eventId, ts: event.getTs() };
};

const forkIndexes = new WeakMap<Room, ReturnType<typeof createForkIndex>>();
const noop = () => undefined;

const createForkIndex = (room: Room, mx: MatrixClient) => {
  const subscribers = new Set<() => void>();
  const parents = new Map<string, Map<string, MatrixEvent>>();
  const forks = new Map<string, NonNullable<ReturnType<typeof readFork>>>();
  const snapshots = new Map<string, Map<string, ThreadFork[]>>();
  const publish = (parent: string) => {
    const roots = parents.get(parent);
    if (roots?.size) snapshots.set(parent, groupThreadForks(roots.values(), parent, room.roomId));
    else snapshots.delete(parent);
  };
  const remove = (id: string) => {
    const before = forks.get(id);
    if (!before) return undefined;
    forks.delete(id);
    const roots = parents.get(before.parent);
    roots?.delete(id);
    if (!roots?.size) parents.delete(before.parent);
    return before.parent;
  };
  const add = (event: MatrixEvent, fork: NonNullable<ReturnType<typeof readFork>>) => {
    const roots = parents.get(fork.parent) ?? new Map();
    roots.set(fork.id, event);
    parents.set(fork.parent, roots);
    forks.set(fork.id, fork);
  };
  const rebuild = () => {
    parents.clear();
    forks.clear();
    snapshots.clear();
    const seen = new Set<string>();
    for (const event of knownRoots(room)) {
      const id = event.getId();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const fork = readFork(room, event);
      if (fork) add(event, fork);
    }
    parents.forEach((_roots, parent) => publish(parent));
  };
  const notify = () => subscribers.forEach((listener) => listener());
  const update = (event: MatrixEvent, oldEventId?: string) => {
    const id = event.getId();
    if (!id) return;
    const next = readFork(room, event);
    const replacedParent = oldEventId && oldEventId !== id ? remove(oldEventId) : undefined;
    const before = forks.get(id);
    if (
      !replacedParent &&
      before?.parent === next?.parent &&
      before?.point === next?.point &&
      before?.ts === next?.ts
    )
      return;
    const oldParent = remove(id);
    if (next) {
      add(event, next);
      publish(next.parent);
    }
    if (oldParent && oldParent !== next?.parent) publish(oldParent);
    if (replacedParent && replacedParent !== oldParent && replacedParent !== next?.parent)
      publish(replacedParent);
    notify();
  };
  const onTimeline = (
    event: MatrixEvent,
    eventRoom: Room | undefined,
    _start?: boolean,
    removed?: boolean
  ) => {
    if (eventRoom !== room) return;
    if (!removed) update(event);
    else if (forks.has(event.getId() ?? '')) onReset(room);
  };
  const onLocalEcho: RoomEventHandlerMap[RoomEvent.LocalEchoUpdated] = (
    event,
    eventRoom,
    oldId
  ) => {
    if (eventRoom === room && oldId && oldId !== event.getId()) update(event, oldId);
  };
  const onDecrypted = (event: MatrixEvent) => {
    if (event.getRoomId() === room.roomId) update(event);
  };
  const onThread = (thread: Thread | undefined) => {
    if (thread?.rootEvent) update(thread.rootEvent);
  };
  const onReset = (eventRoom?: Room, timelineSet?: EventTimelineSet) => {
    if (eventRoom !== room || timelineSet?.thread) return;
    rebuild();
    notify();
  };
  const removeFork = (id?: string) => {
    const parent = id && remove(id);
    if (parent) {
      publish(parent);
      notify();
    }
  };
  const onRedaction = (event: MatrixEvent, eventRoom: Room) => {
    if (eventRoom === room) removeFork(event.getAssociatedId());
  };
  const onBeforeRedaction = (event: MatrixEvent) => removeFork(event.getId());
  const onRedactionCancelled = (event: MatrixEvent) => {
    const id = event.getAssociatedId();
    const restored = id && room.findEventById(id);
    if (restored) update(restored);
  };
  const onStandaloneRoots = () => onReset(room);
  const onKnown = (_room: Room, ids: readonly string[]) => {
    if (getRoomPinnedEventIds(room).some((id) => ids.includes(id))) onReset(room);
  };
  let unsubscribeStandaloneRoots: (() => void) | undefined;
  return {
    get: (id: string) => snapshots.get(id) ?? NO_FORKS,
    subscribe: (listener: () => void) => {
      if (!subscribers.size) {
        mx.on(RoomEvent.Timeline, onTimeline);
        mx.on(RoomEvent.TimelineReset, onReset);
        mx.on(RoomEvent.Redaction, onRedaction);
        mx.on(MatrixEventEvent.Decrypted, onDecrypted);
        room.on(RoomEvent.LocalEchoUpdated, onLocalEcho);
        room.on(RoomEvent.KnownEventsChanged, onKnown);
        room.on(MatrixEventEvent.BeforeRedaction, onBeforeRedaction);
        room.on(RoomEvent.RedactionCancelled, onRedactionCancelled);
        room.on(ThreadEvent.New, onThread);
        room.on(ThreadEvent.Update, onThread);
        room.on(ThreadEvent.Delete, onStandaloneRoots);
        unsubscribeStandaloneRoots = subscribeRoomStandaloneRoots(room, onStandaloneRoots);
        rebuild();
      }
      subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
        if (subscribers.size) return;
        mx.removeListener(RoomEvent.Timeline, onTimeline);
        mx.removeListener(RoomEvent.TimelineReset, onReset);
        mx.removeListener(RoomEvent.Redaction, onRedaction);
        mx.removeListener(MatrixEventEvent.Decrypted, onDecrypted);
        room.removeListener(RoomEvent.LocalEchoUpdated, onLocalEcho);
        room.removeListener(RoomEvent.KnownEventsChanged, onKnown);
        room.removeListener(MatrixEventEvent.BeforeRedaction, onBeforeRedaction);
        room.removeListener(RoomEvent.RedactionCancelled, onRedactionCancelled);
        room.removeListener(ThreadEvent.New, onThread);
        room.removeListener(ThreadEvent.Update, onThread);
        room.removeListener(ThreadEvent.Delete, onStandaloneRoots);
        unsubscribeStandaloneRoots?.();
        forkIndexes.delete(room);
      };
    },
  };
};

const subscribeToForks = (room: Room, mx: MatrixClient, listener: () => void) => {
  let index = forkIndexes.get(room);
  if (!index) {
    index = createForkIndex(room, mx);
    forkIndexes.set(room, index);
  }
  return index.subscribe(listener);
};

/** Parked overviews keep the index warm across thread opens, without subscribing to renders. */
export const useWarmThreadForkIndex = (room: Room) => {
  const mx = useMatrixClient();
  useEffect(() => {
    let unsubscribe: (() => void) | undefined;
    const timer = setTimeout(() => {
      unsubscribe = subscribeToForks(room, mx, noop);
    }, 0);
    return () => {
      clearTimeout(timer);
      unsubscribe?.();
    };
  }, [mx, room]);
};

/** The known forks of the open thread, grouped by fork point. Does not fetch history. */
export const useThreadForks = (
  room: Room,
  threadId: string | undefined
): Map<string, ThreadFork[]> => {
  const mx = useMatrixClient();
  const enabled = !!threadId;
  const subscribe = useCallback(
    (listener: () => void) => (enabled ? subscribeToForks(room, mx, listener) : noop),
    [room, mx, enabled]
  );
  const snapshot = useCallback(
    () => (threadId && forkIndexes.get(room)?.get(threadId)) || NO_FORKS,
    [room, threadId]
  );
  return useSyncExternalStore(subscribe, snapshot);
};
