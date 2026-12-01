import type { IEvent } from 'matrix-js-sdk';
import { countCacheProbe } from '../cacheProbe';
import { notifyThreadCacheChanged } from '../threadCacheChanges';
import {
  getSummaryLatestEvent,
  isOlderThanSummary,
  withNewestCachedReplies,
} from '../cachedThreadSummary';
import { isCacheWritable, reportCacheWriteError } from '../cacheHealth';
import {
  collectEmbeddedRelationEventIds,
  describeRawEventRevision,
  collectExplicitRedactedEventIds,
  mergeRawEventRevisions,
  stripRedactedRelationsFromRawEvent,
  type RelationSnapshotMode,
} from '../../../matrix/eventRevision';
import { getCachedPaginationToken, mergeCachedPaginationTokens } from '../eventCacheTokenUtils';
import { maybeScheduleEvictionCheck } from './cacheEviction';
import {
  openCacheStore,
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  type CacheStoreWriteLease,
} from './cacheStoreDb';
import { createLedgerTracker, type LedgerTracker } from './cacheStoreLedger';
import { hasUnsavedRoomCacheGap, whenRoomCacheGapsSaved } from './cacheStoreGap';
import {
  applyRoomOfflineProgressPatch,
  OFFLINE_SCOPE,
  type RoomOfflineProgressPatch,
} from './cacheStoreMeta';
import {
  replaceCachedAttachmentReferences,
  invalidateCachedAttachmentReferences,
  withAttachmentWriteScope,
  type AttachmentWriteScope,
  type SnapshotAttachmentOwner,
} from './cacheStoreAttachments';
import {
  EMBED_OWNER_EVENT,
  EMBED_OWNER_META,
  EMBEDDED_EVENTS_STORE,
  EVENTS_BY_SCOPE_TS_INDEX,
  EVENTS_BY_ROOM_EVENT_INDEX,
  EVENTS_STORE,
  ATTACHMENTS_STORE,
  ATTACHMENT_REFERENCES_STORE,
  buildRedactedRelationMetaKey,
  MAX_EVENT_ID,
  MAX_EVENT_TS,
  META_STORE,
  PRE_V7_ROWS_KEY,
  ROOM_LEDGER_STORE,
  ROOM_SCOPE,
  THREAD_SUMMARIES_BY_ROOM_EVENT_INDEX,
  THREAD_SUMMARIES_STORE,
  buildEmbeddedEventKey,
  buildEmbeddedEventOwnersRange,
  buildEventCacheKey,
  buildMetaKey,
  buildRoomEmbedsListedKey,
  estimateRawEventBytes,
  type CachedEventRecord,
  type CachedMetaRecord,
} from './cacheStoreSchema';
import {
  filterPageableCachedThreadEvents,
  isOtherRoomEvent,
  isRawLocalEchoEventPublic,
  mergeThreadCacheFlag,
  mergeThreadExpectedReplyCount,
  normalizeCachedRoomEvents,
  normalizeCachedThreadEvents,
  normalizeExpectedReplyCount,
  type CachedRoomEvent,
  type CachedThreadEvent,
  type CursorAnchor,
} from './cacheStoreNormalize';
import { openCacheWriteTransaction } from './cacheStoreTrace';

// ISSUE-207 P2.1: single-DB event storage. One scoped-cursor core drives
// both room-timeline and thread reads/writes; scope='' addresses the
// room-timeline slice, scope=threadId addresses a thread's slice. The
// legacy per-domain behaviors (skip local-echo in the room cursor; skip
// the root record in the thread cursor) are preserved.

const abortTransaction = (transaction: IDBTransaction): void => {
  try {
    transaction.abort();
  } catch {
    // Another request may already have aborted it.
  }
};

const isRawLocalEchoEventId = (eventId: unknown): boolean =>
  typeof eventId === 'string' && eventId.startsWith('~');

/** Ownership is derived only from the revision accepted by this event transaction. */
const getAcceptedAttachmentOwner = (
  rawEvent: Partial<IEvent>,
  owners: readonly SnapshotAttachmentOwner[]
): SnapshotAttachmentOwner | undefined => {
  const owner = owners.find((candidate) => candidate.eventId === rawEvent.event_id);
  if (!owner || rawEvent.unsigned?.redacted_because) return undefined;
  const revision = describeRawEventRevision(rawEvent);
  return owner.revisionTs === (revision.replacement?.ts ?? rawEvent.origin_server_ts) &&
    (owner.revisionId ?? '') === (revision.replacement?.eventId ?? '')
    ? owner
    : undefined;
};

const writeAttachmentOwner = (
  transaction: IDBTransaction,
  owner: SnapshotAttachmentOwner,
  pending?: Map<string, Promise<void>>
): void => {
  const write = () => replaceCachedAttachmentReferences(transaction, owner);
  const previous = pending?.get(owner.eventId);
  const result = previous ? previous.then(write) : write();
  pending?.set(owner.eventId, result);
  void result.catch(() => abortTransaction(transaction));
};

const stripKnownRedactedRelations = <T extends Partial<IEvent>>(
  rawEvents: readonly T[],
  redactedEventIds: ReadonlySet<string>
): T[] =>
  rawEvents.map((rawEvent) => stripRedactedRelationsFromRawEvent(rawEvent, redactedEventIds) as T);

const buildMergedEventRecord = (
  roomId: string,
  scope: string,
  incoming: CachedRoomEvent | CachedThreadEvent,
  previous: CachedEventRecord | undefined,
  relationSnapshotMode: RelationSnapshotMode
): CachedEventRecord => {
  const rawEvent = mergeRawEventRevisions(previous?.rawEvent, incoming, relationSnapshotMode);
  return {
    cacheKey: buildEventCacheKey(roomId, scope, incoming.event_id),
    roomId,
    scope,
    eventId: incoming.event_id,
    ts:
      typeof rawEvent.origin_server_ts === 'number' && Number.isFinite(rawEvent.origin_server_ts)
        ? rawEvent.origin_server_ts
        : incoming.origin_server_ts,
    rawEvent,
    approxBytes: estimateRawEventBytes(rawEvent),
  };
};

const canPersistMarkedEvent = (
  rawEvent: Partial<IEvent>,
  previousRawEvent: Partial<IEvent> | undefined,
  redactedEventIds: ReadonlySet<string>
): boolean => {
  const eventId = rawEvent.event_id;
  return (
    typeof eventId !== 'string' ||
    !redactedEventIds.has(eventId) ||
    !!rawEvent.unsigned?.redacted_because ||
    !!previousRawEvent?.unsigned?.redacted_because
  );
};

const collectRedactionMarkerCandidateIds = (rawEvents: readonly Partial<IEvent>[]): Set<string> => {
  const eventIds = collectEmbeddedRelationEventIds(rawEvents);
  rawEvents.forEach((rawEvent) => {
    if (typeof rawEvent.event_id === 'string') {
      eventIds.add(rawEvent.event_id);
    }
  });
  return eventIds;
};

const loadKnownRedactedRelationEventIds = (
  metaStore: IDBObjectStore,
  roomId: string,
  candidates: ReadonlySet<string>,
  current: ReadonlySet<string>,
  onReady: (eventIds: Set<string>) => void,
  onError: (error: DOMException | null) => void
): void => {
  if (candidates.size === 0) {
    onReady(new Set(current));
    return;
  }
  const knownEventIds = new Set(current);
  const unresolvedEventIds = Array.from(candidates).filter(
    (eventId) => !knownEventIds.has(eventId)
  );
  if (unresolvedEventIds.length === 0) {
    onReady(knownEventIds);
    return;
  }

  let pending = unresolvedEventIds.length;
  let failed = false;
  unresolvedEventIds.forEach((eventId) => {
    const request = metaStore.get(buildRedactedRelationMetaKey(roomId, eventId));
    request.onsuccess = () => {
      if (failed) return;
      if (request.result) knownEventIds.add(eventId);
      pending -= 1;
      if (pending === 0) onReady(knownEventIds);
    };
    request.onerror = () => {
      if (failed) return;
      failed = true;
      onError(request.error);
    };
  });
};

const collectRedactedTombstones = (
  rawEvents: readonly Partial<IEvent>[]
): Map<string, Partial<IEvent>> => {
  const tombstones = new Map<string, Partial<IEvent>>();
  rawEvents.forEach((rawEvent) => {
    if (typeof rawEvent.event_id === 'string' && rawEvent.unsigned?.redacted_because) {
      tombstones.set(rawEvent.event_id, rawEvent);
    }
  });
  return tombstones;
};

const NO_EVENT_IDS: ReadonlySet<string> = new Set();

/** The events an event row's copy embeds: what `EMBEDDED_EVENTS_STORE` lists the row under. */
const embeddedIdsOfEvent = (rawEvent: Partial<IEvent> | undefined): ReadonlySet<string> =>
  rawEvent ? collectEmbeddedRelationEventIds([rawEvent]) : NO_EVENT_IDS;

/** The same for a meta row's thread root, which is also listed under the root's own ID. */
const embeddedIdsOfRoot = (rootEvent: Partial<IEvent> | undefined): ReadonlySet<string> => {
  if (!rootEvent) return NO_EVENT_IDS;
  const eventIds = collectEmbeddedRelationEventIds([rootEvent]);
  if (typeof rootEvent.event_id === 'string') eventIds.add(rootEvent.event_id);
  return eventIds;
};

/** Bring one row's keys in `EMBEDDED_EVENTS_STORE` from what it embedded to what it embeds. */
const listEmbeddedEvents = (
  embeddedStore: IDBObjectStore,
  roomId: string,
  ownerKind: typeof EMBED_OWNER_EVENT | typeof EMBED_OWNER_META,
  ownerKey: string,
  previous: ReadonlySet<string>,
  next: ReadonlySet<string>
): void => {
  previous.forEach((eventId) => {
    if (!next.has(eventId))
      embeddedStore.delete(buildEmbeddedEventKey(roomId, eventId, ownerKind, ownerKey));
  });
  next.forEach((eventId) => {
    if (!previous.has(eventId))
      embeddedStore.put(1, buildEmbeddedEventKey(roomId, eventId, ownerKind, ownerKey));
  });
};

