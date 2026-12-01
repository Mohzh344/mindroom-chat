import {
  ClientEvent,
  Direction,
  Filter,
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  type IEvent,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { ThreadEvent, type Thread } from 'matrix-js-sdk/lib/models/thread';
import { isRecord } from '../../lib/isRecord';
import { afterNextPaint } from '../../lib/nextPaint';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { findPlacedEvent } from '../../matrix/room';
import { abortableDelay, waitForScheduledWork } from '../../lib/waitForScheduledWork';
import {
  isBackgroundInteractionBusy,
  waitForInteractionIdle,
} from '../../navigation/interactionIdle';
import {
  hasBundledThreadReplies,
  isRawStandaloneRootCandidate,
  loadCachedStandaloneRootsForRoom,
  MAX_STANDALONE_ROOTS,
} from '../cache/db/cacheStoreStandaloneRoots';
import {
  subscribeCacheStoreRevocation,
  isOtherRoomEvent,
  isRawLocalEchoEvent,
} from '../cache/eventRepository';
import { createPreferLiveHydrator } from '../cache/preferLiveHydrator';
import type { OfflineRoomController } from '../engine/roomOfflineState';
import { getFirstLinkedTimeline } from '../timeline/linkedTimelines';
import { isZeroReplyStandaloneThreadRootEvent } from './compactThreadRootData';
import { isVisibleThreadTextMessageEventType } from './threadUtils';
import { registerStandaloneRootSyncHooks } from './standaloneRootSyncHooks';
import { createThreadListRetry } from './threadListRetry';

const PAGE_SIZE = 200;
const MAX_REMOTE_PAGES = 50; // At most 10,000 wire events, even with sparse pages.
type Status = 'loading' | 'partial' | 'complete' | 'error';
type Listener = (wake?: true) => void;
type Options = {
  room: Room;
  sessionId: string;
  offline?: Pick<OfflineRoomController, 'isHistoryDownloadActive'> | undefined;
  signal: AbortSignal;
};
type CacheRead = Omit<
  NonNullable<Awaited<ReturnType<typeof loadCachedStandaloneRootsForRoom>>>,
  'events'
>;
type Catalog = {
  rootIds: Set<string>;
  cachedIds: Set<string>;
  deletedRoots: Set<string>;
  snapshot?: MatrixEvent[];
  cache?: CacheRead | null; // undefined: unchecked; null: unavailable.
  nextToken?: string;
  pendingEdits: Map<string, RawRoot[]>;
  status: Status;
  work?: { owner: AbortSignal; abort: AbortController; promise: Promise<void> };
  timer?: ReturnType<typeof setTimeout>;
};
const settled = (catalog: Catalog, more: boolean) =>
  catalog.cache !== undefined &&
  (catalog.status === 'complete' || (catalog.status === 'partial' && !more));
const catalogs = new WeakMap<Room, Catalog>();
const listeners = new WeakMap<Room, Set<Listener>>();
const emptyRoots: readonly MatrixEvent[] = [];
const notify = (room: Room, wake?: true) =>
  listeners.get(room)?.forEach((listener) => listener(wake));
const changed = (room: Room, catalog: Catalog) => {
  delete catalog.snapshot;
  catalog.timer ??= setTimeout(() => {
    delete catalog.timer;
    notify(room);
  }, 150);
};

export const subscribeRoomStandaloneRoots = (room: Room, listener: Listener) => {
  const subscriptions = listeners.get(room) ?? new Set<Listener>();
  listeners.set(room, subscriptions);
  subscriptions.add(listener);
  return () => {
    subscriptions.delete(listener);
  };
};
export const hasNoKnownReplies = (thread: Thread | null | undefined, event: MatrixEvent): boolean =>
  !thread?.length &&
  !thread?.replyToEvent &&
  !hasBundledThreadReplies(event.getUnsigned()) &&
  isZeroReplyStandaloneThreadRootEvent(event);

const isStandaloneRoot = (room: Room, event: MatrixEvent, id: string) =>
  !isKnownRedactedEventId(room, id) && hasNoKnownReplies(room.getThread(id), event);

export const getRoomStandaloneRoots = (room: Room): readonly MatrixEvent[] => {
  const catalog = catalogs.get(room);
  if (!catalog?.rootIds.size) return emptyRoots;
  return (catalog.snapshot ??= [...catalog.rootIds]
    .flatMap((id) => {
      const event = room.findEventById(id);
      return event && isStandaloneRoot(room, event, id) ? [event] : [];
    })
    .sort((a, b) => b.getTs() - a.getTs()));
};
export const isRoomStandaloneRootCached = (room: Room, id: string) =>
  catalogs.get(room)?.cachedIds.has(id) === true;
export const isDeletedThreadStandaloneRoot = (room: Room, id: string): boolean =>
  catalogs.get(room)?.deletedRoots.has(id) === true;
export const getRoomStandaloneRootsStatus = (room: Room): Status =>
  catalogs.get(room)?.status ?? 'loading';

const forget = (room: Room, catalog: Catalog, id: string) => {
  catalog.rootIds.delete(id);
  room.forgetKnownEvent(id);
};
const remember = (room: Room, catalog: Catalog, event: MatrixEvent, id: string) => {
  catalog.rootIds.add(id);
  room.addKnownEvent(event);
};

const isTombstone = (raw: Partial<IEvent>) =>
  raw.state_key === undefined &&
  !!raw.unsigned?.redacted_because &&
  isVisibleThreadTextMessageEventType(raw.type);

type RawRoot = Partial<IEvent> & Pick<IEvent, 'event_id'>;
const hydrateBatch = async (
  room: Room,
  catalog: Catalog,
  raws: RawRoot[],
  current: () => boolean,
  cached: boolean
) => {
  const hydrate = createPreferLiveHydrator(room);
  const events = await Promise.all(
    raws.filter((raw) => !isKnownRedactedEventId(room, raw.event_id)).map(hydrate)
  );
  if (!current()) return;
  for (const event of events) {
    const id = event.getId();
    if (
      !id ||
      event.isState() ||
      event.status ||
      !(event.isRedacted() || isStandaloneRoot(room, event, id))
    )
      continue;
    const unsigned = event.getUnsigned();
    const relations = unsigned['m.relations'];
    if (relations && RelationType.Thread in relations && !hasBundledThreadReplies(unsigned)) {
      const rest = { ...relations };
      delete rest[RelationType.Thread];
      event.setUnsigned({ ...unsigned, 'm.relations': rest });
    }
    remember(room, catalog, event, id);
    if (cached) catalog.cachedIds.add(id);
  }
  // Already decrypted child relations settle their replacement choice in a microtask.
  await Promise.resolve();
};

const clearScanCursor = (catalog: Catalog) => {
  delete catalog.nextToken;
  catalog.pendingEdits.clear();
};

const finishScan = (catalog: Catalog) => {
  clearScanCursor(catalog);
  catalog.status = 'complete';
};

const invalidate = (room: Room, catalog: Catalog, reset: boolean) => {
  catalog.work?.abort.abort();
  delete catalog.cache;
  if (!reset) delete catalog.snapshot;
  if (reset || (catalog.status !== 'error' && catalog.status !== 'partial'))
    clearScanCursor(catalog);
  if (reset) catalog.status = 'loading';
  notify(room, true);
};
export const notifyStandaloneRootRecovery = (room: Room, events?: readonly MatrixEvent[]) => {
  const catalog = catalogs.get(room);
  if (!catalog) return;
  const redactedIds = new Set(
    events?.filter((event) => event.isRedaction()).map((event) => event.getAssociatedId())
  );
  events?.forEach((event) => {
    const id = event.getId();
    const targetId = event.getAssociatedId();
    if (event.isRedaction() && targetId && !findPlacedEvent(room, targetId)) {
      const target = room.getKnownEvent(targetId);
      if (!target || !target.isRedacted()) room.tryApplyRedaction(event, [], false);
    } else if (id && isTombstone(event.event)) {
      remember(room, catalog, event, id);
    } else if (targetId && room.getKnownEvent(targetId) && !redactedIds.has(id)) {
      room.relations.aggregateChildEvent(event);
    }
  });
  invalidate(room, catalog, false);
};
export const reopenStandaloneRootScan = (room: Room) => {
  const catalog = catalogs.get(room);
  if (catalog) invalidate(room, catalog, true);
};

registerStandaloneRootSyncHooks({ notifyStandaloneRootRecovery, reopenStandaloneRootScan });

const atActiveRootLimit = (room: Room, { rootIds }: Catalog) =>
  rootIds.size >= MAX_STANDALONE_ROOTS &&
  getRoomStandaloneRoots(room).length >= MAX_STANDALONE_ROOTS;

/* eslint-disable no-await-in-loop -- Keep mapping, decryption, and page requests paced. */
const scan = async (options: Options, catalog: Catalog, signal: AbortSignal, more: boolean) => {
  const { room, sessionId, offline } = options;
  const { client: mx, roomId } = room;
  const direction = Direction.Backward;
  const current = () => !signal.aborted;
  const downloading = () => Boolean(catalog.cache && offline?.isHistoryDownloadActive(room.roomId));
  const add = async (events: RawRoot[], cached = false) => {
    for (let offset = 0; offset < events.length && current(); offset += PAGE_SIZE) {
      await hydrateBatch(room, catalog, events.slice(offset, offset + PAGE_SIZE), current, cached);
      if (offset + PAGE_SIZE < events.length) await abortableDelay(0, signal);
    }
    if (current() && events.length) changed(room, catalog);
  };
  for (let page = 0; page < (more ? 1 : MAX_REMOTE_PAGES); page += 1) {
    const before = catalog.cache?.nextBefore;
    if (catalog.cache !== undefined && (!before || (!more && atActiveRootLimit(room, catalog))))
      break;
    const result = await loadCachedStandaloneRootsForRoom({
      sessionId,
      roomId,
      before,
      signal,
      maxRoots: before ? PAGE_SIZE : Math.max(MAX_STANDALONE_ROOTS, catalog.cachedIds.size),
    }).catch(() => undefined); // Unreadable coverage is not an empty cache.
    if (!current()) return;
    if (result) {
      const { events, ...cache } = result;
      await add(events, true);
      if (!current()) return;
      if (!before && !cache.nextBefore) {
        const ids = new Set(events.map((event) => event.event_id));
        catalog.cachedIds.forEach((id) => {
          if (!ids.has(id) && !room.findEventById(id)?.isRedacted()) forget(room, catalog, id);
        });
        catalog.cachedIds = ids;
        delete catalog.snapshot;
      }
      catalog.cache = cache;
      if (!cache.nextBefore && !cache.hasGap && cache.offline.exhausted) finishScan(catalog);
    } else {
      catalog.cache = null;
      // An invalidated completion is not authoritative if its cache cannot be reread.
      if (catalog.status === 'complete') catalog.status = 'loading';
    }
  }
  const cache = catalog.cache;
  if (cache?.nextBefore) {
    catalog.status = 'partial';
    return;
  }
  if (settled(catalog, more) || downloading()) return;
  const first = getFirstLinkedTimeline(room.getLiveTimeline(), direction);
  const from =
    catalog.nextToken ??
    (cache && !cache.hasGap ? cache.offline.nextToken : undefined) ??
    first.getPaginationToken(direction);
  if (from === null) {
    // An empty pre-sync timeline has a null token too. Wait for its live edge.
    if (!cache?.hasGap && first.getEvents().length > 0) finishScan(catalog);
    return;
  }
  catalog.nextToken = from;
  if (!more && atActiveRootLimit(room, catalog)) {
    catalog.status = 'partial';
    return;
  }
  const filter = Filter.fromJson(mx.getUserId() ?? '', '', {
    room: { timeline: { types: ['m.room.message', 'm.room.encrypted'] } },
  });
  const { pendingEdits } = catalog; // Carry unmatched edits forward with the filtered cursor.
  const hydrate = createPreferLiveHydrator(room);
  const visited = new Set<string>();
  const retry = createThreadListRetry(room, current);
  for (let page = 0; page < (more ? 1 : MAX_REMOTE_PAGES); page += 1) {
    if (page > 0) {
      await waitForScheduledWork(signal, afterNextPaint);
      await waitForInteractionIdle(signal, isBackgroundInteractionBusy);
    }
    if (!current() || downloading()) return;
    const token: string = catalog.nextToken;
    visited.add(token);
    // Filtered cursors skip state and must never be persisted or added to a timeline.
    let response;
    try {
      response = await mx.createMessagesRequest(roomId, token, PAGE_SIZE, direction, filter);
    } catch (error) {
      const wait = retry.after(error, token);
      if (!wait) throw error;
      signal.addEventListener('abort', retry.wake, { once: true });
      if (current() && catalog.status === 'loading') {
        catalog.status = 'error';
        notify(room);
      }
      if (!(await wait.finally(() => signal.removeEventListener('abort', retry.wake)))) throw error;
      page -= 1;
      continue;
    }
    if (!current()) return;
    const chunk: RawRoot[] = response.chunk ?? [];
    for (const raw of chunk.slice(0, PAGE_SIZE)) {
      const relation: unknown = raw.content?.['m.relates_to'];
      if (
        !isRecord(relation) ||
        relation.rel_type !== RelationType.Replace ||
        typeof relation.event_id !== 'string' ||
        !relation.event_id ||
        typeof raw.event_id !== 'string' ||
        !raw.event_id ||
        raw.state_key !== undefined ||
        isRawLocalEchoEvent(raw) ||
        (raw.room_id !== undefined && typeof raw.room_id !== 'string') ||
        isOtherRoomEvent(raw, roomId) ||
        isTombstone(raw) ||
        isKnownRedactedEventId(room, raw.event_id)
      )
        continue;
      const targetId = relation.event_id;
      const edits = pendingEdits.get(targetId) ?? [];
      edits.push(raw);
      pendingEdits.set(targetId, edits);
    }
    await add(
      chunk.filter(
        (raw) =>
          ((catalog.rootIds.has(raw.event_id) || isTombstone(raw)) &&
            (raw.room_id === undefined || typeof raw.room_id === 'string') &&
            !isOtherRoomEvent(raw, roomId)) ||
          isRawStandaloneRootCandidate(raw, roomId)
      )
    );
    if (!current()) return;
    const edits = [...pendingEdits].flatMap(([id, raws]) => {
      if (!catalog.rootIds.has(id) || !room.getKnownEvent(id)) return [];
      pendingEdits.delete(id);
      return raws;
    });
    if (edits.length) {
      const mapped = await Promise.all(edits.map(hydrate));
      if (!current()) return;
      let aggregated = false;
      for (const event of mapped) {
        const relation = event.getRelation();
        const id = relation?.event_id;
        if (relation?.rel_type !== RelationType.Replace || !id || !catalog.rootIds.has(id))
          continue;
        const root = room.getKnownEvent(id);
        if (!root || root.isRedacted() || root.getSender() !== event.getSender()) continue;
        room.relations.aggregateChildEvent(event);
        aggregated = true;
      }
      if (aggregated) changed(room, catalog);
    }
    if (!response.end || response.end === token) {
      finishScan(catalog);
      return;
    }
    catalog.nextToken = response.end;
    if (visited.has(response.end) || (!more && atActiveRootLimit(room, catalog))) break;
  }
  catalog.status = 'partial';
};
/* eslint-enable no-await-in-loop */

const createCatalog = (room: Room, sessionId: string): Catalog => {
  const { client } = room;
  const catalog: Catalog = {
    rootIds: new Set(),
    cachedIds: new Set(),
    deletedRoots: new Set(),
    pendingEdits: new Map(),
    status: 'loading',
  };
  catalogs.set(room, catalog);
  const onEvent = (event: MatrixEvent) => {
    if (
      catalog.rootIds.has(event.getId() ?? '') ||
      catalog.rootIds.has(event.getAssociatedId() ?? '')
    )
      changed(room, catalog);
  };
  const onThread = (thread: Thread) => {
    if (!catalog.rootIds.has(thread.id) || room.getThread(thread.id) !== thread) return;
    if (thread.length || thread.replyToEvent) catalog.deletedRoots.delete(thread.id);
    changed(room, catalog);
  };
  const onThreadDelete = (thread: Thread) => {
    const root = thread.rootEvent;
    if (!root || !isZeroReplyStandaloneThreadRootEvent(root)) return;
    catalog.deletedRoots.add(thread.id);
    catalog.rootIds.add(thread.id);
    changed(room, catalog);
  };
  room.on(ThreadEvent.Delete, onThreadDelete);
  const roomChanges = [
    MatrixEventEvent.BeforeRedaction,
    RoomEvent.RedactionCancelled,
    RoomEvent.Timeline,
  ] as const;
  const clientChanges = [MatrixEventEvent.Replaced, MatrixEventEvent.Decrypted] as const;
  room.on(ThreadEvent.New, onThread);
  room.on(ThreadEvent.Update, onThread);
  roomChanges.forEach((name) => room.on(name, onEvent));
  clientChanges.forEach((name) => client.on(name, onEvent));
  const dispose = () => {
    if (catalogs.get(room) !== catalog) return;
    unsubscribeRevocation();
    client.removeListener(ClientEvent.DeleteRoom, onDeleteRoom);
    catalogs.delete(room);
    catalog.work?.abort.abort();
    clearScanCursor(catalog);
    clearTimeout(catalog.timer);
    room.removeListener(ThreadEvent.Delete, onThreadDelete);
    room.removeListener(ThreadEvent.New, onThread);
    room.removeListener(ThreadEvent.Update, onThread);
    roomChanges.forEach((name) => room.removeListener(name, onEvent));
    clientChanges.forEach((name) => client.removeListener(name, onEvent));
    catalog.rootIds.forEach((id) => forget(room, catalog, id));
    notify(room);
  };
  const onDeleteRoom = (id: string) => {
    if (id === room.roomId) dispose();
  };
  const unsubscribeRevocation = subscribeCacheStoreRevocation(sessionId, (revokedRoomId) => {
    if (!revokedRoomId || revokedRoomId === room.roomId) dispose();
  });
  client.on(ClientEvent.DeleteRoom, onDeleteRoom);
  return catalog;
};

export const loadRoomStandaloneRoots = (options: Options, more = false): Promise<void> => {
  const { room, sessionId, signal: owner } = options;
  if (owner.aborted) return Promise.resolve();
  const catalog = catalogs.get(room) ?? createCatalog(room, sessionId);
  const active = catalog.work;
  if (active?.owner === owner && !active.abort.signal.aborted) return active.promise;
  if (settled(catalog, more)) return Promise.resolve();
  active?.abort.abort();
  const abort = new AbortController();
  const cancel = () => abort.abort();
  owner.addEventListener('abort', cancel, { once: true });
  const promise = scan(options, catalog, abort.signal, more)
    .catch(() => {
      if (!abort.signal.aborted) catalog.status = 'error';
    })
    .finally(() => {
      owner.removeEventListener('abort', cancel);
      if (catalog.work?.abort !== abort) return;
      delete catalog.work;
      if (!abort.signal.aborted) notify(room);
    });
  catalog.work = { owner, abort, promise };
  return promise;
};
