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
import { whenRoomCacheGapsSaved } from './cacheStoreGap';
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
    transaction.onerror = (event) => reject((event.target as IDBRequest).error);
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

const runScopedCursor = async (options: ScopedCursorOptions): Promise<ScopedCursorResult> => {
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

/** Resolve an event without knowing its thread. Duplicate scope copies use the
 * same revision/tombstone merge as normal persistence, never scope precedence. */
export const loadCachedEventAcrossRoomScopes = async (
  sessionId: string,
  roomId: string,
  eventId: string
): Promise<Partial<IEvent> | undefined> => {
  const db = await openCacheStore(sessionId);
  if (!db) return undefined;
  return new Promise((resolve, reject) => {
    const transaction = db.transaction([EVENTS_STORE, META_STORE], 'readonly');
    const request = transaction
      .objectStore(EVENTS_STORE)
      .index(EVENTS_BY_ROOM_EVENT_INDEX)
      .getAll([roomId, eventId]);
    const root = transaction.objectStore(META_STORE).get(buildMetaKey(roomId, eventId));
    transaction.oncomplete = () => {
      const rootEvent = (root.result as CachedMetaRecord | undefined)?.rootEvent;
      let merged: Partial<IEvent> | undefined = rootEvent;
      // A copy that names another room lends nothing, and a thread root that does hides every copy.
      (request.result as CachedEventRecord[]).forEach((row) => {
        if (!isOtherRoomEvent(row.rawEvent, roomId))
          merged = mergeRawEventRevisions(merged, row.rawEvent);
      });
      resolve(isOtherRoomEvent(rootEvent, roomId) ? undefined : merged);
    };
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
};

/** Bounded durable retry scan, independent of the server history cursor. */
export const loadRoomOfflineEventBatch = async (
  sessionId: string,
  roomId: string,
  afterEventId?: string,
  limit = 200
): Promise<{ events: Partial<IEvent>[]; nextEventId?: string }> => {
  const db = await openCacheStore(sessionId);
  if (!db) return { events: [] };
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
        resolve({ events: [...events.values()] });
        return;
      }
      const row = cursor.value as CachedEventRecord;
      if (isOtherRoomEvent(row.rawEvent, roomId)) {
        cursor.continue();
        return;
      }
      if (!events.has(row.eventId) && events.size >= limit) {
        resolve({ events: [...events.values()], nextEventId: [...events.keys()].at(-1) });
        return;
      }
      events.set(row.eventId, mergeRawEventRevisions(events.get(row.eventId), row.rawEvent));
      cursor.continue();
    };
    request.onerror = () => reject(request.error);
  });
};