/**
 * Return the subset of `redactedEventIds` that have no marker row yet
 * on the room's meta store. Callers use this to gate the scrub: once
 * an id is marked, every historical repair for it has been applied and
 * re-scrubbing on later saves is pure work.
 *
 * Thin wrapper over `loadKnownRedactedRelationEventIds`: the shared
 * helper already does the exact per-id `metaStore.get` fan-in with
 * first-error-wins reject semantics; we just resolve with the set
 * complement (redactedEventIds minus the marked set).
 */
const collectRedactedIdsWithoutMarker = async (
  db: IDBDatabase,
  roomId: string,
  redactedEventIds: ReadonlySet<string>
): Promise<Set<string>> => {
  if (redactedEventIds.size === 0) return new Set();
  return new Promise<Set<string>>((resolve, reject) => {
    const transaction = db.transaction(META_STORE, 'readonly');
    const metaStore = transaction.objectStore(META_STORE);
    loadKnownRedactedRelationEventIds(
      metaStore,
      roomId,
      redactedEventIds,
      new Set<string>(),
      (markedEventIds) => {
        const unmarkedIds = new Set<string>();
        redactedEventIds.forEach((eventId) => {
          if (!markedEventIds.has(eventId)) unmarkedIds.add(eventId);
        });
        resolve(unmarkedIds);
      },
      reject
    );
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
};

/**
 * Mark `redactedEventIds` redacted and repair the room's rows that hold one of them: the event's
 * own copies (deleted, or merged with its tombstone), the rows that embed it, and the thread
 * summary made from it. The rows are found by key (`EVENTS_BY_ROOM_EVENT_INDEX`,
 * `EMBEDDED_EVENTS_STORE`), so the work follows the redaction, not the room's size. Only a room
 * whose rows an earlier schema wrote is read whole, once, which lists its rows for the next time.
 */
const runScrubRedactedRelationsTxn = async (
  db: IDBDatabase,
  roomId: string,
  redactedEventIds: ReadonlySet<string>,
  tombstones: ReadonlyMap<string, Partial<IEvent>>
): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(
      [
        EVENTS_STORE,
        META_STORE,
        ROOM_LEDGER_STORE,
        ATTACHMENTS_STORE,
        ATTACHMENT_REFERENCES_STORE,
        THREAD_SUMMARIES_STORE,
        EMBEDDED_EVENTS_STORE,
      ],
      'readwrite'
    );
    void invalidateCachedAttachmentReferences(transaction, roomId, redactedEventIds).catch(() =>
      abortTransaction(transaction)
    );
    const eventStore = transaction.objectStore(EVENTS_STORE);
    const metaStore = transaction.objectStore(META_STORE);
    const ledgerStore = transaction.objectStore(ROOM_LEDGER_STORE);
    const summaryStore = transaction.objectStore(THREAD_SUMMARIES_STORE);
    const embeddedStore = transaction.objectStore(EMBEDDED_EVENTS_STORE);
    const ledger = createLedgerTracker(roomId);

    redactedEventIds.forEach((eventId) => {
      const scope = `__redactedRelation:${encodeURIComponent(eventId)}`;
      metaStore.put({
        metaKey: buildMetaKey(roomId, scope),
        roomId,
        scope,
        updatedAt: Date.now(),
      } satisfies CachedMetaRecord);

      // A redacted summary notice must not remain a thread's cached title.
      const summaryRequest = summaryStore
        .index(THREAD_SUMMARIES_BY_ROOM_EVENT_INDEX)
        .getAllKeys(IDBKeyRange.only([roomId, eventId]));
      summaryRequest.onsuccess = () =>
        summaryRequest.result.forEach((cacheKey) => summaryStore.delete(cacheKey));
    });

    const repairRawEvent = (
      rawEvent: Partial<IEvent>,
      eventId?: string
    ): Partial<IEvent> | undefined => {
      const tombstone = eventId ? tombstones.get(eventId) : undefined;
      if (
        eventId &&
        redactedEventIds.has(eventId) &&
        !tombstone &&
        !rawEvent.unsigned?.redacted_because
      ) {
        return undefined;
      }
      const merged = tombstone ? mergeRawEventRevisions(rawEvent, tombstone) : rawEvent;
      return stripRedactedRelationsFromRawEvent(merged, redactedEventIds);
    };

    // Reading a whole room, the lookup keys are written after its two cursors end: a write
    // between a cursor's steps makes Chromium's next step slow (5 times the whole read at 10,000
    // rows, where 4 rows in 10 have a key to write). The few repaired rows are written at once.
    const listAfterCursors: (() => void)[] = [];
    let openCursors = 2;
    const cursorEnded = (): void => {
      openCursors -= 1;
      if (openCursors !== 0) return;
      listAfterCursors.forEach((list) => list());
      embeddedStore.put(1, buildRoomEmbedsListedKey(roomId));
    };

    /** `listed`: whether the row's keys in `EMBEDDED_EVENTS_STORE` are known to exist. */
    const repairEventRecord = (previous: CachedEventRecord, listed: boolean): void => {
      const rawEvent = repairRawEvent(previous.rawEvent, previous.eventId);
      // What waits for the cursors holds the row's key and IDs, not the row.
      const { cacheKey } = previous;
      const previousIds = listed ? embeddedIdsOfEvent(previous.rawEvent) : NO_EVENT_IDS;
      const nextIds = embeddedIdsOfEvent(rawEvent);
      const list = (): void =>
        listEmbeddedEvents(
          embeddedStore,
          roomId,
          EMBED_OWNER_EVENT,
          cacheKey,
          previousIds,
          nextIds
        );
      if (listed) list();
      else if (nextIds.size > 0) listAfterCursors.push(list);
      if (!rawEvent) {
        ledger.noteDelete(previous);
        eventStore.delete(previous.cacheKey);
      } else if (rawEvent !== previous.rawEvent) {
        const nextRecord: CachedEventRecord = {
          ...previous,
          rawEvent,
          approxBytes: estimateRawEventBytes(rawEvent),
        };
        ledger.notePut(nextRecord, previous);
        eventStore.put(nextRecord);
      }
    };

    const repairMetaRecord = (currentMeta: CachedMetaRecord, listed: boolean): void => {
      if (!currentMeta.rootEvent) return;
      const previousRoot = currentMeta.rootEvent;
      const rootEvent = repairRawEvent(previousRoot, previousRoot.event_id);
      const { metaKey } = currentMeta;
      const previousIds = listed ? embeddedIdsOfRoot(previousRoot) : NO_EVENT_IDS;
      const nextIds = embeddedIdsOfRoot(rootEvent);
      const list = (): void =>
        listEmbeddedEvents(embeddedStore, roomId, EMBED_OWNER_META, metaKey, previousIds, nextIds);
      if (listed) list();
      else listAfterCursors.push(list);
      if (rootEvent !== currentMeta.rootEvent)
        metaStore.put({ ...currentMeta, rootEvent, updatedAt: Date.now() });
    };

    /** Rows an earlier schema wrote are not listed: repair every row of the room, and list it. */
    const repairEveryRow = (): void => {
      const cursorRequest = eventStore
        .index(EVENTS_BY_SCOPE_TS_INDEX)
        .openCursor(
          IDBKeyRange.bound(
            [roomId, ROOM_SCOPE, 0, ''],
            [roomId, MAX_EVENT_ID, MAX_EVENT_TS, MAX_EVENT_ID]
          )
        );
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) {
          ledger.finalize(ledgerStore);
          cursorEnded();
          return;
        }
        repairEventRecord(cursor.value as CachedEventRecord, false);
        cursor.continue();
      };

      const metaCursorRequest = metaStore.openCursor(
        IDBKeyRange.bound(buildMetaKey(roomId, ROOM_SCOPE), buildMetaKey(roomId, MAX_EVENT_ID))
      );
      metaCursorRequest.onsuccess = () => {
        const cursor = metaCursorRequest.result;
        if (!cursor) {
          cursorEnded();
          return;
        }
        repairMetaRecord(cursor.value as CachedMetaRecord, false);
        cursor.continue();
      };
    };

    const repairListedRows = (): void => {
      const eventKeys = new Set<IDBValidKey>();
      const metaKeys = new Set<IDBValidKey>();
      // A tombstone is merged into its event's copies even when an earlier save marked the event.
      const eventIds = new Set([...redactedEventIds, ...tombstones.keys()]);
      let pendingLookups = 2 * eventIds.size;
      const repairFound = (): void => {
        pendingLookups -= 1;
        if (pendingLookups !== 0) return;
        metaKeys.forEach((metaKey) => {
          const request = metaStore.get(metaKey);
          request.onsuccess = () => {
            if (request.result) repairMetaRecord(request.result as CachedMetaRecord, true);
          };
        });
        // One more than the rows, so the ledger is written once, also when there is none.
        let pendingEvents = eventKeys.size + 1;
        const eventDone = (): void => {
          pendingEvents -= 1;
          if (pendingEvents === 0) ledger.finalize(ledgerStore);
        };
        eventKeys.forEach((cacheKey) => {
          const request = eventStore.get(cacheKey);
          request.onsuccess = () => {
            if (request.result) repairEventRecord(request.result as CachedEventRecord, true);
            eventDone();
          };
        });
        eventDone();
      };
      eventIds.forEach((eventId) => {
        const ownRequest = eventStore
          .index(EVENTS_BY_ROOM_EVENT_INDEX)
          .getAllKeys(IDBKeyRange.only([roomId, eventId]));
        ownRequest.onsuccess = () => {
          ownRequest.result.forEach((cacheKey) => eventKeys.add(cacheKey));
          repairFound();
        };
        const ownersRequest = embeddedStore.getAllKeys(
          buildEmbeddedEventOwnersRange(roomId, eventId)
        );
        ownersRequest.onsuccess = () => {
          (ownersRequest.result as [string, string, number, string][]).forEach(
            ([, , ownerKind, ownerKey]) =>
              (ownerKind === EMBED_OWNER_META ? metaKeys : eventKeys).add(ownerKey)
          );
          repairFound();
        };
      });
    };

    ledger.readBaseline(ledgerStore, eventStore, () => {
      const preV7Request = embeddedStore.get(PRE_V7_ROWS_KEY);
      const listedRequest = embeddedStore.get(buildRoomEmbedsListedKey(roomId));
      listedRequest.onsuccess = () => {
        if (preV7Request.result && !listedRequest.result) repairEveryRow();
        else repairListedRows();
      };
    });

    transaction.oncomplete = () => resolve();
    transaction.onabort = () =>
      reject(transaction.error ?? new DOMException('Cache write aborted', 'AbortError'));
  });

