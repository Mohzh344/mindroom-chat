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
  type RoomEventHandlerMap,
} from 'matrix-js-sdk';
import { ThreadEvent, type Thread } from 'matrix-js-sdk/lib/models/thread';
import { isRecord } from '../../lib/isRecord';
import { afterNextPaint } from '../../lib/nextPaint';
import { isClientClosed, onClientClose } from '../../matrix/client/closeClient';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { findPlacedEvent } from '../../matrix/room';
import { abortableDelay, waitForScheduledWork } from '../../lib/waitForScheduledWork';
import {
  isBackgroundInteractionBusy,
  waitForInteractionIdle,
} from '../../navigation/interactionIdle';
import {
  hasBundledThreadReplies,
  isConfirmedRoomRawEvent,
  isRawStandaloneRootCandidate,
  loadCachedStandaloneRootsForRoom,
  MAX_STANDALONE_ROOTS,
} from '../cache/db/cacheStoreStandaloneRoots';
import { subscribeCacheStoreRevocation } from '../cache/db/cacheStoreDb';
import { createPreferLiveHydrator } from '../cache/preferLiveHydrator';
import type { OfflineRoomController } from '../engine/roomOfflineState';
import { getFirstLinkedTimeline } from '../timeline/linkedTimelines';
import { isZeroReplyStandaloneThreadRootEvent } from './compactThreadRootData';
import { isVisibleThreadTextMessageEventType } from './threadUtils';
import type { SyncEngine } from '../engine/types';
import { createThreadListRetry } from './threadListRetry';
import { getRoomPinnedEventIds } from './threadPinning';

const PAGE_SIZE = 200;
const MAX_REMOTE_PAGES = 50; // At most 10,000 wire events, even with sparse pages.
type Status = 'loading' | 'partial' | 'complete' | 'error';
type Listener = () => void;
type Options = {
  room: Room;
  sessionId: string;
  offline?: Pick<OfflineRoomController, 'isHistoryDownloadActive'> | undefined;
  signal: AbortSignal;
  subscribeRoomRecovery?: SyncEngine['subscribeRoomRecovery'] | undefined;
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
  pendingEdits: Map<string, Map<string, RawRoot>>;
  consumers: Map<AbortSignal, Options>;
  lifetime: AbortController;
  unsubscribeRecovery?: () => void;
  status: Status;
  work?: { more: boolean; abort: AbortController; promise: Promise<void>; queuedMore?: true };
  timer?: ReturnType<typeof setTimeout>;
};
const settled = (catalog: Catalog, more: boolean) =>
  catalog.cache !== undefined &&
  (catalog.status === 'complete' || (catalog.status === 'partial' && !more));
const catalogs = new WeakMap<Room, Catalog>();
const listeners = new WeakMap<Room, Set<Listener>>();
const emptyRoots: readonly MatrixEvent[] = [];
const notify = (room: Room) => listeners.get(room)?.forEach((listener) => listener());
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
  return () => subscriptions.delete(listener);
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
const clearScanCursor = (catalog: Catalog) => {
  delete catalog.nextToken;
  catalog.pendingEdits.clear();
};

const finishScan = (catalog: Catalog) => {
  clearScanCursor(catalog);
  catalog.status = 'complete';
};

const stopScan = (catalog: Catalog) => {
  catalog.work?.abort.abort();
  delete catalog.work;
};