export const saveRoomEventsToCacheCommitted = async (
  sessionId: string,
  roomId: string,
  eventsOfAnyRoom: Partial<IEvent>[],
  beforeTokenForEarliest?: string | null,
  relationSnapshotMode: RelationSnapshotMode = 'partial',
  writeLease: CacheStoreWriteLease = captureCacheStoreWriteLease(sessionId, roomId),
  attachmentOwners: readonly SnapshotAttachmentOwner[] = []
): Promise<boolean> => {
  // ISSUE-207 P2.3: cache health gate lives at the single write choke
  // point. After a quota failure the session is cache-read-only —
  // skip further writes silently. Deletes stay ungated (they only
  // shrink storage). The eventRepository seam no longer wraps this
  // call in its own gate/catch.
  if (!isCacheWritable() || !isCacheStoreWriteLeaseCurrent(writeLease)) return false;
  // An event that names another room is not this room's; one without a room ID is kept.
  const rawEvents = eventsOfAnyRoom.filter((event) => !isOtherRoomEvent(event, roomId));

  // ISSUE-207 P2 review: the entire body (including the openCacheStore
  // await) must live inside the error-reporting boundary. Callers
  // invoke us via `void save(...)` — a rejected open here would escape
  // as an unhandled rejection and never trip the health gate.
  try {
    // A limited sync's hole is recorded before any room event lands, so
    // a page closed meanwhile cannot leave events around an unmarked hole.
    await whenRoomCacheGapsSaved(sessionId, roomId);
    const db = await openCacheStore(sessionId);
    if (!db || !isCacheStoreWriteLeaseCurrent(writeLease)) return false;

    const redactedEventIds = collectExplicitRedactedEventIds(rawEvents);
    const redactedTombstones = collectRedactedTombstones(rawEvents);
    const normalizedEvents = normalizeCachedRoomEvents(rawEvents);
    if (redactedEventIds.size > 0) {
      // Only scrub for ids we have never marked before: marker rows are
      // written by the scrub itself, so an already-marked id was fully
      // repaired on its first save and re-scrubbing is pure work.
      const unscrubbedIds = await collectRedactedIdsWithoutMarker(db, roomId, redactedEventIds);
      if (!isCacheStoreWriteLeaseCurrent(writeLease)) return false;
      if (unscrubbedIds.size > 0)
        await runScrubRedactedRelationsTxn(db, roomId, unscrubbedIds, redactedTombstones);
    }
    if (!isCacheStoreWriteLeaseCurrent(writeLease)) return false;
    if (normalizedEvents.length === 0) return true;

    countCacheProbe('roomSaveCalls');
    if (beforeTokenForEarliest !== undefined) {
      countCacheProbe('roomMetaPuts');
    }

    const committed = await withAttachmentWriteScope(
      db,
      roomId,
      attachmentOwners,
      async (scope) => {
        if (!isCacheStoreWriteLeaseCurrent(writeLease)) return false;
        await runSaveRoomEventsTxn(
          db,
          roomId,
          normalizedEvents,
          beforeTokenForEarliest,
          relationSnapshotMode,
          redactedEventIds,
          scope.stores.length ? attachmentOwners : [],
          scope
        );
        return true;
      }
    );
    if (!committed) return false;
  } catch (error) {
    if (isCacheStoreWriteLeaseCurrent(writeLease))
      reportCacheWriteError('roomEventCache.save', error);
    return false;
  }

  // ISSUE-207 P2.2 commit 3: cheap over-budget probe after saves.
  // Fire-and-forget, module-level debounced.
  maybeScheduleEvictionCheck(sessionId);
  return true;
};

export const saveRoomEventsToCache = async (
  ...args: Parameters<typeof saveRoomEventsToCacheCommitted>
): Promise<void> => {
  await saveRoomEventsToCacheCommitted(...args);
};

/**
 * Schedule per-event puts inside an already-open readwrite transaction.
 * Extracted so the room-save and thread-save txns share the exact
 * accounting semantics: persisted-id ordering (indexed by input order),
 * ledger byte/count accounting via `notePut`, and the pendingPuts===0
 * early path. The room-save always has a ledger; the thread-save may
 * skip it entirely for meta-only writes, so both are optional here
 * (and finalize is guarded).
 */
type SchedulePutsOptions = {
  eventStore: IDBObjectStore;
  embeddedStore: IDBObjectStore;
  ledger: LedgerTracker | undefined;
  ledgerStore: IDBObjectStore | undefined;
  roomId: string;
  scope: string;
  eventsToConsider: readonly (CachedRoomEvent | CachedThreadEvent)[];
  knownRedactedEventIds: ReadonlySet<string>;
  relationSnapshotMode: RelationSnapshotMode;
  probeKey: 'roomEventPuts' | 'threadEventPuts';
  transaction: IDBTransaction;
  attachmentOwners: readonly SnapshotAttachmentOwner[];
  reject: (reason?: unknown) => void;
  onComplete: (earliestPersistedEventId: string | undefined) => void;
  onChanged?: () => void;
  deferLedgerFinalize?: boolean;
  onAttachmentOwner?: (owner: SnapshotAttachmentOwner) => void;
};