export type CachedRoomEventPage = {
  events: CachedRoomEvent[];
  hasMoreBefore: boolean;
  beforeToken?: string | null;
};

export type CachedThreadEventPage = {
  rootEvent?: Partial<IEvent>;
  events: CachedThreadEvent[];
  hasMoreBefore: boolean;
  beforeToken?: string | null;
  expectedReplyCount?: number;
  snapshotComplete?: boolean;
  relationSnapshotComplete?: boolean;
  tailLoaded?: boolean;
};

const toRawEventInternal = (
  raw: Partial<IEvent> | undefined
): (Partial<IEvent> & { event_id: string; origin_server_ts: number }) | undefined => {
  if (!raw || typeof raw.event_id !== 'string' || raw.event_id.length === 0) return undefined;
  return {
    ...raw,
    event_id: raw.event_id,
    origin_server_ts:
      typeof raw.origin_server_ts === 'number' && Number.isFinite(raw.origin_server_ts)
        ? raw.origin_server_ts
        : 0,
  };
};

type ScopedCursorOptions = {
  sessionId: string;
  roomId: string;
  scope: string;
  limit: number;
  upperBound?: CursorAnchor;
  /** Also the events of the bound's millisecond that sort after it (the room and thread pagers). */
  withBeforeMillisecond?: boolean;
  shouldSkip: (record: CachedEventRecord, rawEvent: Partial<IEvent>) => boolean;
};

type ScopedCursorResult = {
  events: (Partial<IEvent> & { event_id: string; origin_server_ts: number })[];
  hasMoreBefore: boolean;
  meta: CachedMetaRecord | undefined;
};

export const runScopedCursor = async (
  options: ScopedCursorOptions
): Promise<ScopedCursorResult> => {
  const db = await openCacheStore(options.sessionId);
  if (!db || options.limit <= 0) {
    return { events: [], hasMoreBefore: false, meta: undefined };
  }

  return new Promise<ScopedCursorResult>((resolve, reject) => {
    const transaction = db.transaction([EVENTS_STORE, META_STORE], 'readonly');
    const eventStore = transaction.objectStore(EVENTS_STORE);
    const metaStore = transaction.objectStore(META_STORE);
    const index = eventStore.index(EVENTS_BY_SCOPE_TS_INDEX);

    const lower = [options.roomId, options.scope, 0, ''];
    const upper = options.upperBound
      ? [options.roomId, options.scope, options.upperBound.ts, options.upperBound.eventId]
      : [options.roomId, options.scope, MAX_EVENT_TS, MAX_EVENT_ID];
    const range = IDBKeyRange.bound(lower, upper, false, !!options.upperBound);

    const metaRequest = metaStore.get(buildMetaKey(options.roomId, options.scope));

    const events: (Partial<IEvent> & { event_id: string; origin_server_ts: number })[] = [];
    const beforeMillisecond: typeof events = [];
    let hasMoreBefore = false;
    const take = (record: CachedEventRecord) => {
      const normalized = toRawEventInternal(record.rawEvent);
      return normalized &&
        !isOtherRoomEvent(normalized, options.roomId) &&
        !options.shouldSkip(record, normalized)
        ? normalized
        : undefined;
    };

    // The bound's millisecond above the bound, newest first as the cursor reads, outside the limit.
    if (options.upperBound && options.withBeforeMillisecond) {
      const sameMillisecond = index.getAll(
        IDBKeyRange.bound(
          upper,
          [options.roomId, options.scope, options.upperBound.ts, MAX_EVENT_ID],
          true
        )
      );
      sameMillisecond.onsuccess = () => {
        (sameMillisecond.result as CachedEventRecord[]).reverse().forEach((record) => {
          const normalized = take(record);
          if (normalized) beforeMillisecond.push(normalized);
        });
      };
    }

    const cursorRequest = index.openCursor(range, 'prev');
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor) return;

      const normalized = take(cursor.value as CachedEventRecord);
      if (!normalized) {
        cursor.continue();
        return;
      }

      if (events.length < options.limit) {
        events.push(normalized);
        cursor.continue();
        return;
      }

      hasMoreBefore = true;
    };
    cursorRequest.onerror = () => reject(cursorRequest.error);

    transaction.oncomplete = () =>
      resolve({
        events: [...beforeMillisecond, ...events],
        hasMoreBefore,
        meta: metaRequest.result as CachedMetaRecord | undefined,
      });
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
};

// --- Room API ---

export const loadLatestCachedRoomEvents = async (
  sessionId: string,
  roomId: string,
  limit: number
): Promise<CachedRoomEventPage> => {
  const { events, hasMoreBefore, meta } = await runScopedCursor({
    sessionId,
    roomId,
    scope: ROOM_SCOPE,
    limit,
    shouldSkip: (_record, rawEvent) => isRawLocalEchoEventId(rawEvent.event_id),
  });
  const orderedEvents = events.reverse() as CachedRoomEvent[];
  return {
    events: orderedEvents,
    hasMoreBefore,
    beforeToken: getCachedPaginationToken(meta?.beforeTokens, orderedEvents[0]?.event_id),
  };
};

/**
 * The room's cached events before `before`, oldest first. With `withBeforeMillisecond`, the page
 * also holds the events of `before`'s millisecond that sort after it, some of which are older on
 * the server and on no other page; the caller must drop those it holds.
 */
export const loadCachedRoomEventsBefore = async (
  sessionId: string,
  roomId: string,
  before: CursorAnchor | undefined,
  limit: number,
  { withBeforeMillisecond }: { withBeforeMillisecond?: boolean } = {}
): Promise<CachedRoomEventPage> => {
  if (!before) return { events: [], hasMoreBefore: false };
  const { events, hasMoreBefore, meta } = await runScopedCursor({
    sessionId,
    roomId,
    scope: ROOM_SCOPE,
    limit,
    upperBound: before,
    withBeforeMillisecond,
    shouldSkip: (_record, rawEvent) => isRawLocalEchoEventId(rawEvent.event_id),
  });
  const orderedEvents = events.reverse() as CachedRoomEvent[];
  return {
    events: orderedEvents,
    hasMoreBefore,
    beforeToken: getCachedPaginationToken(meta?.beforeTokens, orderedEvents[0]?.event_id),
  };
};

export const loadCachedRoomPaginationToken = async (
  sessionId: string,
  roomId: string,
  eventId: string | undefined
): Promise<string | null | undefined> => {
  if (!eventId) return undefined;
  const db = await openCacheStore(sessionId);
  if (!db) return undefined;

  return new Promise<string | null | undefined>((resolve, reject) => {
    const transaction = db.transaction(META_STORE, 'readonly');
    const metaStore = transaction.objectStore(META_STORE);
    const metaRequest = metaStore.get(buildMetaKey(roomId, ROOM_SCOPE));

    transaction.oncomplete = () => {
      const meta = metaRequest.result as CachedMetaRecord | undefined;
      resolve(getCachedPaginationToken(meta?.beforeTokens, eventId));
    };
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
    metaRequest.onerror = () => reject(metaRequest.error);
  });
};

export const loadCachedRoomEvent = async (
  sessionId: string,
  roomId: string,
  eventId: string
): Promise<CachedRoomEvent | undefined> => {
  if (isRawLocalEchoEventId(eventId)) return undefined;
  const db = await openCacheStore(sessionId);
  if (!db) return undefined;

  return new Promise<CachedRoomEvent | undefined>((resolve, reject) => {
    const transaction = db.transaction(EVENTS_STORE, 'readonly');
    const eventStore = transaction.objectStore(EVENTS_STORE);
    const eventRequest = eventStore.get(buildEventCacheKey(roomId, ROOM_SCOPE, eventId));

    transaction.oncomplete = () => {
      const record = eventRequest.result as CachedEventRecord | undefined;
      const normalized = record ? toRawEventInternal(record.rawEvent) : undefined;
      if (!normalized) {
        resolve(undefined);
        return;
      }
      if (isRawLocalEchoEventId(normalized.event_id) || isOtherRoomEvent(normalized, roomId)) {
        resolve(undefined);
        return;
      }
      resolve(normalized);
    };
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
    eventRequest.onerror = () => reject(eventRequest.error);
  });
};

// Don't let room-wide scans queue multiple events/meta transactions ahead of interactive work.
const backgroundMetaReads = new Map<string, Promise<void>>();
const enqueueBackgroundMetaRead = <T>(sessionId: string, run: () => Promise<T>): Promise<T> => {
  const read = (backgroundMetaReads.get(sessionId) ?? Promise.resolve()).then(run);
  const release = () => {
    if (backgroundMetaReads.get(sessionId) === tail) backgroundMetaReads.delete(sessionId);
  };
  const tail = read.then(release, release);
  backgroundMetaReads.set(sessionId, tail);
  return read;
};

export const PAGE_SIZE = 32;
const THREAD_ROOT_CURSOR_PAGE_SIZE = 8;
export const yieldMacrotask = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

/** Resolve events without knowing their thread. Duplicate scope copies use the
 * same revision/tombstone merge as normal persistence, never scope precedence. */