const invalidate = (room: Room, catalog: Catalog, reset: boolean) => {
  const more = !reset && (catalog.work?.more || catalog.work?.queuedMore);
  stopScan(catalog);
  delete catalog.cache;
  if (!reset) delete catalog.snapshot;
  if (reset || (catalog.status !== 'error' && catalog.status !== 'partial'))
    clearScanCursor(catalog);
  if (reset) catalog.status = 'loading';
  void kickScan(catalog, more);
  notify(room);
};
const handleRecovery = (room: Room, catalog: Catalog, events?: readonly MatrixEvent[]) => {
  const redactedIds = new Set(
    events?.filter((event) => event.isRedaction()).map((event) => event.getAssociatedId())
  );
  events?.forEach((event) => {
    const id = event.getId();
    const targetId = event.getAssociatedId();
    if (event.isRedaction() && targetId && !findPlacedEvent(room, targetId)) {
      if (!room.getKnownEvent(targetId)?.isRedacted()) room.tryApplyRedaction(event, [], false);
    } else if (id && isTombstone(event.event)) {
      remember(room, catalog, event, id);
    } else if (targetId && room.getKnownEvent(targetId) && !redactedIds.has(id)) {
      room.relations.aggregateChildEvent(event);
    }
  });
  invalidate(room, catalog, false);
};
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
  const pageLimit = more ? 1 : MAX_REMOTE_PAGES;
  const hydrate = createPreferLiveHydrator(room);
  const add = async (raws: RawRoot[], cached = false) => {
    for (let offset = 0; offset < raws.length && current(); offset += PAGE_SIZE) {
      const events = await Promise.all(
        raws
          .slice(offset, offset + PAGE_SIZE)
          .filter((raw) => !isKnownRedactedEventId(room, raw.event_id))
          .map(hydrate)
      );
      if (!current()) return;
      for (const event of events) {
        const id = event.getId();
        if (!id || event.isState() || event.status) continue;
        if (!event.isRedacted() && !isStandaloneRoot(room, event, id)) continue;
        const unsigned = event.getUnsigned();
        const { [RelationType.Thread]: thread, ...rest } = unsigned['m.relations'] ?? {};
        if (thread && !hasBundledThreadReplies(unsigned))
          event.setUnsigned({ ...unsigned, 'm.relations': rest });
        remember(room, catalog, event, id);
        if (cached) catalog.cachedIds.add(id);
      }
      if (offset + PAGE_SIZE < raws.length) await abortableDelay(0, signal);
    }
    // Let the SDK settle child-relation replacements before publishing the batch.
    await Promise.resolve();
    if (current() && raws.length) changed(room, catalog);
  };
  for (let page = 0; page < pageLimit; page += 1) {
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
        const pins = new Set(getRoomPinnedEventIds(room));
        const ids = new Set(events.map((event) => event.event_id));
        catalog.cachedIds.forEach((id) => {
          if (ids.has(id) || room.findEventById(id)?.isRedacted()) return;
          if (pins.has(id)) catalog.rootIds.delete(id);
          else forget(room, catalog, id);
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
  const visited = new Set<string>();
  const retry = createThreadListRetry(room, current);
  for (let page = 0; page < pageLimit; page += 1) {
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
    const chunk = (response.chunk ?? []).slice(0, PAGE_SIZE);
    for (const raw of chunk) {
      const relation: unknown = raw.content?.['m.relates_to'];
      if (
        !isRecord(relation) ||
        relation.rel_type !== RelationType.Replace ||
        typeof relation.event_id !== 'string' ||
        !relation.event_id ||
        !isConfirmedRoomRawEvent(raw, roomId) ||
        isTombstone(raw) ||
        isKnownRedactedEventId(room, raw.event_id)
      )
        continue;
      const targetId = relation.event_id;
      const edits = pendingEdits.get(targetId) ?? new Map();
      edits.set(raw.event_id, raw);
      pendingEdits.set(targetId, edits);
    }
    await add(
      chunk.filter(
        (raw) =>
          (isConfirmedRoomRawEvent(raw, roomId) &&
            (catalog.rootIds.has(raw.event_id) || isTombstone(raw))) ||
          isRawStandaloneRootCandidate(raw, roomId)
      )
    );
    if (!current()) return;
    const ready = [...pendingEdits].filter(
      ([id]) => catalog.rootIds.has(id) && room.getKnownEvent(id)
    );
    if (ready.length) {
      const mapped = await Promise.all(
        ready.flatMap(([, raws]) => [...raws.values()].map(hydrate))
      );
      if (!current()) return;
      ready.forEach(([id]) => pendingEdits.delete(id));
      for (const event of mapped) {
        const relation = event.getRelation();
        const id = relation?.event_id;
        if (relation?.rel_type !== RelationType.Replace || !id || !catalog.rootIds.has(id))
          continue;
        const root = room.getKnownEvent(id);
        if (!root || root.isRedacted() || root.getSender() !== event.getSender()) continue;
        room.relations.aggregateChildEvent(event);
      }
      changed(room, catalog);
    }
    for (const { event_id: id } of chunk) {
      if (typeof id === 'string' && !catalog.rootIds.has(id)) pendingEdits.delete(id);
    }
    const next = response.end;
    if (!next || next === token) return finishScan(catalog);
    catalog.nextToken = next;
    if (visited.has(next) || (!more && atActiveRootLimit(room, catalog))) break;
  }
  catalog.status = 'partial';
};
/* eslint-enable no-await-in-loop */

const createCatalog = ({ room, sessionId }: Options): Catalog => {
  const { client } = room;
  const catalog: Catalog = {
    rootIds: new Set(),
    cachedIds: new Set(),
    deletedRoots: new Set(),
    pendingEdits: new Map(),
    consumers: new Map(),
    lifetime: new AbortController(),
    status: 'loading',
  };
  catalogs.set(room, catalog);
  const onTimelineReset: RoomEventHandlerMap[RoomEvent.TimelineReset] = (_room, timelineSet) => {
    if (timelineSet === room.getUnfilteredTimelineSet()) invalidate(room, catalog, true);
  };
  room.on(RoomEvent.TimelineReset, onTimelineReset);
  const { rootIds } = catalog;
  const onEvent = (event: MatrixEvent) => {
    if (rootIds.has(event.getId() ?? '') || rootIds.has(event.getAssociatedId() ?? ''))
      changed(room, catalog);
  };
  const onThread = (thread: Thread) => {
    if (!catalog.rootIds.has(thread.id) || room.getThread(thread.id) !== thread) return;
    if (thread.length || thread.replyToEvent) catalog.deletedRoots.delete(thread.id);
    changed(room, catalog);
  };
  const onThreadDelete = (thread: Thread) => {
    if (!isZeroReplyStandaloneThreadRootEvent(thread.rootEvent)) return;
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
  const threadChanges = [ThreadEvent.New, ThreadEvent.Update] as const;
  threadChanges.forEach((name) => room.on(name, onThread));
  roomChanges.forEach((name) => room.on(name, onEvent));
  clientChanges.forEach((name) => client.on(name, onEvent));
  // Registering can call dispose synchronously if the client closed during setup.
  let unsubscribeClose: (() => void) | undefined = undefined;
  const dispose = (id?: string) => {
    if ((id && id !== room.roomId) || catalogs.get(room) !== catalog) return;
    unsubscribeClose?.();
    unsubscribeRevocation();
    client.removeListener(ClientEvent.DeleteRoom, dispose);
    catalogs.delete(room);
    catalog.unsubscribeRecovery?.();
    catalog.lifetime.abort();
    catalog.consumers.clear();
    catalog.pendingEdits.clear();
    stopScan(catalog);
    room.removeListener(RoomEvent.TimelineReset, onTimelineReset);
    clearTimeout(catalog.timer);
    room.removeListener(ThreadEvent.Delete, onThreadDelete);
    threadChanges.forEach((name) => room.removeListener(name, onThread));
    roomChanges.forEach((name) => room.removeListener(name, onEvent));
    clientChanges.forEach((name) => client.removeListener(name, onEvent));
    catalog.rootIds.forEach((id) => forget(room, catalog, id));
    notify(room);
  };
  const unsubscribeRevocation = subscribeCacheStoreRevocation(sessionId, dispose);
  client.on(ClientEvent.DeleteRoom, dispose);
  unsubscribeClose = onClientClose(client, () => dispose());
  return catalog;
};

const kickScan = (catalog: Catalog, more = false): Promise<void> => {
  const active = catalog.work;
  if (active) {
    if (more && !active.more) active.queuedMore = true;
    return active.promise;
  }
  const options = catalog.consumers.values().next().value;
  if (!options || settled(catalog, more)) return Promise.resolve();
  const abort = new AbortController();
  const promise = Promise.resolve()
    .then(() => (abort.signal.aborted ? undefined : scan(options, catalog, abort.signal, more)))
    .catch(() => {
      if (!abort.signal.aborted) catalog.status = 'error';
    })
    .finally(() => {
      const work = catalog.work;
      if (work?.abort !== abort) return work?.promise;
      delete catalog.work;
      notify(options.room);
      return work.queuedMore ? kickScan(catalog, true) : undefined;
    });
  catalog.work = { more, abort, promise };
  return promise;
};

export const loadRoomStandaloneRoots = (options: Options, more = false): Promise<void> => {
  const { room, signal, subscribeRoomRecovery } = options;
  if (signal.aborted || isClientClosed(room.client)) return Promise.resolve();
  const catalog = catalogs.get(room) ?? createCatalog(options);
  if (catalog.lifetime.signal.aborted) return Promise.resolve();
  if (!catalog.unsubscribeRecovery && subscribeRoomRecovery)
    catalog.unsubscribeRecovery = subscribeRoomRecovery(room.roomId, (events) =>
      handleRecovery(room, catalog, events)
    );
  if (!catalog.consumers.has(signal)) {
    // A mounted reader remains eligible for recovery after its current scan settles.
    catalog.consumers.set(signal, options);
    signal.addEventListener(
      'abort',
      () => {
        catalog.consumers.delete(signal);
        if (!catalog.consumers.size) stopScan(catalog);
      },
      { once: true, signal: catalog.lifetime.signal }
    );
  }
  return kickScan(catalog, more);
};
