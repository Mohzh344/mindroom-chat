import {
  ClientEvent,
  EventType,
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import {
  readThreadHistory,
  type ThreadHistorySources,
} from '../event-store/threads/readThreadHistory';
import {
  summarizeThreadConversationCost,
  unknownRunAmounts,
} from '../event-store/threads/threadConversationCost';
import { isThreadHistoryEvent } from '../event-store/threads/threadFork';
import type { CostRead } from '../event-store/threads/useThreadConversationCost';
import { isUnreadableYet } from '../matrix/decryptionWaits';
import { isMindroomAgentUserIdForViewer } from '../matrix/protocol/agentIdentity';
import {
  getAiRunInfo,
  getAiRunTokenCounts,
  readOwnStreamStatus,
  TERMINAL_STREAM_STATUSES,
  type AiRunInfo,
} from '../matrix/protocol/aiRun';
import { resolveMessageEdits } from '../matrix/room';
import { isJoinedRoom } from '../navigation/routeVisibility';

type CostArgs = Omit<
  ThreadHistorySources,
  'signal' | 'onThread' | 'redactions' | 'isTrustedSender'
> & {
  threadId: string;
  viewerId?: string;
  ignoredUserIds: ReadonlySet<string>;
};

type CostScope = {
  threads: Map<string, Set<string>>;
  eventIds: Set<string>;
};
type CacheEntry = CostScope & Pick<CostRead, 'cost'>;
type CacheArgs = Omit<CostArgs, 'liveEvents'>;
const costCaches = new WeakMap<
  MatrixClient,
  { entries: Map<string, CacheEntry>; dispose: () => void }
>();
const activeCacheDisposers = new Set<() => void>();

export const disposeConversationCostCaches = () => {
  for (const dispose of activeCacheDisposers) dispose();
};
import.meta.hot?.dispose(disposeConversationCostCaches);

const cacheKey = ({ room, threadId, cutoffEventId, viewerId, ignoredUserIds }: CacheArgs) =>
  JSON.stringify([room.roomId, threadId, cutoffEventId, viewerId, [...ignoredUserIds].sort()]);

const revisionTarget = (event: MatrixEvent) => {
  if (event.isRedaction()) {
    const redacts: unknown = event.getContent().redacts;
    return event.getAssociatedId() ?? (typeof redacts === 'string' ? redacts : undefined);
  }
  const relation = event.getRelation();
  return relation?.rel_type === RelationType.Replace ? relation.event_id : undefined;
};

// A scope has at most one leaf and MAX_FORK_DEPTH ancestors.
const matchesThread = (event: MatrixEvent, ids: Set<string> | undefined) =>
  !!ids && [...ids].some((id) => isThreadHistoryEvent(event, id));

const subscribe = (
  mx: MatrixClient,
  {
    onEvent,
    onDecrypted,
    onReset,
    onMembership,
    onDeleteRoom,
  }: {
    onEvent: (event: MatrixEvent) => void;
    onDecrypted: (event: MatrixEvent) => void;
    onReset: (room?: Room) => void;
    onMembership: (room: Room) => void;
    onDeleteRoom: (id: string) => void;
  }
) => {
  mx.on(ClientEvent.Event, onEvent);
  mx.on(RoomEvent.Redaction, onEvent);
  mx.on(RoomEvent.TimelineReset, onReset);
  mx.on(ClientEvent.Room, onMembership);
  mx.on(ClientEvent.DeleteRoom, onDeleteRoom);
  mx.on(RoomEvent.MyMembership, onMembership);
  mx.on(MatrixEventEvent.Decrypted, onDecrypted);
  return () => {
    mx.off(ClientEvent.Event, onEvent);
    mx.off(RoomEvent.Redaction, onEvent);
    mx.off(RoomEvent.TimelineReset, onReset);
    mx.off(ClientEvent.Room, onMembership);
    mx.off(ClientEvent.DeleteRoom, onDeleteRoom);
    mx.off(RoomEvent.MyMembership, onMembership);
    mx.off(MatrixEventEvent.Decrypted, onDecrypted);
  };
};

const lookupCache = (args: CacheArgs) => {
  const entries = costCaches.get(args.mx)?.entries;
  const key = cacheKey(args);
  const hit = entries?.get(key);
  if (hit) {
    entries?.delete(key);
    entries?.set(key, hit);
  }
  return hit;
};

export const peekCachedConversationCost = (args: CacheArgs): CostRead | undefined => {
  const hit = lookupCache(args);
  return hit && { cost: hit.cost };
};

export const invalidateCachedConversationCost = (args: CacheArgs) => {
  const cache = costCaches.get(args.mx);
  cache?.entries.delete(cacheKey(args));
  if (cache?.entries.size === 0) cache.dispose();
};

const costCache = (mx: MatrixClient, shutdown: AbortSignal) => {
  const existing = costCaches.get(mx);
  if (existing) return existing.entries;
  const entries = new Map<string, CacheEntry>();
  // At most 32 entries; invalidation uses ID lookups, never a walk over the stored history.
  const evict = (matches: (entry: CacheEntry) => boolean) => {
    for (const [key, entry] of entries) if (matches(entry)) entries.delete(key);
    if (!entries.size) dispose();
  };
  const onEvent = (event: MatrixEvent) => {
    const roomId = event.getRoomId();
    if (!roomId) return;
    const target = revisionTarget(event);
    if (target) return evict((entry) => entry.eventIds.has(target));
    if (event.isRedaction()) return onDeleteRoom(roomId);
    return evict((entry) => matchesThread(event, entry.threads.get(roomId)));
  };
  const onDeleteRoom = (id: string) => evict((entry) => entry.threads.has(id));
  const onRoom = (room?: Room) => {
    if (room) onDeleteRoom(room.roomId);
  };
  const unsubscribe = subscribe(mx, {
    onEvent,
    onDecrypted: (event) => {
      if (event.isRelation(RelationType.Replace)) onEvent(event);
    },
    onReset: onRoom,
    onMembership: onRoom,
    onDeleteRoom,
  });
  const onAccountData = (event: MatrixEvent) => {
    // Sync may have suppressed edits from a blocked sender since the snapshot was read.
    if (event.getType() === (EventType.IgnoredUserList as string)) dispose();
  };
  function dispose() {
    entries.clear();
    unsubscribe();
    mx.off(ClientEvent.AccountData, onAccountData);
    shutdown.removeEventListener('abort', dispose);
    costCaches.delete(mx);
    activeCacheDisposers.delete(dispose);
  }
  mx.on(ClientEvent.AccountData, onAccountData);
  shutdown.addEventListener('abort', dispose, { once: true });
  costCaches.set(mx, { entries, dispose });
  activeCacheDisposers.add(dispose);
  return entries;
};

const rememberCost = (args: CacheArgs, shutdown: AbortSignal, entry: CacheEntry) => {
  if (shutdown.aborted) return;
  const entries = costCache(args.mx, shutdown);
  const key = cacheKey(args);
  entries.delete(key);
  entries.set(key, entry);
  if (entries.size > 32) entries.delete(entries.keys().next().value!);
};

const hasAmounts = (run: AiRunInfo) =>
  run.costUsd !== undefined ||
  run.subagentsCostUsd !== undefined ||
  Object.keys(getAiRunTokenCounts(run)).length > 0;

export const watchConversationCost = (
  args: CostArgs,
  lifetime: AbortSignal,
  publish: (read: CostRead) => void,
  { bypassCache = false }: { bypassCache?: boolean } = {}
) => {
  const { threadId, mx, room, viewerId, ignoredUserIds, ...sources } = args;
  const shutdown = sources.scheduler.abortSignal();
  if (lifetime.aborted || shutdown.aborted) return;
  if (bypassCache) invalidateCachedConversationCost(args);
  const cached = bypassCache ? undefined : lookupCache(args);
  let scope: CostScope | undefined = cached;
  let threads = scope?.threads ?? new Map<string, Set<string>>();
  const isTrustedSender = (userId: string) => isMindroomAgentUserIdForViewer(userId, viewerId);
  const redactions = new Map<string, MatrixEvent>();
  // Only IDs are queued during a drain. No sync object can extend the detached snapshot.
  const touched = new Set<string>();
  const editsDuringRead = new Set<string>();
  let arrival = false;
  let held: Map<string | undefined, MatrixEvent> | undefined;
  let displayed: (CostScope & { rows?: typeof held }) | undefined = scope;
  let pendingDecryption = new Set<MatrixEvent>();
  let editsByTarget = new Map<string | undefined, MatrixEvent[]>();
  let read = new AbortController();
  const onThread = (roomId: string, id: string) => {
    const ids = threads.get(roomId);
    if (ids) ids.add(id);
    else threads.set(roomId, new Set([id]));
  };
  const refresh = ({ clear = false } = {}) => {
    if (lifetime.aborted || shutdown.aborted) return;
    if (clear && displayed) {
      displayed = undefined;
      publish({ status: 'loading' });
    }
    if (read.signal.aborted) return;
    read.abort();
    queueMicrotask(() => void load());
  };
  const load = async () => {
    if (lifetime.aborted || shutdown.aborted) return;
    read = new AbortController();
    const current = read.signal;
    arrival = false;
    touched.clear();
    editsDuringRead.clear();
    pendingDecryption.clear();
    held = undefined;
    scope = undefined;
    threads = new Map();
    const redactionsAtStart = redactions.size;
    const history = await readThreadHistory(
      {
        ...sources,
        mx,
        room,
        signal: current,
        onThread,
        redactions: [...redactions.values()],
        isTrustedSender,
        ignoredUserIds,
      },
      threadId
    ).catch(() => undefined);
    if (lifetime.aborted || shutdown.aborted || current.aborted) return;
    if (!history || history.unavailable) {
      displayed = undefined;
      return publish({ status: history ? 'unavailable' : 'failed' });
    }

    const { events, edits, complete, parentUnavailable, supersedableIds } = history;
    held = new Map([...events, ...edits].map((event) => [event.getId(), event]));
    // Unlike an arriving edit, a known redaction must not be published in an obsolete snapshot.
    if ([...redactions.keys()].slice(redactionsAtStart).some((id) => held?.has(id)))
      return refresh({ clear: true });
    const unreadable = history.unreadableEvents?.filter(isUnreadableYet) ?? [];
    pendingDecryption = new Set(unreadable);
    unreadable.forEach((event) => event.on(MatrixEventEvent.Decrypted, onDecrypted));
    current.addEventListener(
      'abort',
      () => {
        unreadable.forEach((event) => event.off(MatrixEventEvent.Decrypted, onDecrypted));
      },
      { once: true }
    );
    editsByTarget = new Map();
    for (const edit of edits) {
      const target = edit.getRelation()?.event_id;
      const siblings = editsByTarget.get(target);
      if (siblings) siblings.push(edit);
      else editsByTarget.set(target, [edit]);
    }
    scope = {
      threads,
      eventIds: new Set([...held.keys()].filter((id): id is string => !!id)),
    };
    displayed = { ...scope, rows: held };
    const cost = summarizeThreadConversationCost(events, {
      historyComplete: complete,
      supersedableIds,
      ignoredUserIds,
      isTrustedSender,
      getEdits: (row) => editsByTarget.get(row.getId()) ?? [],
    });
    const changed = arrival || [...touched].some((id) => scope?.eventIds.has(id));
    if (
      complete &&
      !parentUnavailable &&
      !unreadable.length &&
      !changed &&
      ![...editsDuringRead].some((id) => scope?.eventIds.has(id))
    )
      rememberCost(args, shutdown, { ...scope, cost });
    publish({ status: parentUnavailable ? 'unavailable' : complete ? undefined : 'failed', cost });
    if (changed) refresh();
  };
  const touch = (id: string) => {
    if (!scope) touched.add(id);
    else if (scope.eventIds.has(id)) refresh();
  };
  const onRevision = (event: MatrixEvent) => {
    const roomId = event.getRoomId();
    if (!roomId) return;
    const ids = threads.get(roomId) ?? displayed?.threads.get(roomId);
    if (!ids) return;
    const id = revisionTarget(event);
    if (event.isRedaction()) {
      if (!id) return refresh({ clear: true });
      if (redactions.has(id)) return;
      const relevant = scope?.eventIds.has(id) || displayed?.eventIds.has(id);
      if (scope && !relevant) return;
      redactions.set(id, event);
      if (relevant) refresh({ clear: true });
      return;
    }
    if (id) {
      if (!scope) editsDuringRead.add(id);
      const content = event.getOriginalContent();
      const run = getAiRunInfo(content);
      const edits = editsByTarget.get(id);
      const target = (held ?? displayed?.rows)?.get(id);
      const previous = target && resolveMessageEdits(target, edits ?? []).content;
      const prior = previous && getAiRunInfo(previous);
      const stream = readOwnStreamStatus(content);
      const unknown = stream === 'streaming' && previous && unknownRunAmounts(prior, previous);
      if (
        (!held && !!scope) ||
        TERMINAL_STREAM_STATUSES.has(stream ?? '') ||
        run?.status !== undefined ||
        run?.costUnknown !== undefined ||
        edits?.some(isUnreadableYet) ||
        (target && isUnreadableYet(event)) ||
        (prior && (run ? hasAmounts(prior) && !hasAmounts(run) : !edits)) ||
        (unknown && (unknown.cost || unknown.usage))
      )
        touch(id);
    } else if (matchesThread(event, ids)) {
      if (scope) refresh();
      else arrival = true;
    }
  };
  const onEvent = (event: MatrixEvent) => {
    if (!event.isEncrypted() || !event.isRelation(RelationType.Replace)) onRevision(event);
  };
  const onDecrypted = (event: MatrixEvent) => {
    const copy = held?.get(event.getId());
    if (copy && pendingDecryption.has(copy)) {
      if (!isUnreadableYet(event)) refresh();
    } else if (event.isRelation(RelationType.Replace)) onRevision(event);
  };
  const onReset = (changedRoom: Room | undefined) => {
    const id = changedRoom?.roomId;
    if (id && (threads.has(id) || displayed?.threads.has(id))) refresh();
  };
  const onMembership = (changedRoom: Room) => {
    const { roomId } = changedRoom;
    if (threads.has(roomId) || displayed?.threads.has(roomId))
      refresh({ clear: !isJoinedRoom(changedRoom) });
  };
  const onDeleteRoom = (id: string) => {
    if (threads.has(id) || displayed?.threads.has(id)) refresh({ clear: true });
  };
  const unsubscribe = subscribe(mx, { onEvent, onDecrypted, onReset, onMembership, onDeleteRoom });
  const stop = () => {
    read.abort();
    unsubscribe();
    lifetime.removeEventListener('abort', stop);
    shutdown.removeEventListener('abort', stop);
  };
  lifetime.addEventListener('abort', stop, { once: true });
  shutdown.addEventListener('abort', stop, { once: true });
  if (cached) publish({ cost: cached.cost });
  else {
    publish({ status: 'loading' });
    void load();
  }
};