export const loadCachedEventsAcrossRoomScopes = async (
  sessionId: string,
  roomId: string,
  eventIds: readonly string[],
  roomScopeIds?: Set<string>
): Promise<Map<string, Partial<IEvent>>> => {
  const uniqueIds = [...new Set(eventIds)];
  const loaded = new Map<string, Partial<IEvent>>();
  if (!uniqueIds.length) return loaded;
  const db = await openCacheStore(sessionId);
  if (!db) return loaded;
  for (let offset = 0; offset < uniqueIds.length; offset += PAGE_SIZE) {
    const chunk = uniqueIds.slice(offset, offset + PAGE_SIZE);
    // eslint-disable-next-line no-await-in-loop
    await enqueueBackgroundMetaRead(sessionId, () =>
      readEventsAcrossRoomScopesChunk(db, roomId, chunk, loaded, roomScopeIds)
    );
    if (offset + PAGE_SIZE < uniqueIds.length) {
      // eslint-disable-next-line no-await-in-loop
      await yieldMacrotask();
    }
  }
  return loaded;
};

const readEventsAcrossRoomScopesChunk = (
  db: IDBDatabase,
  roomId: string,
  ids: readonly string[],
  loaded: Map<string, Partial<IEvent>>,
  roomScopeIds: Set<string> | undefined
): Promise<void> =>
  new Promise((resolve, reject) => {
    const transaction = db.transaction([EVENTS_STORE, META_STORE], 'readonly');
    const index = transaction.objectStore(EVENTS_STORE).index(EVENTS_BY_ROOM_EVENT_INDEX);
    const meta = transaction.objectStore(META_STORE);
    const requests = ids.map((id) => ({
      id,
      events: index.getAll([roomId, id]),
      root: meta.get(buildMetaKey(roomId, id)),
    }));
    transaction.oncomplete = () => {
      for (const { id, events, root } of requests) {
        let merged = (root.result as CachedMetaRecord | undefined)?.rootEvent;
        // A copy naming another room lends nothing. A root naming another room hides every copy.
        if (isOtherRoomEvent(merged, roomId)) continue;
        for (const row of events.result as CachedEventRecord[]) {
          if (isOtherRoomEvent(row.rawEvent, roomId)) continue;
          if (row.scope === ROOM_SCOPE) roomScopeIds?.add(id);
          merged = mergeRawEventRevisions(merged, row.rawEvent);
        }
        if (merged) loaded.set(id, merged);
      }
      resolve();
    };
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });

export const loadCachedEventAcrossRoomScopes = (
  sessionId: string,
  roomId: string,
  eventId: string
): Promise<Partial<IEvent> | undefined> =>
  loadCachedEventsAcrossRoomScopes(sessionId, roomId, [eventId]).then((map) => map.get(eventId));

/** Bounded durable retry scan, independent of the server history cursor. */
export const loadRoomOfflineEventBatch = async (
  sessionId: string,
  roomId: string,
  afterEventId?: string,
  limit = 200
): Promise<{
  events: Partial<IEvent>[];
  roomScopeIds: ReadonlySet<string>;
  nextEventId?: string;
}> => {
  const roomScopeIds = new Set<string>();
  const db = await openCacheStore(sessionId);
  if (!db) return { events: [], roomScopeIds };
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(EVENTS_STORE, 'readonly');
    const events = new Map<string, Partial<IEvent>>();
    const request = transaction
      .objectStore(EVENTS_STORE)
      .index(EVENTS_BY_ROOM_EVENT_INDEX)
      .openCursor(
        IDBKeyRange.bound([roomId, afterEventId ?? ''], [roomId, MAX_EVENT_ID], !!afterEventId)
      );
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve({ events: [...events.values()], roomScopeIds });
        return;
      }
      const row = cursor.value as CachedEventRecord;
      if (isOtherRoomEvent(row.rawEvent, roomId)) {
        cursor.continue();
        return;
      }
      if (!events.has(row.eventId) && events.size >= limit) {
        resolve({
          events: [...events.values()],
          roomScopeIds,
          nextEventId: [...events.keys()].at(-1),
        });
        return;
      }
      if (row.scope === ROOM_SCOPE) roomScopeIds.add(row.eventId);
      events.set(row.eventId, mergeRawEventRevisions(events.get(row.eventId), row.rawEvent));
      cursor.continue();
    };
    request.onerror = () => reject(request.error);
  });
};

export const saveRoomEventsToCacheCommitted = (
  sessionId: string,
  roomId: string,
  rawEvents: Partial<IEvent>[],
  beforeTokenForEarliest?: string | null,
  relationSnapshotMode: RelationSnapshotMode = 'partial',
  writeLease: CacheStoreWriteLease = captureCacheStoreWriteLease(sessionId, roomId),
  attachmentOwners: readonly SnapshotAttachmentOwner[] = [],
  paginationAnchorEventIds?: ReadonlySet<string>
): Promise<boolean> =>
  saveRoomChunkToCacheCommitted({
    sessionId,
    roomId,
    writeLease,
    roomSave: {
      rawEvents,
      beforeTokenForEarliest,
      relationSnapshotMode,
      attachmentOwners,
      paginationAnchorEventIds,
    },
  });

export const saveRoomEventsToCache = async (
  ...args: Parameters<typeof saveRoomEventsToCacheCommitted>
): Promise<void> => {
  await saveRoomEventsToCacheCommitted(...args);
};

/** Schedule the puts for one scope, reporting the earliest accepted pagination anchor. */
type SchedulePutsOptions = {
  eventStore: IDBObjectStore;
  embeddedStore: IDBObjectStore;
  ledger: LedgerTracker | undefined;
  roomId: string;
  scope: string;
  eventsToConsider: readonly (CachedRoomEvent | CachedThreadEvent)[];
  paginationAnchorEventIds?: ReadonlySet<string>;
  knownRedactedEventIds: ReadonlySet<string>;
  relationSnapshotMode: RelationSnapshotMode;
  probeKey: 'roomEventPuts' | 'threadEventPuts';
  attachmentOwners: readonly SnapshotAttachmentOwner[];
  onComplete: (earliestPersistedEventId: string | undefined) => void;
  onChanged?: () => void;
  onAttachmentOwner: (owner: SnapshotAttachmentOwner) => void;
};

const scheduleEventPutsWithLedger = ({
  eventStore,
  embeddedStore,
  ledger,
  roomId,
  scope,
  eventsToConsider,
  paginationAnchorEventIds,
  knownRedactedEventIds,
  relationSnapshotMode,
  probeKey,
  attachmentOwners,
  onComplete,
  onChanged,
  onAttachmentOwner,
}: SchedulePutsOptions): void => {
  const persistedAnchorIds: Array<string | undefined> = new Array(eventsToConsider.length);
  let pendingPuts = eventsToConsider.length;
  if (pendingPuts === 0) {
    onComplete(undefined);
    return;
  }
  const finishPut = (): void => {
    pendingPuts -= 1;
    if (pendingPuts !== 0) return;
    onComplete(persistedAnchorIds.find((eventId) => eventId !== undefined));
  };
  eventsToConsider.forEach((rawEvent, index) => {
    const cacheKey = buildEventCacheKey(roomId, scope, rawEvent.event_id);
    const previousRequest = eventStore.get(cacheKey);
    previousRequest.onsuccess = () => {
      const previous = previousRequest.result as CachedEventRecord | undefined;
      if (!canPersistMarkedEvent(rawEvent, previous?.rawEvent, knownRedactedEventIds)) {
        finishPut();
        return;
      }
      const eventRecord = buildMergedEventRecord(
        roomId,
        scope,
        rawEvent,
        previous,
        relationSnapshotMode
      );
      if (onChanged && JSON.stringify(previous?.rawEvent) !== JSON.stringify(eventRecord.rawEvent))
        onChanged();
      countCacheProbe(probeKey);
      if (ledger) ledger.notePut(eventRecord, previous);
      eventStore.put(eventRecord);
      listEmbeddedEvents(
        embeddedStore,
        roomId,
        EMBED_OWNER_EVENT,
        cacheKey,
        embeddedIdsOfEvent(previous?.rawEvent),
        embeddedIdsOfEvent(eventRecord.rawEvent)
      );
      const owner = getAcceptedAttachmentOwner(eventRecord.rawEvent, attachmentOwners);
      if (owner) onAttachmentOwner(owner);
      if (!paginationAnchorEventIds || paginationAnchorEventIds.has(rawEvent.event_id))
        persistedAnchorIds[index] = rawEvent.event_id;
      finishPut();
    };
  });
};

// Queue in JS, not IDB, so foreground reads can run between pages across DB reconnects.
const cacheWriteFlight = new Map<string, Promise<void>>();

const enqueueCacheWrite = <T>(sessionId: string, run: () => Promise<T>): Promise<T> => {
  const result = (cacheWriteFlight.get(sessionId) ?? Promise.resolve()).then(run);
  const flight = result.then(
    () => undefined,
    () => undefined
  );
  cacheWriteFlight.set(sessionId, flight);
  void flight.then(() => {
    if (cacheWriteFlight.get(sessionId) === flight) cacheWriteFlight.delete(sessionId);
  });
  return result;
};

type RoomDelete =
  { keys: string[]; settle: () => void } | { eventId: string; settle: (scopes: string[]) => void };
type QueuedRoomDelete = RoomDelete & { lease: CacheStoreWriteLease };
const pendingRoomDeletes = new Map<string, Map<string, QueuedRoomDelete[]>>();

// Queue one delete batch per session on enqueueCacheWrite, with one transaction per room.
const enqueueRoomDelete = (sessionId: string, roomId: string, entry: RoomDelete): void => {
  let rooms = pendingRoomDeletes.get(sessionId);
  if (!rooms) {
    const pending = new Map<string, QueuedRoomDelete[]>();
    pendingRoomDeletes.set(sessionId, pending);
    void enqueueCacheWrite(sessionId, async () => {
      // Reserve the write slot now, but let same-turn deletes join before sealing the batch.
      await Promise.resolve();
      pendingRoomDeletes.delete(sessionId);
      await drainRoomDeletes(sessionId, pending);
    });
    rooms = pending;
  }
  const entries = rooms.get(roomId) ?? [];
  entries.push({ ...entry, lease: captureCacheStoreWriteLease(sessionId, roomId) });
  rooms.set(roomId, entries);
};

