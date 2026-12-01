import {
  RelationType,
  type EventTimeline,
  type IEvent,
  type MatrixClient,
  MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import {
  deleteThreadEventsFromCache as deleteThreadEventsFromCacheToStorage,
  getRoomCursorAnchor,
  getThreadCursorAnchor as getCachedThreadCursorAnchor,
  loadCachedRoomEventsBefore as loadCachedRoomEventsBeforeFromCache,
  loadCachedRoomPaginationToken as loadCachedRoomPaginationTokenFromCache,
  loadCachedThreadEvent,
  loadCachedThreadEventsBefore as loadCachedThreadEventsBeforeFromCache,
  loadLatestCachedRoomEvents as loadLatestCachedRoomEventsFromCache,
  loadLatestCachedThreadEvents as loadLatestCachedThreadEventsFromCache,
  normalizeCachedRoomEvents,
  normalizeCachedThreadEvents,
  saveRoomEventsToCache as saveRoomEventsToCacheToStorage,
  saveRoomChunkToCacheCommitted,
  loadCachedEventsAcrossRoomScopes,
  saveThreadEventsToCacheCommitted,
  type CachedRoomEventPage,
  type CachedThreadEvent,
  type CachedThreadEventPage,
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  type CacheStoreWriteLease,
  cachedHistoryJoinsBefore,
  loadRoomCacheGap,
} from './db';
import {
  type CachedPaginationAnchor,
  compareCachedPaginationAnchors,
} from './eventCacheTokenUtils';
import { hydrateCachedEvents, serializeEventsForCache } from './eventCacheEditUtils';
import { readRoomOfflineProgress, type RoomOfflineProgressPatch } from './db/cacheStoreMeta';
import { collectEventAttachments } from '../../matrix/protocol/eventAttachments';
import {
  getThreadSummaryInfosFromEventSources,
  type ThreadSummaryInfo,
} from '../../matrix/protocol/threadSummary';
import { getSerializedRelationEvent, isSameSenderEditEvent } from '../../matrix/editEvent';
import { findPlacedEvent, getLatestEdit } from '../../matrix/room';
import { isThreadOnlyRoomActivity } from '../threads/threadRenderUtils';
import { buildThreadReplyCountMap } from '../threads/threadUtils';
import { getKnownThreadReplyCount } from '../threads/threadRecord';
import {
  getRoomDerivedThreadSnapshotState,
  mergeThreadBackfillEvents,
} from './threadCacheSnapshot';
import { getThreadOpenSeedSnapshot, saveThreadOpenSeedSnapshot } from './threadOpenSeedCache';
import {
  forgetRedactedThreadSummaries,
  runThreadSummaryBatch,
  storeThreadSummaryInState,
} from '../threads/threadSummaryState';
import { countCacheProbe } from './cacheProbe';
import {
  collectExplicitRedactedEventIds,
  collectKnownRedactedEventIds,
  compareEventRevisions,
  describeMatrixEventRevision,
  describeRawEventRevision,
  isKnownRedactedEventId,
  mergeRawEventRevisions,
  mapEventDetached,
  mergeSameIdEventRevision,
  stripRedactedRelationsFromRawEvent,
  type RelationSnapshotMode,
} from '../../matrix/eventRevision';

// ISSUE-207 P2.3: the write-boundary now lives inside cacheStore save
// entry points (single choke point). eventRepository is a serialization
// seam only — it does NOT wrap the save with its own health gate or
// catch. Callers still import from here and see the same return shape.
export { resolveHydratedRoomBeforeToken } from './eventCacheTokenUtils';
export { loadCachedThreadEventsInSpan } from './db/cacheStoreThreadSpan';
export { captureCacheStoreWriteLease, isCacheStoreWriteLeaseCurrent } from './db/cacheStoreDb';

export {
  deleteRoomEventsFromCache,
  getRoomCursorAnchor,
  loadCachedRoomEvent,
  loadCachedRoomEventsBefore,
  loadCachedRoomPaginationToken,
  loadLatestCachedRoomEvents,
  normalizeCachedRoomEvents,
  saveRoomEventsToCache,
  type CachedRoomEvent,
  type CachedRoomEventPage,
} from './db';

export {
  deleteThreadEventFromCacheByEventId,
  deleteThreadEventsFromCache,
  getThreadCursorAnchor,
  loadCachedThreadEvent,
  loadCachedThreadRootsByIds,
  loadCachedThreadRootsForRoom,
  type CachedThreadRoot,
  loadCachedThreadEventsBefore,
  loadLatestCachedThreadEvents,
  loadLatestCachedThreadEventsBatch,
  normalizeCachedThreadEvents,
  saveThreadEventsToCache,
  type CachedThreadEvent,
  type CachedThreadEventPage,
} from './db';

/**
 * ISSUE-207 P1.2 (finding F6-B): prefer the SDK's live event instance over a
 * cache-mapped clone. The SDK applies redactions and relation removal by
 * object identity, so clones injected into relation aggregations never learn
 * about later redactions. When the SDK already holds the event, hydrate with
 * that instance.
 *
 * The mapper also heals the reverse divergence: the SDK's sync store is saved
 * periodically, so after a reload the restored live instance can predate a
 * redaction that a cached/fetched raw copy already knows about
 * (`unsigned.redacted_because`). Applying it via `makeRedacted` cascades into
 * the SDK's relation cleanup (Relations listens for BeforeRedaction), which
 * is what removes a stale reaction chip.
 */
export const createPreferLiveEventMapper =
  (
    room: Room,
    mapEvent: (rawEvent: Partial<IEvent>) => MatrixEvent
  ): ((rawEvent: Partial<IEvent>) => MatrixEvent) =>
  (rawEvent) => {
    const eventId = typeof rawEvent.event_id === 'string' ? rawEvent.event_id : undefined;
    const liveEvent = eventId ? room.findEventById(eventId) : undefined;
    if (!liveEvent) {
      const mappedEvent = mapEvent(rawEvent);
      const redactedBecause = rawEvent.unsigned?.redacted_because;
      if (redactedBecause) {
        // Mapping a historical observation must not give a reply or redaction a timeline position.
        mappedEvent.makeRedacted(mapEventDetached(room, mapEvent, redactedBecause), room, false);
      }
      return mappedEvent;
    }

    return mergeSameIdEventRevision({ liveEvent, rawEvent, mapEvent, room });
  };

type ThreadCursorAnchor = ReturnType<typeof getCachedThreadCursorAnchor>;

type SaveThreadEventsToCache = (
  ...args: Parameters<typeof saveThreadEventsToCacheCommitted>
) => Promise<void | boolean>;
type SaveRoomEventsToCache = (
  ...args: Parameters<typeof saveRoomEventsToCacheToStorage>
) => Promise<void | boolean>;
type LoadCachedRoomEventsBefore = typeof loadCachedRoomEventsBeforeFromCache;
type LoadCachedRoomPaginationToken = typeof loadCachedRoomPaginationTokenFromCache;
type LoadCachedThreadEventsBefore = typeof loadCachedThreadEventsBeforeFromCache;

type LoadCachedThreadSnapshotOptions = {
  sessionId: string;
  roomId: string;
  threadId: string;
  limit: number;
  maxPages: number;
  shouldContinue?: () => boolean;
  onPage?: (page: CachedThreadEventPage, pageIndex: number, snapshot: CachedThreadSnapshot) => void;
  loadLatest?: typeof loadLatestCachedThreadEventsFromCache;
  loadBefore?: typeof loadCachedThreadEventsBeforeFromCache;
  /**
   * ISSUE-207 P1.4: injected so tests can observe/override the lazy cleanup
   * of legacy standalone m.replace records. Defaults to the storage-backed
   * delete API.
   */
  deleteEvents?: typeof deleteThreadEventsFromCacheToStorage;
};

export type CachedThreadSnapshot = CachedThreadEventPage & {
  events: CachedThreadEvent[];
};

/**
 * ISSUE-207 P1.4 (finding F5, decision D5): identify legacy standalone
 * `m.replace` records inside a hydrated batch that are safe to delete: their
 * target record is in the same batch AND already carries a bundled edit
 * (`unsigned['m.relations']['m.replace']`) at least as new as the standalone
 * record under the D12 ordering (ts, then event id). Deleting a standalone
 * whose target does NOT yet carry an equal-or-newer bundled edit would lose
 * the edit from cache until some later re-persist — a stale paint on the
 * next open — so those are left in place (the Phase 2 D8 wipe purges them).
 * Cross-sender replaces are never considered.
 */
export const collectLegacyStandaloneReplaceIds = (
  events: Array<Partial<IEvent> | CachedThreadEvent>
): string[] => {
  const eventsById = new Map<string, Partial<IEvent>>();
  events.forEach((rawEvent) => {
    const eventId = rawEvent.event_id;
    if (typeof eventId === 'string' && eventId.length > 0) {
      eventsById.set(eventId, rawEvent);
    }
  });

  const isBundledReplaceAtLeastAsNew = (
    targetEvent: Partial<IEvent>,
    standaloneEvent: Partial<IEvent>
  ): boolean => {
    const relations = targetEvent.unsigned?.['m.relations'] as Record<string, unknown> | undefined;
    const bundled = relations?.[RelationType.Replace] as Partial<IEvent> | undefined;
    if (!bundled) return false;

    // The bundle only proves supersession if hydration would actually apply
    // it: it must carry a nonempty event id and come from the same sender as
    // the standalone (mirroring the read path's serialized-relation and
    // same-sender validation). A server-provided cross-sender or id-less
    // aggregation must not license deleting a record hydration still needs.
    if (typeof bundled.event_id !== 'string' || bundled.event_id.length === 0) return false;
    if (bundled.sender !== standaloneEvent.sender) return false;

    const bundledTs = bundled.origin_server_ts;
    const standaloneTs = standaloneEvent.origin_server_ts;
    if (typeof bundledTs !== 'number' || typeof standaloneTs !== 'number') return false;
    if (bundledTs !== standaloneTs) return bundledTs > standaloneTs;

    const standaloneId = standaloneEvent.event_id;
    if (typeof standaloneId !== 'string') return false;
    // Equal ids mean the bundled edit IS the standalone record's event.
    return bundled.event_id >= standaloneId;
  };

  const legacyReplaceIds: string[] = [];
  events.forEach((rawEvent) => {
    const eventId = rawEvent.event_id;
    if (typeof eventId !== 'string' || eventId.length === 0) return;
    const relatesTo = rawEvent.content?.['m.relates_to'];
    if (relatesTo?.rel_type !== RelationType.Replace) return;
    const targetEventId = relatesTo.event_id;
    if (!targetEventId) return;
    const targetEvent = eventsById.get(targetEventId);
    if (!targetEvent) return;
    if (targetEvent.sender !== rawEvent.sender) return;
    if (!isBundledReplaceAtLeastAsNew(targetEvent, rawEvent)) return;
    legacyReplaceIds.push(eventId);
  });

  return legacyReplaceIds;
};

export const loadCachedThreadSnapshot = async ({
  sessionId,
  roomId,
  threadId,
  limit,
  maxPages,
  shouldContinue,
  onPage,
  loadLatest = loadLatestCachedThreadEventsFromCache,
  loadBefore = loadCachedThreadEventsBeforeFromCache,
  deleteEvents,
}: LoadCachedThreadSnapshotOptions): Promise<CachedThreadSnapshot | undefined> => {
  let cachedPage = await loadLatest(sessionId, roomId, threadId, limit);
  const cachedThreadEvents = [...cachedPage.events];
  let cachedRootEvent = cachedPage.rootEvent;
  let cachedBeforeToken = cachedPage.beforeToken;
  let cachedHasMoreBefore = cachedPage.hasMoreBefore;
  let cachedExpectedReplyCount = cachedPage.expectedReplyCount;
  const cachedSnapshotComplete = cachedPage.snapshotComplete === true;
  const cachedRelationSnapshotComplete = cachedPage.relationSnapshotComplete === true;
  const tailLoaded = cachedPage.tailLoaded === true;

  onPage?.(cachedPage, 1, {
    ...cachedPage,
    beforeToken: cachedBeforeToken,
    events: cachedThreadEvents,
    hasMoreBefore: cachedHasMoreBefore,
    rootEvent: cachedRootEvent,
    expectedReplyCount: cachedExpectedReplyCount,
    relationSnapshotComplete: cachedRelationSnapshotComplete,
    snapshotComplete: cachedSnapshotComplete,
    tailLoaded,
  });

  for (let pageIndex = 1; cachedPage.hasMoreBefore && pageIndex < maxPages; pageIndex += 1) {
    if (shouldContinue && !shouldContinue()) return undefined;

    const earliestCachedReply = cachedPage.events[0];
    const beforeAnchor: ThreadCursorAnchor = getCachedThreadCursorAnchor(earliestCachedReply);
    if (!beforeAnchor) break;

    cachedPage = await loadBefore(sessionId, roomId, threadId, beforeAnchor, limit);
    cachedThreadEvents.unshift(...cachedPage.events);
    cachedRootEvent ??= cachedPage.rootEvent;
    cachedBeforeToken = cachedPage.beforeToken;
    cachedHasMoreBefore = cachedPage.hasMoreBefore;
    cachedExpectedReplyCount = cachedPage.expectedReplyCount ?? cachedExpectedReplyCount;
    onPage?.(cachedPage, pageIndex + 1, {
      ...cachedPage,
      beforeToken: cachedBeforeToken,
      events: cachedThreadEvents,
      hasMoreBefore: cachedHasMoreBefore,
      rootEvent: cachedRootEvent,
      expectedReplyCount: cachedExpectedReplyCount,
      relationSnapshotComplete: cachedRelationSnapshotComplete,
      snapshotComplete: cachedSnapshotComplete,
      tailLoaded,
    });

    if (cachedPage.events.length === 0) {
      break;
    }
  }

  if (shouldContinue && !shouldContinue()) return undefined;

  // ISSUE-207 P1.4: lazy cleanup — legacy standalone m.replace records
  // whose target is present in the same batch are dead weight (the target
  // now carries the bundled edit). Delete them best-effort; hydration still
  // sees the replace via the target's bundled edit, and getLatestEdit
  // (P1.3 / D12) picks the newest deterministically. `deleteEvents` is
  // resolved lazily so the storage import is not touched when a test-injected
  // deleter is passed (avoids evaluating the storage identifier under
  // partial vitest mocks that reject unlisted exports).
  const legacyReplaceIds = collectLegacyStandaloneReplaceIds(cachedThreadEvents);
  if (legacyReplaceIds.length > 0) {
    const resolvedDeleteEvents = deleteEvents ?? deleteThreadEventsFromCacheToStorage;
    resolvedDeleteEvents(sessionId, roomId, threadId, legacyReplaceIds).catch(() => undefined);
  }

  return {
    ...cachedPage,
    beforeToken: cachedBeforeToken,
    events: cachedThreadEvents,
    hasMoreBefore: cachedHasMoreBefore,
    rootEvent: cachedRootEvent,
    expectedReplyCount: cachedExpectedReplyCount,
    relationSnapshotComplete: cachedRelationSnapshotComplete,
    snapshotComplete: cachedSnapshotComplete,
    tailLoaded,
  };
};

export const mapCachedThreadPageEvents = ({
  events,
  rootEvent,
  mapEvent,
}: {
  events: Partial<IEvent>[];
  rootEvent?: Partial<IEvent>;
  mapEvent: (rawEvent: Partial<IEvent>) => MatrixEvent;
}): MatrixEvent[] =>
  normalizeCachedThreadEvents(events, rootEvent).map((rawEvent) => mapEvent(rawEvent));

export type ThreadCachedSnapshot = {
  cachedPage: CachedThreadSnapshot;
  events: MatrixEvent[];
  rootEvent?: Partial<IEvent>;
  beforeToken?: string | null;
  hasMoreBefore: boolean;
  expectedReplyCount?: number;
  relationSnapshotComplete?: boolean;
  snapshotComplete?: boolean;
  tailLoaded?: boolean;
};

export const loadThreadCachedSnapshot = async ({
  mapEvent,
  ...options
}: LoadCachedThreadSnapshotOptions & {
  mapEvent: (rawEvent: Partial<IEvent>) => MatrixEvent;
}): Promise<ThreadCachedSnapshot | undefined> => {
  const cachedPage = await loadCachedThreadSnapshot(options);
  if (!cachedPage) return undefined;

  return {
    cachedPage,
    events: mapCachedThreadPageEvents({
      events: cachedPage.events,
      rootEvent: cachedPage.rootEvent,
      mapEvent,
    }),
    rootEvent: cachedPage.rootEvent,
    beforeToken: cachedPage.beforeToken,
    hasMoreBefore: cachedPage.hasMoreBefore,
    expectedReplyCount: cachedPage.expectedReplyCount,
    relationSnapshotComplete: cachedPage.relationSnapshotComplete,
    snapshotComplete: cachedPage.snapshotComplete,
    tailLoaded: cachedPage.tailLoaded,
  };
};

export type ThreadCachedPaginationSnapshot = {
  cachedPage: CachedThreadEventPage;
  events: MatrixEvent[];
  hasMoreCachedBack: boolean;
  status: 'cache-hit' | 'cache-miss';
};

/**
 * A page before `anchor` read with `withBeforeMillisecond`, keeping the cache's token only when the
 * page holds an event that sorts before the anchor in cache order. The token belongs to the page's
 * earliest event; otherwise that is one of the anchor's millisecond, and its token would skip
 * events between it and the anchor that the cache lacks, or end the history there: the timeline
 * keeps its own cursor.
 */
const withTokenOnlyBelowAnchor = <
  Page extends {
    events: { origin_server_ts: number; event_id: string }[];
    beforeToken?: string | null;
  },
>(
  page: Page,
  anchor: CachedPaginationAnchor | undefined
): Page =>
  anchor &&
  page.events.some(
    ({ origin_server_ts: ts, event_id: eventId }) =>
      compareCachedPaginationAnchors({ eventId, ts }, anchor) < 0
  )
    ? page
    : { ...page, beforeToken: undefined };

export const loadThreadCachedPaginationSnapshot = async ({
  sessionId,
  roomId,
  threadId,
  earliestLoadedReply,
  heldEventIds,
  limit,
  mapEvent,
  loadBefore = loadCachedThreadEventsBeforeFromCache,
}: {
  sessionId: string;
  roomId: string;
  threadId: string;
  earliestLoadedReply?: MatrixEvent;
  /** The replies the thread holds: the page drops them. */
  heldEventIds: ReadonlySet<string>;
  limit: number;
  mapEvent: (rawEvent: Partial<IEvent>) => MatrixEvent;
  loadBefore?: LoadCachedThreadEventsBefore;
}): Promise<ThreadCachedPaginationSnapshot> => {
  // The page also holds the replies of the earliest loaded reply's millisecond that sort after it:
  // some are older on the server and on no other page. Those the thread holds are dropped.
  const anchor = getCachedThreadCursorAnchor(earliestLoadedReply?.event);
  const loadedPage = await loadBefore(sessionId, roomId, threadId, anchor, limit, {
    withBeforeMillisecond: true,
  });
  const cachedPage = withTokenOnlyBelowAnchor(loadedPage, anchor);
  const newEvents = cachedPage.events.filter((rawEvent) => !heldEventIds.has(rawEvent.event_id));
  const events = mapCachedThreadPageEvents({
    events: newEvents,
    rootEvent: cachedPage.rootEvent,
    mapEvent,
  });

  return {
    cachedPage,
    events,
    hasMoreCachedBack: cachedPage.hasMoreBefore || typeof cachedPage.beforeToken === 'string',
    // Hit/miss is judged on the RAW older-reply page, not the mapped list:
    // `normalizeCachedThreadEvents` folds the thread root into `events`,
    // and the root is always already rendered at index 0. A root-only page
    // would otherwise report an eternal barren "cache-hit" — committing
    // nothing new on every gesture while the network leg (the only source
    // of genuinely older events) never runs, leaving a partially-opened
    // thread permanently un-paginatable. A page of only held replies is a miss the same way.
    status: newEvents.length > 0 ? 'cache-hit' : 'cache-miss',
  };
};

export const getThreadCacheTargetId = (room: Room, mEvent: MatrixEvent): string | undefined => {
  const eventId = mEvent.getId();
  if (!eventId) return undefined;

  const threadRootId = mEvent.threadRootId;
  if (threadRootId && threadRootId !== eventId) {
    return threadRootId;
  }

  const relationTargetId = mEvent.getAssociatedId() ?? mEvent.getRelation()?.event_id;
  if (!relationTargetId) return undefined;

  const relatedEvent = room.findEventById(relationTargetId);
  if (!relatedEvent) return undefined;
  const relatedEventId = relatedEvent.getId();
  if (!relatedEventId) return undefined;

  if (relatedEvent.threadRootId && relatedEvent.threadRootId !== relatedEventId) {
    return relatedEvent.threadRootId;
  }

  return relatedEvent.isThreadRoot ||
    room.getThread(relatedEventId)?.rootEvent?.getId() === relatedEventId
    ? relatedEventId
    : undefined;
};

export const groupThreadCacheEvents = (
  room: Room,
  events: MatrixEvent[]
): Map<string, MatrixEvent[]> => {
  const grouped = new Map<string, MatrixEvent[]>();

  events.forEach((mEvent) => {
    const threadCacheTargetId = getThreadCacheTargetId(room, mEvent);
    if (!threadCacheTargetId) return;
    const cachedThreadEvents = grouped.get(threadCacheTargetId);
    if (cachedThreadEvents) {
      cachedThreadEvents.push(mEvent);
      return;
    }
    grouped.set(threadCacheTargetId, [mEvent]);
  });

  return grouped;
};

export const getMainTimelineCacheEvents = (
  room: Room,
  linkedTimelines: EventTimeline[]
): MatrixEvent[] =>
  linkedTimelines.flatMap((timeline) =>
    timeline.getEvents().filter((mEvent) => !isThreadOnlyRoomActivity(room, mEvent))
  );

export const findEarliestLoadedRoomEventByCacheOrder = (
  cacheEvents: MatrixEvent[]
): MatrixEvent | undefined => {
  const earliestEventId = normalizeCachedRoomEvents(cacheEvents.map((mEvent) => mEvent.event))[0]
    ?.event_id;

  return earliestEventId
    ? cacheEvents.find((mEvent) => mEvent.getId() === earliestEventId)
    : undefined;
};

export const getEarliestLoadedRoomEvent = (
  room: Room,
  linkedTimelines: EventTimeline[]
): MatrixEvent | undefined =>
  findEarliestLoadedRoomEventByCacheOrder(getMainTimelineCacheEvents(room, linkedTimelines));

export const shouldHydrateLatestRoomCache = (
  loadedLatestEvent: MatrixEvent | undefined,
  cachedLatestEvent: Partial<IEvent> | undefined
): boolean => {
  if (!cachedLatestEvent) return false;
  const loadedRaw = loadedLatestEvent?.event;
  const anchorComparison = compareCachedPaginationAnchors(
    getRoomCursorAnchor(cachedLatestEvent),
    getRoomCursorAnchor(loadedRaw)
  );
  if (anchorComparison !== 0) return anchorComparison > 0;
  if (!loadedLatestEvent || !loadedRaw || cachedLatestEvent.event_id !== loadedRaw.event_id) {
    return false;
  }
  return (
    compareEventRevisions(
      describeRawEventRevision(cachedLatestEvent),
      describeMatrixEventRevision(loadedLatestEvent)
    ) > 0
  );
};

export const filterLatestRoomCacheHydrationEvents = (
  rawCachedEvents: Partial<IEvent>[],
  loadedEvents: MatrixEvent[],
  includeMissing = true
): Partial<IEvent>[] => {
  const loadedEventsById = new Map<string, MatrixEvent>();
  loadedEvents.forEach((mEvent) => {
    const eventId = mEvent.getId();
    if (eventId) loadedEventsById.set(eventId, mEvent);
  });

  return rawCachedEvents.filter((rawEvent) => {
    const eventId = rawEvent.event_id;
    if (typeof eventId !== 'string') return false;
    const loadedEvent = loadedEventsById.get(eventId);
    if (!loadedEvent) return includeMissing;
    return (
      compareEventRevisions(
        describeRawEventRevision(rawEvent),
        describeMatrixEventRevision(loadedEvent)
      ) > 0
    );
  });
};

type LoadLatestRoomCacheHydrationSnapshotOptions = {
  sessionId: string;
  roomId: string;
  limit: number;
  loadedEvents: MatrixEvent[];
  mapEvent: (rawEvent: Partial<IEvent>) => MatrixEvent;
  loadLatest?: typeof loadLatestCachedRoomEventsFromCache;
  loadGap?: typeof loadRoomCacheGap;
};

export type LatestRoomCacheHydrationSnapshot = {
  cachedPage: CachedRoomEventPage;
  events: MatrixEvent[];
  prependEvents: MatrixEvent[];
  loadedRoomCount: number;
  status: 'already-loaded' | 'empty-after-filter' | 'hydrate';
};

export const loadLatestRoomCacheHydrationSnapshot = async ({
  sessionId,
  roomId,
  limit,
  loadedEvents,
  mapEvent,
  loadLatest = loadLatestCachedRoomEventsFromCache,
  loadGap = loadRoomCacheGap,
}: LoadLatestRoomCacheHydrationSnapshotOptions): Promise<LatestRoomCacheHydrationSnapshot> => {
  const [cachedPage, gap] = await Promise.all([
    loadLatest(sessionId, roomId, limit),
    loadGap(sessionId, roomId),
  ]);
  const loadedLatestEvent = loadedEvents[loadedEvents.length - 1];
  const cachedLatestEvent = cachedPage.events[cachedPage.events.length - 1];
  // Newer cached events continue the loaded tail only when the page holds that tail (or nothing
  // is loaded) and no limited sync left a hole in the cache: a page that starts after the tail,
  // or runs written around a hole, would show as one conversation with messages missing.
  const cachedPageHoldsLoadedTail =
    !loadedLatestEvent ||
    cachedPage.events.some((rawEvent) => rawEvent.event_id === loadedLatestEvent.getId());
  const cachedTailIsNewer =
    !gap &&
    cachedPageHoldsLoadedTail &&
    shouldHydrateLatestRoomCache(loadedLatestEvent, cachedLatestEvent);
  // A restored SDK tail can already contain the newest event while missing
  // the rest of the cached page. Overlap at its oldest event proves where
  // cached history can be prepended without joining across an unknown gap,
  // unless that event lies after a hole the cache has not filled yet.
  const earliestLoadedId = findEarliestLoadedRoomEventByCacheOrder(loadedEvents)?.getId();
  const overlapIndex = cachedHistoryJoinsBefore(gap, earliestLoadedId)
    ? cachedPage.events.findIndex((rawEvent) => rawEvent.event_id === earliestLoadedId)
    : -1;
  const loadedIds = new Set(loadedEvents.map((event) => event.getId()));
  const rawPrependEvents =
    overlapIndex > 0
      ? cachedPage.events.slice(0, overlapIndex).filter((event) => !loadedIds.has(event.event_id))
      : [];
  const prependIds = new Set<string | undefined>(rawPrependEvents.map((event) => event.event_id));
  const rawEventsToHydrate = filterLatestRoomCacheHydrationEvents(
    cachedPage.events,
    loadedEvents,
    cachedTailIsNewer
  ).filter((event) => !prependIds.has(event.event_id));

  if (!cachedTailIsNewer && rawEventsToHydrate.length === 0 && rawPrependEvents.length === 0) {
    return {
      cachedPage,
      events: [],
      prependEvents: [],
      loadedRoomCount: loadedEvents.length,
      status: 'already-loaded',
    };
  }

  const events = normalizeCachedRoomEvents(rawEventsToHydrate).map((rawEvent) =>
    mapEvent(rawEvent)
  );
  const prependEvents = normalizeCachedRoomEvents(rawPrependEvents).map((rawEvent) =>
    mapEvent(rawEvent)
  );

  return {
    cachedPage,
    events,
    prependEvents,
    loadedRoomCount: loadedEvents.length,
    status: events.length > 0 || prependEvents.length > 0 ? 'hydrate' : 'empty-after-filter',
  };
};

export type RoomCachedBackStateSnapshot = {
  cachedPage: CachedRoomEventPage;
  cachedBeforeToken: string | null | undefined;
  hasCachedBack: boolean;
};

export const loadRoomCachedBackStateSnapshot = async ({
  sessionId,
  roomId,
  earliestLoadedEvent,
  loadBefore = loadCachedRoomEventsBeforeFromCache,
  loadPaginationToken = loadCachedRoomPaginationTokenFromCache,
}: {
  sessionId: string;
  roomId: string;
  earliestLoadedEvent?: MatrixEvent;
  loadBefore?: LoadCachedRoomEventsBefore;
  loadPaginationToken?: LoadCachedRoomPaginationToken;
}): Promise<RoomCachedBackStateSnapshot> => {
  const [cachedPage, cachedBeforeToken] = await Promise.all([
    loadBefore(sessionId, roomId, getRoomCursorAnchor(earliestLoadedEvent?.event), 1),
    loadPaginationToken(sessionId, roomId, earliestLoadedEvent?.getId()),
  ]);

  return {
    cachedPage,
    cachedBeforeToken,
    hasCachedBack: cachedPage.events.length > 0,
  };
};

export type RoomCachedPaginationSnapshot = {
  cachedBeforeToken: string | null | undefined;
  cachedPage?: CachedRoomEventPage;
  events: MatrixEvent[];
  beforeToken?: string | null;
  hasMoreCachedBack: boolean;
  status: 'start-known' | 'cache-hit' | 'cache-miss';
};

export const loadRoomCachedPaginationSnapshot = async ({
  sessionId,
  roomId,
  earliestLoadedEvent,
  limit,
  mapEvent,
  loadBefore = loadCachedRoomEventsBeforeFromCache,
  loadPaginationToken = loadCachedRoomPaginationTokenFromCache,
  loadGap = loadRoomCacheGap,
}: {
  sessionId: string;
  roomId: string;
  earliestLoadedEvent?: MatrixEvent;
  limit: number;
  mapEvent: (rawEvent: Partial<IEvent>) => MatrixEvent;
  loadBefore?: LoadCachedRoomEventsBefore;
  loadPaginationToken?: LoadCachedRoomPaginationToken;
  loadGap?: typeof loadRoomCacheGap;
}): Promise<RoomCachedPaginationSnapshot> => {
  const [cachedBeforeToken, gap] = await Promise.all([
    loadPaginationToken(sessionId, roomId, earliestLoadedEvent?.getId()),
    loadGap(sessionId, roomId),
  ]);

  if (cachedBeforeToken === null) {
    return {
      cachedBeforeToken,
      events: [],
      hasMoreCachedBack: false,
      status: 'start-known',
    };
  }

  // The cached events just older than an event after a hole are older runs, not its neighbours:
  // only the server can page across the hole.
  if (!cachedHistoryJoinsBefore(gap, earliestLoadedEvent?.getId())) {
    return { cachedBeforeToken, events: [], hasMoreCachedBack: false, status: 'cache-miss' };
  }

  // The room's pager drops the events of the page it holds already (the SDK skips them).
  const anchor = getRoomCursorAnchor(earliestLoadedEvent?.event);
  const cachedPage = withTokenOnlyBelowAnchor(
    await loadBefore(sessionId, roomId, anchor, limit, { withBeforeMillisecond: true }),
    anchor
  );
  const events = normalizeCachedRoomEvents(cachedPage.events)
    .map((rawEvent) => mapEvent(rawEvent))
    .reverse();

  return {
    cachedBeforeToken,
    cachedPage,
    events,
    beforeToken: cachedPage.beforeToken,
    hasMoreCachedBack: cachedPage.hasMoreBefore,
    status: events.length > 0 ? 'cache-hit' : 'cache-miss',
  };
};

export const collectStateTargetEvents = (
  room: Room,
  events: MatrixEvent[],
  canIncludeTarget: (id: string) => boolean = (id) =>
    !!room.getUnfilteredTimelineSet?.()?.findEventById?.(id)
): MatrixEvent[] => {
  const eventsById = new Map<string, MatrixEvent>();

  events.forEach((mEvent) => {
    const eventId = mEvent.getId();
    if (eventId) {
      eventsById.set(eventId, mEvent);
    }

    const targetEventId =
      mEvent.getRelation()?.rel_type === RelationType.Replace || mEvent.isRedaction()
        ? mEvent.getAssociatedId()
        : undefined;
    if (!targetEventId || eventsById.has(targetEventId) || !canIncludeTarget(targetEventId)) return;

    const targetEvent = room.findEventById(targetEventId);
    if (!targetEvent?.getId()) return;
    // ISSUE-207 P1.2/P1.4 interplay: a redacted reaction's records are
    // DELETED by the redaction lifecycle (planRedactionCacheCleanup gives
    // reactions no tombstone). Pulling the pruned reaction back in here
    // while persisting the redaction event would re-insert the record the
    // same handler just deleted.
    if (mEvent.isRedaction() && targetEvent.getType() === 'm.reaction') return;
    eventsById.set(targetEventId, targetEvent);
  });

  return Array.from(eventsById.values());
};

const collectThreadStateTargetEvents = (room: Room, events: MatrixEvent[]) =>
  collectStateTargetEvents(room, events, (id) => !room.getKnownEvent?.(id));

export const serializeThreadCacheEvents = (
  room: Room,
  events: MatrixEvent[],
  rootEvent?: MatrixEvent,
  options?: { clone?: boolean }
): Partial<IEvent>[] =>
  serializeEventsForCache(
    room,
    collectThreadStateTargetEvents(room, rootEvent ? [rootEvent, ...events] : events),
    options
  );

export const serializeRoomCacheEvents = (
  room: Room,
  events: MatrixEvent[],
  canIncludeTarget?: (id: string) => boolean
): Partial<IEvent>[] =>
  serializeEventsForCache(
    room,
    collectStateTargetEvents(room, events, canIncludeTarget).filter(
      (mEvent) => !isThreadOnlyRoomActivity(room, mEvent)
    )
  );

export type ThreadEventCacheSnapshotWrite = {
  rawEvents: Partial<IEvent>[];
  rawRootEvent?: Partial<IEvent>;
  loadedReplyCount: number;
  expectedReplyCount?: number;
  beforeTokenForEarliest?: string | null;
  tailLoaded?: boolean;
  snapshotComplete?: boolean;
  relationSnapshotComplete?: boolean;
  write: Promise<void | boolean>;
};

type IdentifiedThreadSummary = ThreadSummaryInfo & { eventId: string };
type CollectThreadSummaries = (threadId: string, summaries: IdentifiedThreadSummary[]) => void;

export type PersistThreadEventCacheSnapshotArgs = {
  writeLease?: CacheStoreWriteLease;
  sessionId: string;
  room: Room;
  threadId: string;
  events: MatrixEvent[];
  rootEvent?: MatrixEvent | null;
  beforeTokenForEarliest?: string | null;
  tailLoaded?: boolean;
  snapshotComplete?: boolean;
  expectedReplyCount?: number;
  relationSnapshotComplete?: boolean;
  relationSnapshotMode?: RelationSnapshotMode;
  /** Raw server observations used when their relation snapshot is authoritative. */
  authoritativeRawEvents?: Partial<IEvent>[];
  save?: SaveThreadEventsToCache;
  onThreadSummaries?: CollectThreadSummaries;
};

const sanitizeAuthoritativeRawEvents = (
  room: Room,
  events: MatrixEvent[],
  authoritativeRawEvents: Partial<IEvent>[]
): Partial<IEvent>[] => {
  const redactedEventById = new Map<string, MatrixEvent>();
  events.forEach((mEvent) => {
    const eventId = mEvent.getId();
    if (eventId && mEvent.isRedacted()) redactedEventById.set(eventId, mEvent);
  });
  const redactedEventIds = collectKnownRedactedEventIds(room, authoritativeRawEvents);
  redactedEventById.forEach((_event, eventId) => redactedEventIds.add(eventId));

  const sanitizedRawEvents = authoritativeRawEvents.map((rawEvent) => {
    const eventId = rawEvent.event_id;
    const redactedEvent = eventId ? redactedEventById.get(eventId) : undefined;
    if (!redactedEvent) {
      return stripRedactedRelationsFromRawEvent(rawEvent, redactedEventIds);
    }

    // The prefer-live mapper has already applied makeRedacted(room), so this
    // base carries the SDK's pruned content. Merge the server observation only
    // for its authoritative non-replacement relation bundles; never let its
    // temporarily stale plaintext become the persisted base again.
    return stripRedactedRelationsFromRawEvent(
      mergeRawEventRevisions(redactedEvent.event, rawEvent, 'authoritative'),
      redactedEventIds
    );
  });

  // Reconciliation owns the authoritative server snapshot, but it still
  // must pass through the same edit-compaction boundary as live writes.
  // Otherwise a repair that arrives before every streamed edit is observed
  // live stores each same-sender replacement as an independent record.
  return serializeEventsForCache(
    room,
    sanitizedRawEvents.map((rawEvent) => new MatrixEvent(rawEvent as IEvent))
  );
};

/** Transient descriptions follow serialized authority, borrowing only matching decrypted content. */
const collectSnapshotAttachmentOwners = (
  room: Room,
  rawEvents: Partial<IEvent>[],
  events: MatrixEvent[]
) => {
  const sources = collectThreadStateTargetEvents(room, events);
  const byId = new Map(
    sources
      .flatMap((event) => [event, event.replacingEvent()])
      .filter((event): event is MatrixEvent => !!event)
      .map((event) => [event.getId(), event])
  );
  const decode = (raw: Partial<IEvent>): MatrixEvent => {
    const source =
      byId.get(raw.event_id) ?? (raw.event_id ? room.findEventById(raw.event_id) : undefined);
    return new MatrixEvent({
      ...raw,
      room_id: room.roomId,
      ...(raw.type === 'm.room.encrypted' &&
      source?.getRoomId() === room.roomId &&
      !source.status &&
      !source.isDecryptionFailure()
        ? { type: source.getType(), content: source.getOriginalContent() }
        : {}),
    });
  };
  const baseAttachmentOwners = new Set<string>();
  const snapshots = rawEvents.map((raw) => {
    const event = decode(raw);
    const replacement = getSerializedRelationEvent(new MatrixEvent(raw), RelationType.Replace);
    if (replacement) {
      const decoded = decode(replacement.event);
      if (isSameSenderEditEvent(event, decoded)) {
        const [base] = collectEventAttachments([event]);
        if (base?.attachments.length) baseAttachmentOwners.add(base.eventId);
        event.makeReplaced(decoded);
      }
    }
    return event;
  });
  return collectEventAttachments(snapshots)
    .filter(
      (message) => !message.redacted && (message.attachments.length > 0 || !!message.revisionId)
    )
    .map((message) =>
      message.attachments.length || baseAttachmentOwners.has(message.eventId)
        ? message
        : { ...message, requiresExistingReference: true as const }
    );
};

const isCachedSummaryRevision = (
  raw: Partial<IEvent> | undefined,
  { replacingEventId }: ThreadSummaryInfo
): boolean => {
  if (!raw || raw.unsigned?.redacted_because) return false;
  if (!replacingEventId) return true;
  const replacement = raw.unsigned?.['m.relations']?.[RelationType.Replace] as
    Partial<IEvent> | undefined;
  return replacement?.event_id === replacingEventId && !replacement.unsigned?.redacted_because;
};

/**
 * Publish a thread write's summary notices once it commits, so a thread keeps
 * its title when the notice is older than the cached tail the overview reads.
 * The save refuses copies of notices it knows are redacted, also from earlier
 * writes, so only notices it stored unredacted are published.
 */
const publishCachedThreadSummaries = async (
  sessionId: string,
  roomId: string,
  threadId: string,
  summaries: IdentifiedThreadSummary[],
  write: Promise<void | boolean>,
  lease: CacheStoreWriteLease
): Promise<void> => {
  if ((await write) === false) return;
  const cached = await Promise.all(
    summaries.map(({ eventId }) => loadCachedThreadEvent(sessionId, roomId, threadId, eventId))
  );
  const kept = summaries.filter((info, index) => isCachedSummaryRevision(cached[index], info));
  if (kept.length > 0 && isCacheStoreWriteLeaseCurrent(lease))
    storeThreadSummaryInState(sessionId, roomId, threadId, ...kept);
};

export const persistThreadEventCacheSnapshot = ({
  sessionId,
  room,
  threadId,
  events,
  rootEvent,
  beforeTokenForEarliest,
  tailLoaded,
  snapshotComplete,
  expectedReplyCount,
  relationSnapshotComplete,
  relationSnapshotMode,
  authoritativeRawEvents,
  writeLease,
  save = saveThreadEventsToCacheCommitted,
  onThreadSummaries,
}: PersistThreadEventCacheSnapshotArgs): ThreadEventCacheSnapshotWrite => {
  const resolvedRootEvent = rootEvent ?? undefined;
  const loadedReplyCount = buildThreadReplyCountMap(events).get(threadId) ?? 0;
  const persistedExpectedReplyCount =
    expectedReplyCount ??
    (resolvedRootEvent ? getKnownThreadReplyCount(resolvedRootEvent) : undefined) ??
    (snapshotComplete === true || (beforeTokenForEarliest === null && tailLoaded === true)
      ? loadedReplyCount
      : undefined);
  const rawEvents = authoritativeRawEvents
    ? sanitizeAuthoritativeRawEvents(room, events, authoritativeRawEvents)
    : serializeThreadCacheEvents(room, events, resolvedRootEvent);
  const rawRootEvent = resolvedRootEvent
    ? rawEvents.find((rawEvent) => rawEvent.event_id === resolvedRootEvent.getId())
    : undefined;

  countCacheProbe('serializedEvents', rawEvents.length);
  // Fetched or backfilled copies can carry a redaction the live handler never saw.
  forgetRedactedThreadSummaries(sessionId, room.roomId, collectExplicitRedactedEventIds(rawEvents));
  // ISSUE-207 P2.3: health gate + failure surfacing moved into the
  // cacheStore save entry point (single choke point). This seam only
  // serializes and delegates.
  const saveArgs = [
    sessionId,
    room.roomId,
    threadId,
    rawEvents,
    rawRootEvent,
    beforeTokenForEarliest,
    tailLoaded,
    snapshotComplete,
    persistedExpectedReplyCount,
    relationSnapshotComplete,
  ] as const;
  const attachmentOwners = collectSnapshotAttachmentOwners(
    room,
    rawEvents,
    resolvedRootEvent ? [...events, resolvedRootEvent] : events
  );
  const write = attachmentOwners.length
    ? save(...saveArgs, relationSnapshotMode ?? 'partial', writeLease, attachmentOwners)
    : writeLease
      ? save(...saveArgs, relationSnapshotMode ?? 'partial', writeLease)
      : relationSnapshotMode === undefined
        ? save(...saveArgs)
        : save(...saveArgs, relationSnapshotMode);
  const summaries = getThreadSummaryInfosFromEventSources(events).filter(
    (info): info is IdentifiedThreadSummary => !!info?.summaryText && !!info.eventId
  );
  if (summaries.length > 0) {
    if (onThreadSummaries) onThreadSummaries(threadId, summaries);
    else {
      const lease = writeLease ?? captureCacheStoreWriteLease(sessionId, room.roomId);
      void publishCachedThreadSummaries(
        sessionId,
        room.roomId,
        threadId,
        summaries,
        write,
        lease
      ).catch(() => undefined);
    }
  }

  return {
    rawEvents,
    rawRootEvent,
    loadedReplyCount,
    expectedReplyCount: persistedExpectedReplyCount,
    beforeTokenForEarliest,
    tailLoaded,
    snapshotComplete,
    relationSnapshotComplete,
    write,
  };
};

/** Snapshot writer whose result distinguishes a committed transaction from a skipped/failed write. */
export const persistThreadEventCacheSnapshotCommitted = (
  args: Omit<PersistThreadEventCacheSnapshotArgs, 'save'>
): ThreadEventCacheSnapshotWrite =>
  persistThreadEventCacheSnapshot({
    ...args,
    writeLease: args.writeLease ?? captureCacheStoreWriteLease(args.sessionId, args.room.roomId),
    save: saveThreadEventsToCacheCommitted,
  });

type ThreadCacheFromRoomEventsOptions = {
  threadScope?: { threadId: string; events: MatrixEvent[] };
  beforeTokenForEarliest?: string | null;
  roomStartKnown?: boolean;
  roomTailLoaded?: boolean;
  snapshotComplete?: boolean;
  tailLoaded?: boolean;
};

export type ThreadCacheFromRoomEventsWrite = {
  threadId: string;
  threadEvents: MatrixEvent[];
  rootEvent?: MatrixEvent;
  nextSeedEvents: MatrixEvent[];
  roomDerivedSnapshot?: ReturnType<typeof getRoomDerivedThreadSnapshotState>;
  cacheSnapshot: ThreadEventCacheSnapshotWrite;
};

export const persistThreadCacheFromRoomEventsSnapshot = ({
  sessionId,
  room,
  events,
  opts,
  getSeedSnapshot = getThreadOpenSeedSnapshot,
  saveSeedSnapshot = saveThreadOpenSeedSnapshot,
  saveThreadSnapshot = saveThreadEventsToCacheCommitted,
  onThreadSummaries,
}: {
  sessionId: string;
  room: Room;
  events: MatrixEvent[];
  opts?: ThreadCacheFromRoomEventsOptions;
  getSeedSnapshot?: typeof getThreadOpenSeedSnapshot;
  saveSeedSnapshot?: typeof saveThreadOpenSeedSnapshot;
  saveThreadSnapshot?: SaveThreadEventsToCache;
  onThreadSummaries?: CollectThreadSummaries;
}): ThreadCacheFromRoomEventsWrite[] => {
  const writes: ThreadCacheFromRoomEventsWrite[] = [];
  const groupedThreadEvents = groupThreadCacheEvents(
    room,
    events.filter((event) => !opts?.threadScope?.events.includes(event))
  );
  if (opts?.threadScope) {
    const { threadId, events: hinted } = opts.threadScope;
    groupedThreadEvents.set(threadId, [...(groupedThreadEvents.get(threadId) ?? []), ...hinted]);
  }

  groupedThreadEvents.forEach((threadEvents, threadId) => {
    const rootEvent = room.getThread(threadId)?.rootEvent ?? room.findEventById(threadId);
    const existingThreadSeedEvents = getSeedSnapshot(room, threadId);
    const roomDerivedThreadSeedEvents = rootEvent
      ? mergeThreadBackfillEvents([rootEvent], threadEvents)
      : threadEvents;
    const nextSeedEvents = mergeThreadBackfillEvents(
      existingThreadSeedEvents,
      roomDerivedThreadSeedEvents
    );
    let beforeTokenForEarliest = opts?.beforeTokenForEarliest;
    let expectedReplyCount: number | undefined;
    let snapshotComplete = opts?.snapshotComplete;
    let tailLoaded = opts?.tailLoaded;
    let roomDerivedSnapshot: ReturnType<typeof getRoomDerivedThreadSnapshotState> | undefined;

    if (opts?.roomStartKnown !== undefined || opts?.roomTailLoaded !== undefined) {
      roomDerivedSnapshot = getRoomDerivedThreadSnapshotState({
        room,
        threadId,
        rootEvent,
        threadEvents,
        roomStartKnown: opts?.roomStartKnown === true,
        roomTailLoaded: opts?.roomTailLoaded === true,
      });
      beforeTokenForEarliest = roomDerivedSnapshot.beforeTokenForEarliest;
      expectedReplyCount = roomDerivedSnapshot.expectedReplyCount;
      snapshotComplete = roomDerivedSnapshot.snapshotComplete;
      tailLoaded = roomDerivedSnapshot.tailLoaded;
    }

    saveSeedSnapshot(room, threadId, nextSeedEvents);

    const cacheSnapshot = persistThreadEventCacheSnapshot({
      sessionId,
      room,
      threadId,
      events: threadEvents,
      rootEvent,
      beforeTokenForEarliest,
      tailLoaded,
      snapshotComplete,
      expectedReplyCount,
      save: saveThreadSnapshot,
      onThreadSummaries,
    });

    writes.push({
      threadId,
      threadEvents,
      rootEvent,
      nextSeedEvents,
      roomDerivedSnapshot,
      cacheSnapshot,
    });
  });

  return writes;
};

export type RoomEventCacheSnapshotWrite = {
  rawEvents: Partial<IEvent>[];
  sourceEventCount: number;
  beforeTokenForEarliest?: string | null;
  write: Promise<void | boolean>;
};

const getPaginationAnchorEventIds = (events: MatrixEvent[], token: string | null | undefined) =>
  token === undefined
    ? undefined
    : new Set(events.map((event) => event.getId()).filter((id): id is string => !!id));

export const persistRoomEventCacheSnapshot = ({
  sessionId,
  room,
  events,
  beforeTokenForEarliest,
  canIncludeTarget,
  paginationAnchorEventIds = getPaginationAnchorEventIds(events, beforeTokenForEarliest),
  save = saveRoomEventsToCacheToStorage,
}: {
  sessionId: string;
  room: Room;
  events: MatrixEvent[];
  beforeTokenForEarliest?: string | null;
  save?: SaveRoomEventsToCache;
  canIncludeTarget?: (id: string) => boolean;
  paginationAnchorEventIds?: ReadonlySet<string> | undefined;
}): RoomEventCacheSnapshotWrite => {
  const rawEvents = serializeRoomCacheEvents(room, events, canIncludeTarget);

  countCacheProbe('serializedEvents', rawEvents.length);
  forgetRedactedThreadSummaries(sessionId, room.roomId, collectExplicitRedactedEventIds(rawEvents));
  // ISSUE-207 P2.3: same as the thread path — gating/surfacing lives
  // in the cacheStore save entry point.
  const attachmentOwners = collectSnapshotAttachmentOwners(room, rawEvents, events);
  const write = save(
    sessionId,
    room.roomId,
    rawEvents,
    beforeTokenForEarliest,
    'partial',
    undefined,
    attachmentOwners,
    paginationAnchorEventIds
  );

  return {
    rawEvents,
    sourceEventCount: events.length,
    beforeTokenForEarliest,
    write,
  };
};

// SDK mapper objects can emit Decrypted long after their originating operation.
// Keep provenance, not another generation: CacheStore owns revocation.
const eventWriteLeases = new WeakMap<MatrixEvent, CacheStoreWriteLease>();
// Explicit persistence already awaits these decryptions; their SDK notification
// must not start a second write. Later key arrivals still use normal write-through.
const persistingDecryptions = new WeakSet<MatrixEvent>();
/** Decrypt for an explicit cache operation without echoing the SDK event back to write-through. */
export const decryptWithoutCacheWriteThrough = async (mx: MatrixClient, event: MatrixEvent) => {
  if (event.getType() !== 'm.room.encrypted' && !event.isDecryptionFailure()) return;
  const alreadyTracked = persistingDecryptions.has(event);
  persistingDecryptions.add(event);
  try {
    await mx.decryptEventIfNeeded?.(event);
  } catch {
    // A cache read or write can still use the wire event when keys are missing.
  } finally {
    if (!alreadyTracked) persistingDecryptions.delete(event);
  }
};
export const rememberEventCacheWriteLease = (
  event: MatrixEvent,
  lease: CacheStoreWriteLease
): void => {
  if (!eventWriteLeases.has(event)) eventWriteLeases.set(event, lease);
};
export const canPersistDecryptedEvent = (event: MatrixEvent, sessionId: string): boolean => {
  const lease = eventWriteLeases.get(event);
  return (
    !!lease &&
    !persistingDecryptions.has(event) &&
    lease.sessionId === sessionId &&
    isCacheStoreWriteLeaseCurrent(lease)
  );
};

/**
 * ISSUE-207 P7.2 audit finding #3: gap-fill and deep-history paths
 * fetch raw `/messages` chunks and persist them to the room cache. Per
 * `engine/reconciler.ts`'s header, Tuwunel (and any homeserver) can
 * serve un-pruned copies of redacted events for ~10s after a
 * redaction; feeding those raw copies directly to `saveRoomEventsToCache`
 * overwrites a cached tombstone with pre-redaction plaintext at rest,
 * violating invariant I2.
 *
 * Funnel each chunk event through `createPreferLiveEventMapper` (the
 * same mapper the reconciler uses) which either returns the SDK's live
 * instance (if it already knows the event) or applies
 * `unsigned.redacted_because` before persisting. Then serialize through
 * the shared `serializeRoomCacheEvents` pipeline via
 * `persistRoomEventCacheSnapshot` — the same path the write-through and
 * reconciler use for room-scope persistence.
 *
 * `beforeTokenForEarliest` is forwarded so the gap-fill executor's
 * paging semantics (see `runSaveRoomAndThreadBatchTxn`) are preserved for the
 * earliest event's ledger.
 *
 * Eager thread cache (2026-07-06): the chunk ALSO teaches the thread
 * caches. `/messages` returns thread replies (they are room DAG
 * events), but `serializeRoomCacheEvents` deliberately filters them
 * out of the room scope — before this fix the deep-history sweep and
 * gap-fill catchup downloaded every thread's content and then threw
 * it away, so a cold-cache thread open re-downloaded what the sweep
 * had already fetched (the pre-P4.3 `useRoomEagerPreload` loop fed
 * these events through the SDK-timeline persist paths, which grouped
 * them; the engine jobs dropped that leg). Group the mapped chunk by
 * thread attribution and persist each group into its thread scope:
 *   - `roomTailLoaded: true` — both callers page BACKWARD from the
 *     room's live tail, so every encountered thread's newest replies
 *     are covered by (live write-through ∪ this sweep). The claim is
 *     what lets read-time completeness math (reply-count coverage in
 *     `isCompleteCachedThreadSnapshot`) prove a swept thread complete.
 *     No `roomStartKnown`/`snapshotComplete` claim is made per chunk —
 *     a single chunk under-counts a thread's replies, and an explicit
 *     false would downgrade a previously proven flag.
 *   - Seed snapshots are NOT written: a 10k-event sweep would pin its
 *     whole mapped batch in the in-memory seed store. Durable IDB is
 *     the product here; seeds stay owned by the prewarm/open paths.
 */
export const persistRoomChunkWithPreferLive = async ({
  mx,
  sessionId,
  room,
  chunk,
  beforeTokenForEarliest,
  roomTailLoaded = true,
  threadId,
  mappedEvents,
  roomScopeEventIds,
  offlineProgressPatch,
  skipEvictionCheck,
  writeLease = captureCacheStoreWriteLease(sessionId, room.roomId),
}: {
  mx: MatrixClient;
  sessionId: string;
  room: Room;
  chunk: Partial<IEvent>[];
  beforeTokenForEarliest?: string | null;
  roomTailLoaded?: boolean;
  threadId?: string;
  writeLease?: CacheStoreWriteLease;
  mappedEvents?: MatrixEvent[];
  /** Cache retries mix scopes; unlike server pages, only their room-scope inputs can extend a room write. */
  roomScopeEventIds?: ReadonlySet<string>;
  skipEvictionCheck?: boolean;
  offlineProgressPatch?: RoomOfflineProgressPatch;
}): Promise<(RoomEventCacheSnapshotWrite & { events: MatrixEvent[] }) | undefined> => {
  if (chunk.length === 0) return undefined;
  const mapper = mx.getEventMapper({ decrypt: false });
  const preferLive = createPreferLiveEventMapper(room, mapper);
  const mapped = mappedEvents ?? chunk.map((raw) => preferLive({ ...raw, room_id: room.roomId }));
  const roomScopeIds = new Set(
    roomScopeEventIds ??
      mapped.flatMap((event) => {
        const id = event.getId();
        // A thread compaction can include its root without extending room history.
        return id && id !== threadId ? [id] : [];
      })
  );
  const canWriteRoomEvent = (id: string) =>
    roomScopeIds.has(id) || !!room.getUnfilteredTimelineSet?.()?.findEventById?.(id);
  const canKeepDecryptionLease = (event: MatrixEvent, id: string) =>
    canWriteRoomEvent(id) || getThreadCacheTargetId(room, event) !== undefined;
  const decrypt = async (event: MatrixEvent, keepLease: boolean) => {
    const decryptEvent = async (target: MatrixEvent) => {
      if (keepLease) rememberEventCacheWriteLease(target, writeLease);
      await decryptWithoutCacheWriteThrough(mx, target);
    };
    await decryptEvent(event);
    if (event.isRedacted()) return;
    const replacement = getLatestEdit(
      event,
      [event.replacingEvent(), getSerializedRelationEvent(event, RelationType.Replace)].filter(
        (candidate): candidate is MatrixEvent => {
          const id = candidate?.getId();
          return (
            !!candidate && !candidate.isRedacted() && !(id && isKnownRedactedEventId(room, id))
          );
        }
      )
    );
    if (!replacement) return;
    replacement.event.room_id = room.roomId;
    await decryptEvent(replacement);
    if (event.replacingEvent() !== replacement) event.makeReplaced(replacement);
  };
  await Promise.all(
    mapped.map((event) => {
      const id = event.getId();
      return decrypt(
        event,
        (!roomScopeEventIds && id !== threadId) || (!!id && canKeepDecryptionLease(event, id))
      );
    })
  );
  if (!isCacheStoreWriteLeaseCurrent(writeLease)) throw new Error('cache room write revoked');
  const progress = await readRoomOfflineProgress(sessionId, room.roomId);
  const byId = new Map<string | undefined, MatrixEvent>();
  const bundled = new Map<string, MatrixEvent>();
  const remember = (event: MatrixEvent) => {
    byId.set(event.getId(), event);
    const replacement = event.replacingEvent();
    const id = replacement?.getId();
    if (replacement && id) bundled.set(id, replacement);
  };
  mapped.forEach(remember);
  const lookedUp = new Set<string>();
  const resolve = async (ids: readonly string[]) => {
    const missing = [...new Set(ids)].filter((id) => {
      if (byId.has(id) && (id !== threadId || canWriteRoomEvent(id))) return false;
      const replacement = bundled.get(id);
      if (replacement) byId.set(id, room.findEventById(id) ?? replacement);
      if (replacement || lookedUp.has(id)) return false;
      lookedUp.add(id);
      return true;
    });
    const cached = await loadCachedEventsAcrossRoomScopes(
      sessionId,
      room.roomId,
      missing,
      roomScopeIds
    );
    await Promise.all(
      missing.map(async (id) => {
        if (byId.has(id)) return; // Only needed ROOM_SCOPE provenance for the mapped thread root.
        const raw = cached.get(id);
        const event = raw
          ? preferLive({ ...raw, room_id: room.roomId })
          : findPlacedEvent(room, id);
        if (!event) return;
        // Looking up an off-timeline root must not arm a later room write on decryption.
        await decrypt(event, canKeepDecryptionLease(event, id));
        remember(event);
      })
    );
  };
  // Retry only relations made relevant by this chunk; the controller owns the rest of the backlog.
  await resolve(
    Object.entries(progress.unresolvedRelations ?? {}).flatMap(([id, targetId]) =>
      byId.has(targetId) || bundled.has(targetId) ? [id] : []
    )
  );
  const observed = [...byId.values()].flatMap((event) => {
    const relation = event.getRelation();
    if (relation?.rel_type === RelationType.Thread) return [];
    const targetId = event.isRedaction() ? event.getAssociatedId() : relation?.event_id;
    return targetId ? [{ id: event.getId(), targetId }] : [];
  });
  await resolve(observed.map(({ targetId }) => targetId));
  // Only relations in the chunk or its pending retries add new durable retry work.
  const unresolved = Object.fromEntries(
    observed.flatMap(({ id, targetId }) => {
      if (!id || bundled.has(targetId)) return [];
      const target = byId.get(targetId);
      // A thread-only root can mend this view but cannot absorb the room's edit row yet.
      const canRepairInRoom = canWriteRoomEvent(targetId);
      const isThreadReply = target?.threadRootId && target.threadRootId !== targetId;
      return !target || (!canRepairInRoom && !isThreadReply) ? [[id, targetId] as const] : [];
    })
  );
  const resolvedEvents = [...byId.values()];
  // A detached relation uses the same grouping/serialization as SDK-resident
  // events. This lookup facade adds no events to the SDK's live timelines.
  const lookupRoom = Object.create(room) as Room;
  lookupRoom.findEventById = (id) => byId.get(id) ?? room.findEventById(id) ?? bundled.get(id);
  hydrateCachedEvents({ room: lookupRoom, events: resolvedEvents });
  if (!isCacheStoreWriteLeaseCurrent(writeLease)) throw new Error('cache room write revoked');
  type ChunkWrite = Parameters<typeof saveRoomChunkToCacheCommitted>[0];
  let roomSave: ChunkWrite['roomSave'];
  const threadSaves: NonNullable<ChunkWrite['threadSaves']>[number][] = [];
  const summariesByThread = new Map<string, IdentifiedThreadSummary[]>();
  // Snapshot collectors run synchronously before the shared chunk transaction starts.
  let commit: Promise<boolean> | false = false;
  const chunkCommitPromise = Promise.resolve().then(() => commit);
  persistThreadCacheFromRoomEventsSnapshot({
    sessionId,
    room: lookupRoom,
    events: resolvedEvents,
    opts: { roomTailLoaded, threadScope: threadId ? { threadId, events: mapped } : undefined },
    saveSeedSnapshot: () => undefined,
    onThreadSummaries: (id, summaries) => summariesByThread.set(id, summaries),
    saveThreadSnapshot: (
      _sessionId,
      _roomId,
      threadId,
      rawEvents,
      rootEvent,
      beforeTokenForEarliest,
      tailLoaded,
      snapshotComplete,
      expectedReplyCount,
      relationSnapshotComplete,
      relationSnapshotMode,
      _lease,
      attachmentOwners
    ) => {
      threadSaves.push({
        threadId,
        rawEvents,
        rootEvent,
        beforeTokenForEarliest,
        tailLoaded,
        snapshotComplete,
        expectedReplyCount,
        relationSnapshotComplete,
        relationSnapshotMode,
        attachmentOwners,
      });
      return chunkCommitPromise;
    },
  });
  const roomWrite = persistRoomEventCacheSnapshot({
    sessionId,
    room: lookupRoom,
    // Relation hydration may read across scopes, but must not extend room history coverage.
    events: resolvedEvents.filter((event) => {
      const id = event.getId();
      return !!id && canWriteRoomEvent(id);
    }),
    canIncludeTarget: canWriteRoomEvent,
    beforeTokenForEarliest,
    paginationAnchorEventIds: getPaginationAnchorEventIds(mapped, beforeTokenForEarliest),
    save: (
      _sessionId,
      _roomId,
      rawEvents,
      beforeTokenForEarliest,
      relationSnapshotMode,
      _lease,
      attachmentOwners,
      paginationAnchorEventIds
    ) => {
      roomSave = {
        rawEvents,
        beforeTokenForEarliest,
        relationSnapshotMode,
        attachmentOwners,
        paginationAnchorEventIds,
      };
      return chunkCommitPromise;
    },
  });
  const undecrypted = new Set<string>();
  const processed = new Set<string>();
  resolvedEvents.forEach((event) => {
    const id = event.getId();
    if (!id) return;
    processed.add(id);
    const replacement = event.replacingEvent();
    if (
      event.getType() === 'm.room.encrypted' ||
      event.isDecryptionFailure() ||
      replacement?.getType() === 'm.room.encrypted' ||
      replacement?.isDecryptionFailure()
    )
      undecrypted.add(id);
  });
  commit = saveRoomChunkToCacheCommitted({
    sessionId,
    roomId: room.roomId,
    writeLease,
    roomSave,
    threadSaves,
    skipEvictionCheck,
    offlineProgressPatch: (current) => {
      const patch =
        typeof offlineProgressPatch === 'function'
          ? offlineProgressPatch(current)
          : offlineProgressPatch;
      const latest = { ...current, ...patch };
      // Apply only this pass's observations to current metadata. An unresolved
      // ID seen in the starting snapshot must not re-add another pass's repair.
      const merge = (
        latest: string[] | undefined,
        pending: Set<string>,
        before: string[] | undefined
      ) => {
        const result = new Set(latest);
        processed.forEach((id) => {
          if (!pending.has(id)) result.delete(id);
        });
        pending.forEach((id) => {
          if (!before?.includes(id)) result.add(id);
        });
        return [...result];
      };
      const relations = { ...latest.unresolvedRelations };
      processed.forEach((id) => {
        if (!unresolved[id]) delete relations[id];
      });
      Object.entries(unresolved).forEach(([id, target]) => {
        if (!progress.unresolvedRelations?.[id]) relations[id] = target;
      });
      return {
        ...patch,
        unresolvedRelations: relations,
        undecryptedEventIds: merge(
          latest.undecryptedEventIds,
          undecrypted,
          progress.undecryptedEventIds
        ),
      };
    },
  });
  if (!(await chunkCommitPromise)) throw new Error('cache chunk did not commit');
  await publishRoomChunkSummaries(sessionId, room.roomId, summariesByThread, writeLease).catch(
    () => undefined
  );
  return { ...roomWrite, events: resolvedEvents };
};

/** Verify the committed copies in one read, then publish once to disk and subscribers. */
const publishRoomChunkSummaries = async (
  sessionId: string,
  roomId: string,
  summariesByThread: ReadonlyMap<string, IdentifiedThreadSummary[]>,
  lease: CacheStoreWriteLease
) => {
  if (!summariesByThread.size || !isCacheStoreWriteLeaseCurrent(lease)) return;
  const eventIds = [...summariesByThread.values()].flatMap((summaries) =>
    summaries.map(({ eventId }) => eventId)
  );
  const cached = await loadCachedEventsAcrossRoomScopes(sessionId, roomId, eventIds);
  if (!isCacheStoreWriteLeaseCurrent(lease)) return;
  runThreadSummaryBatch(sessionId, roomId, () => {
    for (const [threadId, summaries] of summariesByThread) {
      const kept = summaries.filter((info) =>
        isCachedSummaryRevision(cached.get(info.eventId), info)
      );
      if (kept.length) storeThreadSummaryInState(sessionId, roomId, threadId, ...kept);
    }
  });
};