const scheduleEventPutsWithLedger = ({
  eventStore,
  embeddedStore,
  ledger,
  ledgerStore,
  roomId,
  scope,
  eventsToConsider,
  knownRedactedEventIds,
  relationSnapshotMode,
  probeKey,
  transaction,
  attachmentOwners,
  reject,
  onComplete,
  onChanged,
  deferLedgerFinalize,
  onAttachmentOwner,
}: SchedulePutsOptions): void => {
  const persistedEventIds: Array<string | undefined> = new Array(eventsToConsider.length);
  let pendingPuts = eventsToConsider.length;
  const finalizeLedger = (): void => {
    if (!deferLedgerFinalize && ledger && ledgerStore) ledger.finalize(ledgerStore);
  };
  if (pendingPuts === 0) {
    finalizeLedger();
    onComplete(undefined);
    return;
  }
  const maybeFinalizeLedger = (): void => {
    pendingPuts -= 1;
    if (pendingPuts !== 0) return;
    finalizeLedger();
    onComplete(persistedEventIds.find((eventId) => eventId !== undefined));
  };
  eventsToConsider.forEach((rawEvent, index) => {
    const cacheKey = buildEventCacheKey(roomId, scope, rawEvent.event_id);
    const previousRequest = eventStore.get(cacheKey);
    previousRequest.onsuccess = () => {
      const previous = previousRequest.result as CachedEventRecord | undefined;
      if (!canPersistMarkedEvent(rawEvent, previous?.rawEvent, knownRedactedEventIds)) {
        maybeFinalizeLedger();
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
      if (owner) {
        if (onAttachmentOwner) onAttachmentOwner(owner);
        else writeAttachmentOwner(transaction, owner);
      }
      persistedEventIds[index] = rawEvent.event_id;
      maybeFinalizeLedger();
    };
    previousRequest.onerror = () => reject(previousRequest.error);
  });
};

const runSaveRoomEventsTxn = async (
  db: IDBDatabase,
  roomId: string,
  normalizedEvents: CachedRoomEvent[],
  beforeTokenForEarliest: string | null | undefined,
  relationSnapshotMode: RelationSnapshotMode,
  redactedEventIds: ReadonlySet<string>,
  attachmentOwners: readonly SnapshotAttachmentOwner[],
  attachmentScope: AttachmentWriteScope
): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    const transaction = openCacheWriteTransaction(
      db,
      [
        EVENTS_STORE,
        META_STORE,
        ROOM_LEDGER_STORE,
        // Redactions invalidate attachment ownership in a separate scrub transaction.
        ...attachmentScope.stores,
        EMBEDDED_EVENTS_STORE,
      ],
      'save_room_events'
    );
    const eventStore = transaction.objectStore(EVENTS_STORE);
    const embeddedStore = transaction.objectStore(EMBEDDED_EVENTS_STORE);
    const metaStore = transaction.objectStore(META_STORE);
    const ledgerStore = transaction.objectStore(ROOM_LEDGER_STORE);
    const ledger = createLedgerTracker(roomId);

    const scheduleMetaPut = (earliestEventId: string | undefined): void => {
      // Legacy-faithful asymmetry: room meta is written ONLY when a token
      // was supplied. Thread meta is written unconditionally (see below).
      if (beforeTokenForEarliest === undefined || !earliestEventId) return;
      const metaKey = buildMetaKey(roomId, ROOM_SCOPE);
      const metaRequest = metaStore.get(metaKey);
      metaRequest.onsuccess = () => {
        const currentMeta = metaRequest.result as CachedMetaRecord | undefined;
        const nextMeta: CachedMetaRecord = {
          metaKey,
          roomId,
          scope: ROOM_SCOPE,
          beforeTokens: mergeCachedPaginationTokens(
            currentMeta?.beforeTokens,
            earliestEventId,
            beforeTokenForEarliest
          ),
          rootEvent: currentMeta?.rootEvent,
          expectedReplyCount: currentMeta?.expectedReplyCount,
          snapshotComplete: currentMeta?.snapshotComplete,
          relationSnapshotComplete: currentMeta?.relationSnapshotComplete,
          tailLoaded: currentMeta?.tailLoaded,
          updatedAt: Date.now(),
          lastOpenedTs: currentMeta?.lastOpenedTs,
          // ISSUE-207 P5 review (greptile P1: gap marker clears early):
          // preserve the durable `tailDiscontinuity` marker across meta
          // writes. Every persisted batch during a gap-fill run calls
          // through here with a `beforeTokenForEarliest` token, which
          // used to silently strip the marker on the FIRST batch —
          // long before the gap was actually closed. Callers that
          // want to clear the marker (`clearRoomTailDiscontinuity`)
          // do so through the dedicated helper, which is now the only
          // path that removes the field.
          tailDiscontinuity: currentMeta?.tailDiscontinuity,
        };
        metaStore.put(nextMeta);
      };
      metaRequest.onerror = () => reject(metaRequest.error);
    };

    attachmentScope.schedule(transaction, () => {
      loadKnownRedactedRelationEventIds(
        metaStore,
        roomId,
        collectRedactionMarkerCandidateIds(normalizedEvents),
        redactedEventIds,
        (knownRedactedEventIds) => {
          const eventsToConsider = stripKnownRedactedRelations(
            normalizedEvents,
            knownRedactedEventIds
          );

          // Capture the ledger baseline before any event puts land so a
          // bootstrap sum reflects only the pre-write state.
          ledger.readBaseline(ledgerStore, eventStore, () => {
            scheduleEventPutsWithLedger({
              eventStore,
              embeddedStore,
              transaction,
              attachmentOwners,
              ledger,
              ledgerStore,
              roomId,
              scope: ROOM_SCOPE,
              eventsToConsider,
              knownRedactedEventIds,
              relationSnapshotMode,
              probeKey: 'roomEventPuts',
              reject,
              onComplete: scheduleMetaPut,
            });
          });
        },
        reject
      );
    });

    transaction.oncomplete = () => resolve();
    transaction.onerror = (event) => reject((event.target as IDBRequest).error);
    transaction.onabort = () =>
      reject(transaction.error ?? new DOMException('Cache write aborted', 'AbortError'));
  });