const settleRoomDelete = (entry: QueuedRoomDelete, scopes?: Map<string, Set<string>>): void => {
  if ('eventId' in entry) entry.settle(Array.from(scopes?.get(entry.eventId) ?? []));
  else entry.settle();
};

const liveRoomDeletes = (entries: QueuedRoomDelete[]) =>
  entries.filter((entry) => {
    if (isCacheStoreWriteLeaseCurrent(entry.lease)) return true;
    settleRoomDelete(entry);
    return false;
  });

const drainRoomDeletes = async (sessionId: string, rooms: Map<string, QueuedRoomDelete[]>) => {
  for (const [roomId, entries] of rooms) {
    let live = liveRoomDeletes(entries);
    if (!live.length) continue;
    let scopes: Map<string, Set<string>> | undefined;
    try {
      // Deletes still shrink the store if the cache health gate blocks saves.
      // eslint-disable-next-line no-await-in-loop
      const db = await openCacheStore(sessionId);
      live = liveRoomDeletes(live);
      if (db && live.length) {
        const scopedKeys = new Set<string>();
        const eventIds = new Set<string>();
        for (const entry of live) {
          if ('eventId' in entry) eventIds.add(entry.eventId);
          else entry.keys.forEach((key) => scopedKeys.add(key));
        }
        // eslint-disable-next-line no-await-in-loop
        scopes = await runRoomDeleteBatchTxn(db, roomId, scopedKeys, Array.from(eventIds));
      }
    } catch {
      // Best-effort redaction cleanup: settle waiters and keep draining other rooms.
    }
    live.forEach((entry) => settleRoomDelete(entry, scopes));
  }
};

const runRoomDeleteBatchTxn = (
  db: IDBDatabase,
  roomId: string,
  scopedKeys: Set<string>,
  byEventIds: string[]
): Promise<Map<string, Set<string>>> =>
  new Promise((resolve, reject) => {
    const transaction = db.transaction([EVENTS_STORE, ROOM_LEDGER_STORE], 'readwrite');
    const eventStore = transaction.objectStore(EVENTS_STORE);
    const ledgerStore = transaction.objectStore(ROOM_LEDGER_STORE);
    const ledger = createLedgerTracker(roomId);
    const scopesByEventId = new Map<string, Set<string>>();
    const deleteScopedKeys = () => {
      let pendingReads = scopedKeys.size;
      if (!pendingReads) {
        ledger.finalize(ledgerStore);
        return;
      }
      countCacheProbe('eventDeletes', scopedKeys.size);
      scopedKeys.forEach((key) => {
        const request = eventStore.get(key);
        request.onsuccess = () => {
          const previous = request.result as CachedEventRecord | undefined;
          if (previous) {
            ledger.noteDelete(previous);
            eventStore.delete(key);
          }
          if (--pendingReads === 0) ledger.finalize(ledgerStore);
        };
      });
    };
    ledger.readBaseline(ledgerStore, eventStore, () => {
      // Find thread scopes before scoped deletes can remove their attribution evidence.
      let pendingCursors = byEventIds.length;
      if (!pendingCursors) deleteScopedKeys();
      byEventIds.forEach((eventId) => {
        const scopes = new Set<string>();
        scopesByEventId.set(eventId, scopes);
        const request = eventStore
          .index(EVENTS_BY_ROOM_EVENT_INDEX)
          .openCursor(IDBKeyRange.only([roomId, eventId]));
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) {
            if (--pendingCursors === 0) deleteScopedKeys();
            return;
          }
          const record = cursor.value as CachedEventRecord;
          if (record.scope !== ROOM_SCOPE) {
            scopes.add(record.scope);
            scopedKeys.delete(record.cacheKey);
            countCacheProbe('eventDeletes');
            ledger.noteDelete(record);
            cursor.delete();
          }
          cursor.continue();
        };
      });
    });
    transaction.oncomplete = () => resolve(scopesByEventId);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });

const deleteScopedEventsFromCache = (
  sessionId: string,
  roomId: string,
  scope: string,
  eventIds: string[]
): Promise<void> => {
  if (eventIds.length === 0) return Promise.resolve();
  const keys = eventIds.map((id) => buildEventCacheKey(roomId, scope, id));
  return new Promise((settle) => enqueueRoomDelete(sessionId, roomId, { keys, settle }));
};

export const deleteRoomEventsFromCache = (
  sessionId: string,
  roomId: string,
  eventIds: string[]
): Promise<void> => deleteScopedEventsFromCache(sessionId, roomId, ROOM_SCOPE, eventIds);

// --- Thread API ---

export type CachedThreadRoot = {
  rootEvent: Partial<IEvent>;
  latestReply?: Partial<IEvent>;
};

const inFlightThreadRootReads = new Map<string, Promise<CachedThreadRoot[]>>();

export const resetThreadRootReadsForTesting = (): void => inFlightThreadRootReads.clear();

const readThreadRootCopies = (
  events: IDBObjectStore,
  roomId: string,
  scope: string,
  meta: CachedMetaRecord | undefined,
  onRoot: (entry: CachedThreadRoot) => void
): void => {
  if (
    meta &&
    (meta.roomId !== roomId || meta.scope !== scope || isOtherRoomEvent(meta.rootEvent, roomId))
  )
    return;
  // A downloaded reply can precede its root, which may exist only in room scope.
  const copies = events.index(EVENTS_BY_ROOM_EVENT_INDEX).getAll([roomId, scope]);
  copies.onsuccess = () => {
    let root = meta?.rootEvent;
    (copies.result as CachedEventRecord[]).forEach((row) => {
      if (!isOtherRoomEvent(row.rawEvent, roomId))
        root = mergeRawEventRevisions(root, row.rawEvent);
    });
    if (root?.event_id === scope) onRoot({ rootEvent: root });
  };
};

const readNewestRootReplies = (
  events: IDBObjectStore,
  roomId: string,
  scope: string,
  entry: CachedThreadRoot,
  summarizedOnly = false
): void => {
  const { rootEvent } = entry;
  const summaryLatest = getSummaryLatestEvent(rootEvent);
  if (summarizedOnly && !summaryLatest) return;
  const newerReplies: Partial<IEvent>[] = [];
  const latest = events
    .index(EVENTS_BY_SCOPE_TS_INDEX)
    .openCursor(
      IDBKeyRange.bound([roomId, scope, 0, ''], [roomId, scope, MAX_EVENT_TS, MAX_EVENT_ID]),
      'prev'
    );
  latest.onsuccess = () => {
    const cursor = latest.result;
    const event = (cursor?.value as CachedEventRecord | undefined)?.rawEvent;
    if (cursor && isOtherRoomEvent(event, roomId)) {
      cursor.continue();
      return;
    }
    if (!cursor || !event || (summaryLatest && isOlderThanSummary(event, summaryLatest))) {
      if (summaryLatest) entry.rootEvent = withNewestCachedReplies(rootEvent, newerReplies);
      return;
    }
    // A plain root needs actual thread reply evidence, not standalone edits or reactions.
    const relation = event.content?.['m.relates_to'];
    if (relation?.rel_type === 'm.thread' && relation.event_id === scope) {
      if (!summaryLatest) {
        entry.latestReply = event;
        return;
      }
      newerReplies.push(event);
      if (event.event_id === summaryLatest.event_id) {
        entry.rootEvent = withNewestCachedReplies(rootEvent, newerReplies);
        return;
      }
    }
    cursor.continue();
  };
};

const readThreadRootPage = (
  db: IDBDatabase,
  read: (metas: IDBObjectStore, events: IDBObjectStore) => void
): Promise<void> =>
  new Promise((resolve, reject) => {
    const tx = db.transaction([EVENTS_STORE, META_STORE], 'readonly');
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    read(tx.objectStore(META_STORE), tx.objectStore(EVENTS_STORE));
  });

const readRoomThreadRoots = async (
  sessionId: string,
  roomId: string
): Promise<CachedThreadRoot[]> => {
  const db = await openCacheStore(sessionId);
  if (!db) return [];
  const roots: CachedThreadRoot[] = [];
  const upper = buildMetaKey(roomId, '%');
  let range = IDBKeyRange.bound(buildMetaKey(roomId, '$'), upper, false, true);
  for (;;) {
    let lastKey: string | undefined;
    // eslint-disable-next-line no-await-in-loop
    await enqueueBackgroundMetaRead(sessionId, () =>
      readThreadRootPage(db, (metas, events) => {
        const page = metas.getAll(range, THREAD_ROOT_CURSOR_PAGE_SIZE);
        page.onsuccess = () => {
          const rows = page.result as CachedMetaRecord[];
          rows.forEach((meta) => {
            // Older rows may carry scopes of any type.
            if (typeof meta.scope !== 'string' || !meta.scope.startsWith('$')) return;
            readThreadRootCopies(events, roomId, meta.scope, meta, (entry) => {
              roots.push(entry);
              readNewestRootReplies(events, roomId, meta.scope, entry);
            });
          });
          if (rows.length === THREAD_ROOT_CURSOR_PAGE_SIZE) lastKey = rows.at(-1)?.metaKey;
        };
      })
    );
    if (!lastKey) return roots;
    range = IDBKeyRange.bound(lastKey, upper, true, true);
    // eslint-disable-next-line no-await-in-loop
    await yieldMacrotask();
  }
};

/** Enumerate known threads without walking the room's message history. */
export const loadCachedThreadRootsForRoom = (
  sessionId: string,
  roomId: string
): Promise<CachedThreadRoot[]> => {
  const key = JSON.stringify([sessionId, roomId]);
  const running = inFlightThreadRootReads.get(key);
  if (running) return running;
  const read = readRoomThreadRoots(sessionId, roomId).finally(() => {
    if (inFlightThreadRootReads.get(key) === read) inFlightThreadRootReads.delete(key);
  });
  inFlightThreadRootReads.set(key, read);
  return read;
};

/** Read just the requested roots, reconciling bundled summaries with newer cached replies. */
export const loadCachedThreadRootsByIds = async (
  sessionId: string,
  roomId: string,
  threadIds: readonly string[]
): Promise<CachedThreadRoot[]> => {
  const ids = [...new Set(threadIds.filter((id) => id.startsWith('$')))];
  if (ids.length === 0) return [];
  const db = await openCacheStore(sessionId);
  if (!db) return [];
  const roots: CachedThreadRoot[] = [];
  for (let offset = 0; offset < ids.length; offset += THREAD_ROOT_CURSOR_PAGE_SIZE) {
    const chunk = ids.slice(offset, offset + THREAD_ROOT_CURSOR_PAGE_SIZE);
    // eslint-disable-next-line no-await-in-loop
    await enqueueBackgroundMetaRead(sessionId, () =>
      readThreadRootPage(db, (metas, events) => {
        chunk.forEach((id) => {
          const meta = metas.get(buildMetaKey(roomId, id));
          meta.onsuccess = () => {
            readThreadRootCopies(
              events,
              roomId,
              id,
              meta.result as CachedMetaRecord | undefined,
              (entry) => {
                roots.push(entry);
                readNewestRootReplies(events, roomId, id, entry, true);
              }
            );
          };
        });
      })
    );
    if (offset + THREAD_ROOT_CURSOR_PAGE_SIZE < ids.length) {
      // eslint-disable-next-line no-await-in-loop
      await yieldMacrotask();
    }
  }
  return roots;
};

/**
 * Assemble a CachedThreadEventPage from a meta row + ordered replies.
 * Passing `undefined` for `meta` produces a "no cached state" page
 * (snapshot flags false, no beforeToken) — used both when the cache is
 * empty AND for the batch loader's early-return shape so every returned
 * page carries the same field set.
 */
const buildThreadEventPage = (
  meta: CachedMetaRecord | undefined,
  orderedEvents: CachedThreadEvent[],
  hasMoreBefore: boolean,
  roomId: string
): CachedThreadEventPage =>
  isOtherRoomEvent(meta?.rootEvent, roomId)
    ? buildThreadEventPage(undefined, [], false, roomId)
    : {
        rootEvent: meta?.rootEvent,
        events: orderedEvents,
        hasMoreBefore,
        beforeToken: getCachedPaginationToken(meta?.beforeTokens, orderedEvents[0]?.event_id),
        expectedReplyCount: normalizeExpectedReplyCount(meta?.expectedReplyCount),
        snapshotComplete: meta?.snapshotComplete === true,
        relationSnapshotComplete: meta?.relationSnapshotComplete === true,
        tailLoaded: meta?.tailLoaded === true,
      };

export const loadLatestCachedThreadEvents = async (
  sessionId: string,
  roomId: string,
  threadId: string,
  limit: number
): Promise<CachedThreadEventPage> => {
  const { events, hasMoreBefore, meta } = await runScopedCursor({
    sessionId,
    roomId,
    scope: threadId,
    limit,
    shouldSkip: (record) => record.eventId === threadId,
  });
  return buildThreadEventPage(meta, events.reverse(), hasMoreBefore, roomId);
};

/** Read bounded chunks of thread tails, releasing IndexedDB between transactions. */
export const loadLatestCachedThreadEventsBatch = async (
  sessionId: string,
  roomId: string,
  threadIds: readonly string[],
  limit: number
): Promise<Map<string, CachedThreadEventPage>> => {
  const uniqueThreadIds = Array.from(new Set(threadIds));
  const pages = new Map<string, CachedThreadEventPage>();
  if (uniqueThreadIds.length === 0) return pages;
  const db = await openCacheStore(sessionId);
  if (!db || limit <= 0) {
    uniqueThreadIds.forEach((threadId) => {
      pages.set(threadId, buildThreadEventPage(undefined, [], false, roomId));
    });
    return pages;
  }

  const chunkSize = Math.max(1, Math.min(4, Math.floor(128 / Math.max(1, limit))));
  for (let offset = 0; offset < uniqueThreadIds.length; offset += chunkSize) {
    const chunk = uniqueThreadIds.slice(offset, offset + chunkSize);
    // eslint-disable-next-line no-await-in-loop
    await enqueueBackgroundMetaRead(sessionId, () =>
      runLatestCachedThreadEventsChunk(db, roomId, chunk, limit, pages)
    );
    if (offset + chunkSize < uniqueThreadIds.length) {
      // eslint-disable-next-line no-await-in-loop
      await yieldMacrotask();
    }
  }
  return pages;
};

const runLatestCachedThreadEventsChunk = async (
  db: IDBDatabase,
  roomId: string,
  threadIds: readonly string[],
  limit: number,
  pages: Map<string, CachedThreadEventPage>
): Promise<void> => {
  const collect: (() => void)[] = [];
  await readThreadRootPage(db, (metaStore, eventsStore) => {
    const eventIndex = eventsStore.index(EVENTS_BY_SCOPE_TS_INDEX);
    threadIds.forEach((threadId) => {
      const events: CachedThreadEvent[] = [];
      let hasMoreBefore = false;
      const range = IDBKeyRange.bound(
        [roomId, threadId, 0, ''],
        [roomId, threadId, MAX_EVENT_TS, MAX_EVENT_ID]
      );
      const cursorRequest = eventIndex.openCursor(range, 'prev');
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) return;
        const record = cursor.value as CachedEventRecord;
        const normalized = toRawEventInternal(record.rawEvent);
        if (!normalized || record.eventId === threadId || isOtherRoomEvent(normalized, roomId)) {
          cursor.continue();
          return;
        }
        if (events.length < limit) {
          events.push(normalized);
          cursor.continue();
          return;
        }
        hasMoreBefore = true;
      };
      const metaRequest = metaStore.get(buildMetaKey(roomId, threadId));
      collect.push(() => {
        const meta = metaRequest.result as CachedMetaRecord | undefined;
        pages.set(threadId, buildThreadEventPage(meta, events.reverse(), hasMoreBefore, roomId));
      });
    });
  });
  collect.forEach((finish) => finish());
};

/**
 * The thread's cached replies before `before`, oldest first. With `withBeforeMillisecond`, the page
 * also holds the replies of `before`'s millisecond that sort after it, as
 * `loadCachedRoomEventsBefore` does; the caller must drop those it holds.
 */
export const loadCachedThreadEventsBefore = async (
  sessionId: string,
  roomId: string,
  threadId: string,
  before: CursorAnchor | undefined,
  limit: number,
  { withBeforeMillisecond }: { withBeforeMillisecond?: boolean } = {}
): Promise<CachedThreadEventPage> => {
  if (!before) return buildThreadEventPage(undefined, [], false, roomId);
  const { events, hasMoreBefore, meta } = await runScopedCursor({
    sessionId,
    roomId,
    scope: threadId,
    limit,
    upperBound: before,
    withBeforeMillisecond,
    shouldSkip: (record) => record.eventId === threadId,
  });
  return buildThreadEventPage(meta, events.reverse(), hasMoreBefore, roomId);
};

export const loadCachedThreadEvent = async (
  sessionId: string,
  roomId: string,
  threadId: string,
  eventId: string
): Promise<CachedThreadEvent | undefined> => {
  const db = await openCacheStore(sessionId);
  if (!db) return undefined;

  return new Promise<CachedThreadEvent | undefined>((resolve, reject) => {
    const transaction = db.transaction([EVENTS_STORE, META_STORE], 'readonly');
    const eventStore = transaction.objectStore(EVENTS_STORE);
    const metaStore = transaction.objectStore(META_STORE);
    const eventRequest = eventStore.get(buildEventCacheKey(roomId, threadId, eventId));
    // The thread's meta row: its root, and the room the thread is.
    const metaRequest = metaStore.get(buildMetaKey(roomId, threadId));

    transaction.oncomplete = () => {
      const record = eventRequest.result as CachedEventRecord | undefined;
      const meta = metaRequest.result as CachedMetaRecord | undefined;
      // A copy that names another room is skipped; the root then comes from the meta row.
      const own =
        record && !isOtherRoomEvent(record.rawEvent, roomId) ? record.rawEvent : undefined;
      const raw = own ?? (eventId === threadId ? meta?.rootEvent : undefined);
      resolve(isOtherRoomEvent(meta?.rootEvent, roomId) ? undefined : toRawEventInternal(raw));
    };
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
    eventRequest.onerror = () => reject(eventRequest.error);
    metaRequest.onerror = () => reject(metaRequest.error);
  });
};

type ScopeSave = {
  rawEvents: Partial<IEvent>[];
  beforeTokenForEarliest?: string | null;
  relationSnapshotMode?: RelationSnapshotMode;
  attachmentOwners?: readonly SnapshotAttachmentOwner[];
};

type RoomSave = ScopeSave & {
  /** When supplied, only events from the fetched page can carry its cursor. */
  paginationAnchorEventIds?: ReadonlySet<string>;
};

type ThreadSave = ScopeSave & {
  threadId: string;
  rootEvent?: Partial<IEvent>;
  tailLoaded?: boolean;
  snapshotComplete?: boolean;
  expectedReplyCount?: number;
  relationSnapshotComplete?: boolean;
};

type LeasedThreadSave = ThreadSave & { writeLease: CacheStoreWriteLease };
type QueuedThreadSave = LeasedThreadSave & { settle: (committed: boolean) => void };
type PreparedRoomSave = RoomSave & { normalizedEvents: CachedRoomEvent[] };
type PreparedThreadSave = LeasedThreadSave & { normalizedEvents: CachedThreadEvent[] };
type ChunkProgress = {
  skipEvictionCheck?: boolean;
  writeLease: CacheStoreWriteLease;
  offlineProgressPatch?: RoomOfflineProgressPatch;
};

const pendingThreadSaves = new Map<string, Map<string, QueuedThreadSave[]>>();