/**
 * Shared implementation for the room-scope and thread-scope delete APIs.
 * Same empty-check + dedupe + open-inside-try + ledger baseline +
 * read-before-delete loop + best-effort catch — only the scope arg
 * differs (ROOM_SCOPE for the room timeline, threadId for a thread).
 *
 * ISSUE-207 P2 review notes preserved from the original wrappers:
 *   - Dedupe at the entry point so ledger `noteDelete` decrements the
 *     bytes/count exactly once per real record (duplicate ids would
 *     otherwise underflow via a second `noteDelete` call).
 *   - Deletes stay UNGATED (they only shrink storage) but must not
 *     produce unhandled rejections — callers invoke us via `void del(...)`
 *     in redaction paths, so we swallow open/txn failures rather than
 *     escaping. No `reportCacheWriteError` — deletes failing does not
 *     indicate a full-store condition.
 */
const deleteScopedEventsFromCache = async (
  sessionId: string,
  roomId: string,
  scope: string,
  eventIds: string[]
): Promise<void> => {
  if (eventIds.length === 0) return;
  const uniqueEventIds = Array.from(new Set(eventIds));

  try {
    const db = await openCacheStore(sessionId);
    if (!db) return;

    countCacheProbe('eventDeletes', uniqueEventIds.length);

    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction([EVENTS_STORE, ROOM_LEDGER_STORE], 'readwrite');
      const eventStore = transaction.objectStore(EVENTS_STORE);
      const ledgerStore = transaction.objectStore(ROOM_LEDGER_STORE);
      const ledger = createLedgerTracker(roomId);
      ledger.readBaseline(ledgerStore, eventStore, () => {
        let pendingReads = uniqueEventIds.length;
        const maybeFinalizeLedger = (): void => {
          pendingReads -= 1;
          if (pendingReads === 0) ledger.finalize(ledgerStore);
        };
        uniqueEventIds.forEach((eventId) => {
          const cacheKey = buildEventCacheKey(roomId, scope, eventId);
          // Read-before-delete so the ledger decrements exactly (only if
          // the record actually existed).
          const previousRequest = eventStore.get(cacheKey);
          previousRequest.onsuccess = () => {
            const previous = previousRequest.result as CachedEventRecord | undefined;
            ledger.noteDelete(previous);
            eventStore.delete(cacheKey);
            maybeFinalizeLedger();
          };
          previousRequest.onerror = () => reject(previousRequest.error);
        });
      });

      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } catch {
    // Best-effort — see rationale above. Callers do not consume errors.
  }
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

const PAGE_SIZE = 32;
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
    await readThreadRootPage(db, (metas, events) => {
      const page = metas.getAll(range, PAGE_SIZE);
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
        if (rows.length === PAGE_SIZE) lastKey = rows.at(-1)?.metaKey;
      };
    });
    if (!lastKey) return roots;
    range = IDBKeyRange.bound(lastKey, upper, true, true);
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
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
  for (let offset = 0; offset < ids.length; offset += PAGE_SIZE) {
    // eslint-disable-next-line no-await-in-loop
    await readThreadRootPage(db, (metas, events) => {
      ids.slice(offset, offset + PAGE_SIZE).forEach((id) => {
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
    });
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

/** Read several thread tails in one IndexedDB transaction. */
export const loadLatestCachedThreadEventsBatch = async (
  sessionId: string,
  roomId: string,
  threadIds: readonly string[],
  limit: number
): Promise<Map<string, CachedThreadEventPage>> => {
  const uniqueThreadIds = Array.from(new Set(threadIds));
  const empty = new Map<string, CachedThreadEventPage>();
  if (uniqueThreadIds.length === 0) return empty;
  const db = await openCacheStore(sessionId);
  if (!db || limit <= 0) {
    uniqueThreadIds.forEach((threadId) => {
      empty.set(threadId, buildThreadEventPage(undefined, [], false, roomId));
    });
    return empty;
  }

  return new Promise<Map<string, CachedThreadEventPage>>((resolve, reject) => {
    const transaction = db.transaction([EVENTS_STORE, META_STORE], 'readonly');
    const eventIndex = transaction.objectStore(EVENTS_STORE).index(EVENTS_BY_SCOPE_TS_INDEX);
    const metaStore = transaction.objectStore(META_STORE);
    const states = uniqueThreadIds.map((threadId) => {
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
      cursorRequest.onerror = () => reject(cursorRequest.error);
      return {
        threadId,
        events,
        get hasMoreBefore() {
          return hasMoreBefore;
        },
        metaRequest: metaStore.get(buildMetaKey(roomId, threadId)),
      };
    });

    transaction.oncomplete = () => {
      const pages = new Map<string, CachedThreadEventPage>();
      states.forEach(({ threadId, events, hasMoreBefore, metaRequest }) => {
        const meta = metaRequest.result as CachedMetaRecord | undefined;
        pages.set(threadId, buildThreadEventPage(meta, events.reverse(), hasMoreBefore, roomId));
      });
      resolve(pages);
    };
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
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

type ThreadSave = {
  threadId: string;
  rawEvents: Partial<IEvent>[];
  rootEvent?: Partial<IEvent>;
  beforeTokenForEarliest?: string | null;
  tailLoaded?: boolean;
  snapshotComplete?: boolean;
  expectedReplyCount?: number;
  relationSnapshotComplete?: boolean;
  relationSnapshotMode: RelationSnapshotMode;
  writeLease: CacheStoreWriteLease;
  attachmentOwners: readonly SnapshotAttachmentOwner[];
  settle: (committed: boolean) => void;
};

type PreparedThreadSave = ThreadSave & { normalizedEvents: CachedThreadEvent[] };

const pendingThreadSaves = new Map<string, Map<string, ThreadSave[]>>();
// Only idle JS batches queue behind this promise, even across DB reconnects.
const threadSaveFlight = new Map<string, Promise<void>>();

const drainThreadSaves = async (sessionId: string, rooms: Map<string, ThreadSave[]>) => {
  for (const [roomId, entries] of rooms) {
    const current = ({ writeLease }: ThreadSave) => isCacheStoreWriteLeaseCurrent(writeLease);
    const writable = (entry: ThreadSave) => isCacheWritable() && current(entry);
    try {
      const db = entries.some(writable) ? await openCacheStore(sessionId) : undefined;
      const prepared = entries.filter(writable).map((entry): PreparedThreadSave => ({
        ...entry,
        normalizedEvents: filterPageableCachedThreadEvents(
          normalizeCachedThreadEvents(entry.rawEvents),
          entry.threadId
        ),
      }));
      if (!db || !prepared.length) {
        entries.forEach(({ settle }) => settle(false));
        continue;
      }
      const evidence = ({ rawEvents, rootEvent }: ThreadSave) =>
        rootEvent ? [...rawEvents, rootEvent] : rawEvents;
      const redacted = collectExplicitRedactedEventIds(prepared.flatMap(evidence));
      if (redacted.size) {
        const unscrubbed = await collectRedactedIdsWithoutMarker(db, roomId, redacted);
        const stillCurrent = prepared.filter(writable).flatMap(evidence);
        const ids = collectExplicitRedactedEventIds(stillCurrent);
        ids.forEach((id) => {
          if (!unscrubbed.has(id)) ids.delete(id);
        });
        if (ids.size)
          await runScrubRedactedRelationsTxn(
            db,
            roomId,
            ids,
            collectRedactedTombstones(stillCurrent)
          );
      }
      const ready = prepared.filter(writable);
      const hasWrites = (entry: PreparedThreadSave) =>
        !!(entry.normalizedEvents.length || entry.rootEvent);
      const writes = ready.filter(hasWrites);
      let batch: PreparedThreadSave[] = [];
      const changed = writes.length
        ? await withAttachmentWriteScope(
            db,
            roomId,
            writes.flatMap(({ attachmentOwners }) => attachmentOwners),
            (scope) => {
              batch = writes.filter(writable);
              return batch.length
                ? runSaveThreadEventsBatchTxn(db, roomId, batch, scope)
                : Promise.resolve([]);
            }
          )
        : [];
      for (const threadId of changed) {
        if (batch.some((entry) => entry.threadId === threadId && current(entry))) {
          notifyThreadCacheChanged(sessionId, roomId, threadId);
        }
      }
      if (batch.length) maybeScheduleEvictionCheck(sessionId);
      const accepted = new Set(
        [...ready.filter((entry) => !hasWrites(entry)), ...batch].map(({ settle }) => settle)
      );
      entries.forEach((entry) => entry.settle(accepted.has(entry.settle) && current(entry)));
    } catch (error) {
      if (entries.some(current)) reportCacheWriteError('threadEventCache.save', error);
      entries.forEach(({ settle }) => settle(false));
    }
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
      const pending = new Map<string, ThreadSave[]>();
      pendingThreadSaves.set(sessionId, pending);
      queueMicrotask(() => {
        // Seal the same-turn batch even while IDB is busy. Slow storage must not turn
        // several network pages into one long transaction that blocks the next reader.
        pendingThreadSaves.delete(sessionId);
        const drain = () => drainThreadSaves(sessionId, pending);
        const flight = (threadSaveFlight.get(sessionId) ?? Promise.resolve()).then(drain);
        threadSaveFlight.set(sessionId, flight);
        void flight.then(() => {
          if (threadSaveFlight.get(sessionId) === flight) threadSaveFlight.delete(sessionId);
        });
      });
      rooms = pending;
    }
    const entries = rooms.get(roomId) ?? [];
    entries.push({
      threadId,
      rawEvents: eventsOfAnyRoom.filter((event) => !isOtherRoomEvent(event, roomId)),
      rootEvent: isOtherRoomEvent(rootOfAnyRoom, roomId) ? undefined : rootOfAnyRoom,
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

const runSaveThreadEventsBatchTxn = (
  db: IDBDatabase,
  roomId: string,
  entries: readonly PreparedThreadSave[],
  attachmentScope: AttachmentWriteScope
): Promise<string[]> =>
  new Promise((resolve, reject) => {
    const byThread = new Map<string, PreparedThreadSave[]>();
    for (const entry of entries) {
      const saves = byThread.get(entry.threadId) ?? [];
      saves.push(entry);
      byThread.set(entry.threadId, saves);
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
      'save_thread_events'
    );
    const eventStore = transaction.objectStore(EVENTS_STORE);
    const embeddedStore = transaction.objectStore(EMBEDDED_EVENTS_STORE);
    const metaStore = transaction.objectStore(META_STORE);
    const ledgerStore = hasEvents ? transaction.objectStore(ROOM_LEDGER_STORE) : undefined;
    const ledger = hasEvents ? createLedgerTracker(roomId) : undefined;
    const acceptedOwners = new Map<PreparedThreadSave, SnapshotAttachmentOwner[]>();
    const changed = new Set<string>();
    const fail = () => {
      /* Request errors abort the transaction; wait for onabort. */
    };
    const evidence = entries.flatMap(({ normalizedEvents, rootEvent }) =>
      rootEvent ? [...normalizedEvents, rootEvent] : normalizedEvents
    );

    const scheduleEntry = (
      entry: PreparedThreadSave,
      knownRedactedEventIds: ReadonlySet<string>,
      done: () => void
    ) => {
      const {
        threadId,
        normalizedEvents,
        rootEvent,
        beforeTokenForEarliest,
        tailLoaded,
        snapshotComplete,
        expectedReplyCount,
        relationSnapshotComplete,
        relationSnapshotMode,
      } = entry;
      const attachmentOwners = attachmentScope.stores.length ? entry.attachmentOwners : [];
      const acceptOwner = (owner: SnapshotAttachmentOwner) => {
        const owners = acceptedOwners.get(entry) ?? [];
        owners.push(owner);
        acceptedOwners.set(entry, owners);
      };
      const metaKey = buildMetaKey(roomId, threadId);
      const normalizedExpectedReplyCount = normalizeExpectedReplyCount(expectedReplyCount);
      const incomingRootEvent = rootEvent
        ? stripKnownRedactedRelations([rootEvent], knownRedactedEventIds)[0]
        : undefined;
      const scheduleMetaPut = (earliestPersistedEventId: string | undefined): void => {
        // Thread meta is always written (legacy asymmetry preserved).
        const metaRequest = metaStore.get(metaKey);
        metaRequest.onsuccess = () => {
          const currentMeta = metaRequest.result as CachedMetaRecord | undefined;
          const cacheableRootEvent =
            incomingRootEvent &&
            !isRawLocalEchoEventPublic(incomingRootEvent) &&
            canPersistMarkedEvent(incomingRootEvent, currentMeta?.rootEvent, knownRedactedEventIds)
              ? incomingRootEvent
              : undefined;
          const nextMeta: CachedMetaRecord = {
            metaKey,
            roomId,
            scope: threadId,
            beforeTokens: mergeCachedPaginationTokens(
              currentMeta?.beforeTokens,
              earliestPersistedEventId,
              beforeTokenForEarliest
            ),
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
        metaRequest.onerror = () => fail();
      };

      countCacheProbe('threadSaveCalls');
      countCacheProbe('threadMetaPuts');
      scheduleEventPutsWithLedger({
        eventStore,
        embeddedStore,
        transaction,
        attachmentOwners,
        onAttachmentOwner: acceptOwner,
        ledger,
        ledgerStore,
        roomId,
        scope: threadId,
        eventsToConsider: stripKnownRedactedRelations(normalizedEvents, knownRedactedEventIds),
        knownRedactedEventIds,
        relationSnapshotMode,
        probeKey: 'threadEventPuts',
        deferLedgerFinalize: true,
        reject: fail,
        onComplete: scheduleMetaPut,
        onChanged: () => {
          changed.add(threadId);
        },
      });
    };
    attachmentScope.schedule(transaction, () => {
      loadKnownRedactedRelationEventIds(
        metaStore,
        roomId,
        collectRedactionMarkerCandidateIds(evidence),
        new Set(),
        (knownRedactedEventIds) => {
          // Parallel independent scopes, but replay a thread's entries in order. Their tokens,
          // revision merge modes and completeness flags belong to their original snapshots.
          const schedule = () => {
            let pending = byThread.size;
            byThread.forEach((saves) => {
              const next = (index: number): void => {
                const entry = saves[index];
                if (entry) scheduleEntry(entry, knownRedactedEventIds, () => next(index + 1));
                else if (--pending === 0) {
                  if (ledger && ledgerStore) ledger.finalize(ledgerStore);
                  // A root can also be a reply in another scope. Reconcile its owners in
                  // arrival order, not the order in which those scopes' reads finish.
                  const pendingOwners = new Map<string, Promise<void>>();
                  entries.forEach((save) =>
                    acceptedOwners
                      .get(save)
                      ?.forEach((owner) => writeAttachmentOwner(transaction, owner, pendingOwners))
                  );
                }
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

/** Stamp eviction recency for all supplied scopes without disturbing other meta fields. */
const noteScopesOpened = async (
  sessionId: string,
  roomId: string,
  scopes: readonly string[]
): Promise<void> => {
  const lease = captureCacheStoreWriteLease(sessionId, roomId);
  const db = await openCacheStore(sessionId);
  if (!db || !isCacheStoreWriteLeaseCurrent(lease)) return;

  await new Promise<void>((resolve, reject) => {
    const transaction = openCacheWriteTransaction(db, META_STORE, 'note_scopes_opened');
    const metaStore = transaction.objectStore(META_STORE);
    const now = Date.now();
    for (const scope of scopes) {
      const metaKey = buildMetaKey(roomId, scope);
      const getRequest = metaStore.get(metaKey);
      getRequest.onsuccess = () => {
        const currentMeta = getRequest.result as CachedMetaRecord | undefined;
        metaStore.put({
          ...(currentMeta ?? { metaKey, roomId, scope }),
          lastOpenedTs: now,
          updatedAt: now,
        } satisfies CachedMetaRecord);
      };
      getRequest.onerror = () => reject(getRequest.error);
    }
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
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
 * Fallback for redaction cleanup: given only a room + event id, delete the
 * event's thread-scoped records (all scopes != ''), found through the
 * room-and-event index. Room-timeline records (scope=='') are skipped:
 * the redaction path calls `deleteRoomEventsFromCache` separately for
 * those.
 *
 * ISSUE-207 P3 gate re-fix: returns the thread scope(s) it deleted from
 * (deduped). This lets the engine's redaction path use the cache itself
 * as the authoritative attribution signal — the tombstone is persisted
 * to precisely the scope(s) where the reaction record lived, even when
 * matrix-js-sdk has already pruned every event-side thread hint by the
 * time RoomEvent.Redaction fires (D8 reaction reality: the SDK has
 * moved the reaction out of the thread's timelineSet AND cleared its
 * `thread` reference before we ever see the redaction). Returns an
 * empty array when nothing matched (open failure, or the cache never
 * held a thread-scoped record for this event id).
 */
export const deleteThreadEventFromCacheByEventId = async (
  sessionId: string,
  roomId: string,
  eventId: string
): Promise<string[]> => {
  // ISSUE-207 P2 review: swallow open/txn failures — see
  // deleteRoomEventsFromCache for the rationale.
  try {
    const db = await openCacheStore(sessionId);
    if (!db) return [];

    return await new Promise<string[]>((resolve, reject) => {
      const transaction = db.transaction([EVENTS_STORE, ROOM_LEDGER_STORE], 'readwrite');
      const eventStore = transaction.objectStore(EVENTS_STORE);
      const ledgerStore = transaction.objectStore(ROOM_LEDGER_STORE);
      const ledger = createLedgerTracker(roomId);
      const deletedScopes = new Set<string>();
      ledger.readBaseline(ledgerStore, eventStore, () => {
        const cursorRequest = eventStore
          .index(EVENTS_BY_ROOM_EVENT_INDEX)
          .openCursor(IDBKeyRange.only([roomId, eventId]));
        cursorRequest.onsuccess = () => {
          const cursor = cursorRequest.result;
          if (!cursor) {
            // Cursor exhausted — finalize ledger before txn autocommits.
            ledger.finalize(ledgerStore);
            return;
          }
          const record = cursor.value as CachedEventRecord;
          // Skip the room-timeline slice; only clean up thread records.
          if (record.scope !== '') {
            countCacheProbe('eventDeletes');
            ledger.noteDelete(record);
            deletedScopes.add(record.scope);
            cursor.delete();
          }
          cursor.continue();
        };
        cursorRequest.onerror = () => reject(cursorRequest.error);
      });

      transaction.oncomplete = () => resolve(Array.from(deletedScopes));
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } catch {
    // Best-effort — see rationale above.
    return [];
  }
};