const hasCurrentLease = ({ writeLease }: ChunkProgress) =>
  isCacheStoreWriteLeaseCurrent(writeLease);
const saveCacheScopes = async (
  sessionId: string,
  roomId: string,
  roomSave: RoomSave | undefined,
  threadSaves: readonly LeasedThreadSave[],
  chunk?: ChunkProgress
): Promise<boolean> => {
  const current = () => (chunk ? hasCurrentLease(chunk) : threadSaves.some(hasCurrentLease));
  const writable = () => isCacheWritable() && current();
  if (!writable()) return false;
  try {
    const db = await openCacheStore(sessionId);
    if (!db || !writable()) return false;
    const inRoom = (raw: Partial<IEvent>) => !isOtherRoomEvent(raw, roomId);
    const roomEvents = roomSave?.rawEvents.filter(inRoom) ?? [];
    const normalizedEvents = normalizeCachedRoomEvents(roomEvents);
    const room =
      roomSave && normalizedEvents.length ? { ...roomSave, normalizedEvents } : undefined;
    const threads = threadSaves.filter(hasCurrentLease).map((save): PreparedThreadSave => {
      const rawEvents = save.rawEvents.filter(inRoom);
      return {
        ...save,
        rawEvents,
        rootEvent: isOtherRoomEvent(save.rootEvent, roomId) ? undefined : save.rootEvent,
        normalizedEvents: filterPageableCachedThreadEvents(
          normalizeCachedThreadEvents(rawEvents),
          save.threadId
        ),
      };
    });
    const evidence = () => [
      ...roomEvents,
      ...threads
        .filter(hasCurrentLease)
        .flatMap(({ rawEvents, rootEvent }) => (rootEvent ? [...rawEvents, rootEvent] : rawEvents)),
    ];
    const redacted = collectExplicitRedactedEventIds(evidence());
    if (redacted.size) {
      const unmarked = await collectRedactedIdsWithoutMarker(db, roomId, redacted);
      if (!writable()) return false;
      const liveEvidence = evidence();
      const scrub = new Set(
        [...collectExplicitRedactedEventIds(liveEvidence)].filter((id) => unmarked.has(id))
      );
      if (scrub.size)
        await runScrubRedactedRelationsTxn(
          db,
          roomId,
          scrub,
          collectRedactedTombstones(liveEvidence)
        );
    }
    if (!writable()) return false;
    const writes = threads.filter((entry) => entry.normalizedEvents.length || entry.rootEvent);
    if (!room && !writes.some(hasCurrentLease) && !chunk?.offlineProgressPatch) return true;
    const owners = [
      ...(room?.attachmentOwners ?? []),
      ...writes.flatMap((save) => save.attachmentOwners ?? []),
    ];
    const changed = await withAttachmentWriteScope(db, roomId, owners, (scope) => {
      if (!writable()) return Promise.resolve(undefined);
      const ready = writes.filter(hasCurrentLease);
      return room || ready.length || chunk?.offlineProgressPatch
        ? runSaveRoomAndThreadBatchTxn(db, roomId, room, ready, scope, chunk)
        : Promise.resolve([]);
    });
    if (!changed) return false;
    for (const threadId of changed) {
      if (writes.some((save) => save.threadId === threadId && hasCurrentLease(save)))
        notifyThreadCacheChanged(sessionId, roomId, threadId);
    }
    if (!chunk?.skipEvictionCheck) maybeScheduleEvictionCheck(sessionId);
    return current();
  } catch (error) {
    if (current())
      reportCacheWriteError(chunk ? 'roomEventCache.save' : 'threadEventCache.save', error);
    return false;
  }
};

export const saveRoomChunkToCacheCommitted = async ({
  sessionId,
  roomId,
  roomSave,
  threadSaves = [],
  writeLease,
  offlineProgressPatch,
  skipEvictionCheck,
}: ChunkProgress & {
  sessionId: string;
  roomId: string;
  roomSave?: RoomSave;
  threadSaves?: readonly ThreadSave[];
}): Promise<boolean> => {
  const entries = threadSaves.map((entry) => ({ ...entry, writeLease }));
  while (isCacheWritable() && isCacheStoreWriteLeaseCurrent(writeLease)) {
    // Do not hold the session's write slot while this room's gap marker is pending.
    await whenRoomCacheGapsSaved(sessionId, roomId);
    const committed = await enqueueCacheWrite(sessionId, async () => {
      if (hasUnsavedRoomCacheGap(sessionId, roomId)) return undefined;
      return saveCacheScopes(sessionId, roomId, roomSave, entries, {
        writeLease,
        offlineProgressPatch,
        skipEvictionCheck,
      });
    });
    if (committed !== undefined) return committed;
  }
  return false;
};

const drainThreadSaves = async (sessionId: string, rooms: Map<string, QueuedThreadSave[]>) => {
  for (const [roomId, entries] of rooms) {
    const committed = await saveCacheScopes(sessionId, roomId, undefined, entries);
    entries.forEach((entry) => entry.settle(committed && hasCurrentLease(entry)));
  }
};

export const saveThreadEventsToCacheCommitted = async (
  sessionId: string,
  roomId: string,
  threadId: string,
  eventsOfAnyRoom: Partial<IEvent>[],
  rootOfAnyRoom?: Partial<IEvent>,
  beforeTokenForEarliest?: string | null,
  tailLoaded?: boolean,
  snapshotComplete?: boolean,
  expectedReplyCount?: number,
  relationSnapshotComplete?: boolean,
  relationSnapshotMode: RelationSnapshotMode = 'partial',
  writeLease: CacheStoreWriteLease = captureCacheStoreWriteLease(sessionId, roomId),
  attachmentOwners: readonly SnapshotAttachmentOwner[] = []
): Promise<boolean> => {
  if (!isCacheWritable() || !isCacheStoreWriteLeaseCurrent(writeLease)) return false;
  return new Promise((settle) => {
    let rooms = pendingThreadSaves.get(sessionId);
    if (!rooms) {
      const pending = new Map<string, QueuedThreadSave[]>();
      pendingThreadSaves.set(sessionId, pending);
      queueMicrotask(() => {
        // Seal the same-turn batch even while IDB is busy. Slow storage must not turn
        // several network pages into one long transaction that blocks the next reader.
        pendingThreadSaves.delete(sessionId);
        void enqueueCacheWrite(sessionId, () => drainThreadSaves(sessionId, pending));
      });
      rooms = pending;
    }
    const entries = rooms.get(roomId) ?? [];
    entries.push({
      threadId,
      rawEvents: eventsOfAnyRoom,
      rootEvent: rootOfAnyRoom,
      beforeTokenForEarliest,
      tailLoaded,
      snapshotComplete,
      expectedReplyCount,
      relationSnapshotComplete,
      relationSnapshotMode,
      writeLease,
      attachmentOwners,
      settle,
    });
    rooms.set(roomId, entries);
  });
};

export const saveThreadEventsToCache = async (
  ...args: Parameters<typeof saveThreadEventsToCacheCommitted>
): Promise<void> => {
  await saveThreadEventsToCacheCommitted(...args);
};

const runSaveRoomAndThreadBatchTxn = (
  db: IDBDatabase,
  roomId: string,
  roomSave: PreparedRoomSave | undefined,
  threadSaves: readonly PreparedThreadSave[],
  attachmentScope: AttachmentWriteScope,
  chunk?: ChunkProgress
): Promise<string[]> =>
  new Promise((resolve, reject) => {
    type Save = PreparedRoomSave | PreparedThreadSave;
    const entries: readonly Save[] = roomSave ? [roomSave, ...threadSaves] : threadSaves;
    const byScope = new Map<string, Save[]>();
    for (const entry of entries) {
      const scope = 'threadId' in entry ? entry.threadId : ROOM_SCOPE;
      const saves = byScope.get(scope) ?? [];
      saves.push(entry);
      byScope.set(scope, saves);
    }
    const hasEvents = entries.some(({ normalizedEvents }) => normalizedEvents.length > 0);
    const transaction = openCacheWriteTransaction(
      db,
      [
        EVENTS_STORE,
        META_STORE,
        EMBEDDED_EVENTS_STORE,
        ...attachmentScope.stores,
        ...(hasEvents ? [ROOM_LEDGER_STORE] : []),
      ],
      chunk ? 'save_room_events' : 'save_thread_events'
    );
    const eventStore = transaction.objectStore(EVENTS_STORE);
    const embeddedStore = transaction.objectStore(EMBEDDED_EVENTS_STORE);
    const metaStore = transaction.objectStore(META_STORE);
    const ledgerStore = hasEvents ? transaction.objectStore(ROOM_LEDGER_STORE) : undefined;
    const ledger = hasEvents ? createLedgerTracker(roomId) : undefined;
    const acceptedOwners = new Map<Save, SnapshotAttachmentOwner[]>();
    const changed = new Set<string>();
    const fail = () => {
      /* Request errors abort the transaction; wait for onabort. */
    };
    const evidence = entries.flatMap((entry) =>
      'threadId' in entry && entry.rootEvent
        ? [...entry.normalizedEvents, entry.rootEvent]
        : entry.normalizedEvents
    );

    const scheduleEntry = (
      entry: Save,
      knownRedactedEventIds: ReadonlySet<string>,
      done: () => void
    ) => {
      const { normalizedEvents, beforeTokenForEarliest, relationSnapshotMode = 'partial' } = entry;
      const thread = 'threadId' in entry ? entry : undefined;
      const scope = thread?.threadId ?? ROOM_SCOPE;
      const attachmentOwners = attachmentScope.stores.length ? (entry.attachmentOwners ?? []) : [];
      const acceptOwner = (owner: SnapshotAttachmentOwner) => {
        const owners = acceptedOwners.get(entry) ?? [];
        owners.push(owner);
        acceptedOwners.set(entry, owners);
      };
      const metaKey = buildMetaKey(roomId, scope);
      const {
        rootEvent,
        expectedReplyCount,
        snapshotComplete,
        relationSnapshotComplete,
        tailLoaded,
      } = thread ?? {};
      const normalizedExpectedReplyCount = normalizeExpectedReplyCount(expectedReplyCount);
      const incomingRootEvent = rootEvent
        ? stripKnownRedactedRelations([rootEvent], knownRedactedEventIds)[0]
        : undefined;
      const scheduleMetaPut = (earliestPersistedEventId: string | undefined): void => {
        // Room metadata tracks pagination only; thread metadata also holds root snapshot state.
        if (!thread && (beforeTokenForEarliest === undefined || !earliestPersistedEventId)) {
          done();
          return;
        }
        const metaRequest = metaStore.get(metaKey);
        metaRequest.onsuccess = () => {
          const currentMeta = metaRequest.result as CachedMetaRecord | undefined;
          const beforeTokens = mergeCachedPaginationTokens(
            currentMeta?.beforeTokens,
            earliestPersistedEventId,
            beforeTokenForEarliest
          );
          if (!thread) {
            // Keep the durable gap marker until the gap filler explicitly clears it.
            metaStore.put({
              ...currentMeta,
              metaKey,
              roomId,
              scope,
              beforeTokens,
              updatedAt: Date.now(),
            } satisfies CachedMetaRecord);
            done();
            return;
          }
          const cacheableRootEvent =
            incomingRootEvent &&
            !isRawLocalEchoEventPublic(incomingRootEvent) &&
            canPersistMarkedEvent(incomingRootEvent, currentMeta?.rootEvent, knownRedactedEventIds)
              ? incomingRootEvent
              : undefined;
          const nextMeta: CachedMetaRecord = {
            metaKey,
            roomId,
            scope,
            beforeTokens,
            rootEvent: cacheableRootEvent
              ? mergeRawEventRevisions(
                  currentMeta?.rootEvent,
                  cacheableRootEvent,
                  relationSnapshotMode
                )
              : currentMeta?.rootEvent,
            expectedReplyCount: mergeThreadExpectedReplyCount(
              currentMeta?.expectedReplyCount,
              normalizedExpectedReplyCount,
              snapshotComplete
            ),
            snapshotComplete: mergeThreadCacheFlag(currentMeta?.snapshotComplete, snapshotComplete),
            relationSnapshotComplete: mergeThreadCacheFlag(
              currentMeta?.relationSnapshotComplete,
              relationSnapshotComplete
            ),
            tailLoaded: mergeThreadCacheFlag(currentMeta?.tailLoaded, tailLoaded),
            threadReconcileContinuation: currentMeta?.threadReconcileContinuation,
            updatedAt: Date.now(),
            lastOpenedTs: currentMeta?.lastOpenedTs,
          };
          metaStore.put(nextMeta);
          listEmbeddedEvents(
            embeddedStore,
            roomId,
            EMBED_OWNER_META,
            metaKey,
            embeddedIdsOfRoot(currentMeta?.rootEvent),
            embeddedIdsOfRoot(nextMeta.rootEvent)
          );
          const owner =
            nextMeta.rootEvent && getAcceptedAttachmentOwner(nextMeta.rootEvent, attachmentOwners);
          if (owner) acceptOwner(owner);
          done();
        };
      };

      countCacheProbe(thread ? 'threadSaveCalls' : 'roomSaveCalls');
      if (thread || beforeTokenForEarliest !== undefined)
        countCacheProbe(thread ? 'threadMetaPuts' : 'roomMetaPuts');
      scheduleEventPutsWithLedger({
        eventStore,
        embeddedStore,
        attachmentOwners,
        onAttachmentOwner: acceptOwner,
        ledger,
        roomId,
        scope,
        eventsToConsider: stripKnownRedactedRelations(normalizedEvents, knownRedactedEventIds),
        paginationAnchorEventIds: thread ? undefined : roomSave?.paginationAnchorEventIds,
        knownRedactedEventIds,
        relationSnapshotMode,
        probeKey: thread ? 'threadEventPuts' : 'roomEventPuts',
        onComplete: scheduleMetaPut,
        onChanged: thread ? () => changed.add(scope) : undefined,
      });
    };
    const finish = () => {
      if (ledger && ledgerStore) ledger.finalize(ledgerStore);
      // A root may also be a reply. Reconcile owners in entry order, not IDB callback order.
      const pendingOwners = new Map<string, Promise<void>>();
      entries.forEach((save) =>
        acceptedOwners
          .get(save)
          ?.forEach((owner) => writeAttachmentOwner(transaction, owner, pendingOwners))
      );
      if (chunk?.offlineProgressPatch) {
        const { offlineProgressPatch, writeLease } = chunk;
        const metaKey = buildMetaKey(roomId, OFFLINE_SCOPE);
        const request = metaStore.get(metaKey);
        request.onsuccess = () => {
          if (!isCacheStoreWriteLeaseCurrent(writeLease)) {
            abortTransaction(transaction);
            return;
          }
          const existing = request.result as CachedMetaRecord | undefined;
          const { offline, changed } = applyRoomOfflineProgressPatch(
            existing?.offline,
            offlineProgressPatch
          );
          if (changed)
            metaStore.put({
              metaKey,
              roomId,
              scope: OFFLINE_SCOPE,
              offline,
              updatedAt: Date.now(),
            } satisfies CachedMetaRecord);
        };
      }
    };
    attachmentScope.schedule(transaction, () => {
      loadKnownRedactedRelationEventIds(
        metaStore,
        roomId,
        collectRedactionMarkerCandidateIds(evidence),
        new Set(),
        (knownRedactedEventIds) => {
          const schedule = () => {
            let pending = byScope.size;
            if (!pending) finish();
            // Independent scopes run in parallel; replay writes to the same scope in arrival order.
            byScope.forEach((saves) => {
              const next = (index: number): void => {
                const entry = saves[index];
                if (entry) scheduleEntry(entry, knownRedactedEventIds, () => next(index + 1));
                else if (--pending === 0) finish();
              };
              next(0);
            });
          };
          if (ledger && ledgerStore) ledger.readBaseline(ledgerStore, eventStore, schedule);
          else schedule();
        },
        fail
      );
    });
    transaction.oncomplete = () => resolve([...changed]);
    transaction.onabort = () =>
      reject(transaction.error ?? new DOMException('Cache write aborted', 'AbortError'));
  });

/** Best-effort compatibility API used by fire-and-forget cleanup paths. */
export const deleteThreadEventsFromCache = (
  sessionId: string,
  roomId: string,
  threadId: string,
  eventIds: string[]
): Promise<void> => deleteScopedEventsFromCache(sessionId, roomId, threadId, eventIds);

type OpenStamp = { roomId: string; scope: string; openedTs: number; lease: CacheStoreWriteLease };
const pendingOpenStamps = new Map<
  string,
  { entries: Map<string, OpenStamp>; committed: Promise<void> }
>();

const drainOpenStamps = async (sessionId: string, entries: Map<string, OpenStamp>) => {
  const isCurrent = ([, { lease }]: [string, OpenStamp]) => isCacheStoreWriteLeaseCurrent(lease);
  const queued = [...entries].filter(isCurrent);
  if (!queued.length) return; // A queued stamp must not reopen a deleted account's cache.
  const db = await openCacheStore(sessionId);
  const live = queued.filter(isCurrent);
  if (!db || !live.length) return;

  await new Promise<void>((resolve, reject) => {
    const transaction = openCacheWriteTransaction(db, META_STORE, 'note_scopes_opened');
    const metaStore = transaction.objectStore(META_STORE);
    const now = Date.now();
    for (const [metaKey, { roomId, scope, openedTs }] of live) {
      const getRequest = metaStore.get(metaKey);
      getRequest.onsuccess = () => {
        const currentMeta = getRequest.result as CachedMetaRecord | undefined;
        metaStore.put({
          ...(currentMeta ?? { metaKey, roomId, scope }),
          lastOpenedTs: Math.max(currentMeta?.lastOpenedTs ?? 0, openedTs),
          updatedAt: now,
        } satisfies CachedMetaRecord);
      };
    }
    transaction.oncomplete = () => resolve();
    // Request errors abort the transaction. Keep the write slot until that abort ends.
    transaction.onabort = () => reject(transaction.error);
  });
};

/** Coalesce queued stamps, then seal the batch before opening its transaction. */
const noteScopesOpened = (sessionId: string, roomId: string, scopes: readonly string[]) => {
  let pending = pendingOpenStamps.get(sessionId);
  if (!pending) {
    const entries = new Map<string, OpenStamp>();
    const committed = enqueueCacheWrite(sessionId, () => {
      pendingOpenStamps.delete(sessionId);
      return drainOpenStamps(sessionId, entries);
    });
    pending = { entries, committed };
    pendingOpenStamps.set(sessionId, pending);
  }
  const lease = captureCacheStoreWriteLease(sessionId, roomId);
  const openedTs = Date.now();
  for (const scope of scopes) {
    const key = buildMetaKey(roomId, scope);
    const previous = pending.entries.get(key);
    if (
      !previous ||
      previous.openedTs <= openedTs ||
      !isCacheStoreWriteLeaseCurrent(previous.lease)
    ) {
      pending.entries.set(key, { roomId, scope, openedTs, lease });
    }
  }
  return pending.committed;
};

export const noteRoomOpened = (
  sessionId: string,
  roomId: string,
  threadId?: string
): Promise<void> =>
  noteScopesOpened(sessionId, roomId, threadId ? [ROOM_SCOPE, threadId] : [ROOM_SCOPE]);

export const noteThreadOpened = (
  sessionId: string,
  roomId: string,
  threadId: string
): Promise<void> => noteScopesOpened(sessionId, roomId, [threadId]);

/**
 * Redaction fallback when the SDK has already dropped the event's thread hints. The deleted
 * thread scopes tell the engine where to persist tombstones. Room-scope deletes are separate.
 */
export const deleteThreadEventFromCacheByEventId = (
  sessionId: string,
  roomId: string,
  eventId: string
): Promise<string[]> =>
  new Promise((settle) => enqueueRoomDelete(sessionId, roomId, { eventId, settle }));
