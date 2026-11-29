import { MatrixEvent, RelationType, type IEvent } from 'matrix-js-sdk';
import { isRecord } from '../../../lib/isRecord';
import { getSerializedRelationEvent, isSameSenderEditEvent } from '../../../matrix/editEvent';
import {
  getThreadSummaryEventInfo,
  isThreadSummaryEvent,
  type ThreadSummaryInfo,
} from '../../../matrix/protocol/threadSummary';
import { isCacheWritable, reportCacheWriteError } from '../cacheHealth';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  openCacheStore,
} from './cacheStoreDb';
import { isOtherRoomEvent } from './cacheStoreNormalize';
import {
  ENCRYPTED_THREAD_SUMMARY_META_PREFIX,
  EVENTS_STORE,
  META_STORE,
  THREAD_SUMMARIES_BY_ROOM_INDEX,
  THREAD_SUMMARIES_STORE,
  buildEventCacheKey,
  buildMetaKey,
  buildRedactedRelationMetaKey,
  type CachedEventRecord,
  type CachedMetaRecord,
} from './cacheStoreSchema';
import {
  loadCachedThreadSummaries as loadSummaries,
  saveCachedThreadSummaries as saveSummaries,
} from './cacheStoreSummaries';

// The offline cache keeps encrypted rooms as the server sends them: events and attachments stay
// ciphertext on disk, and the client decrypts them again after a reload. A thread's title comes
// out of a decrypted notice, and the cache kept it in the clear (P2-e2ee-F011). Encrypted rooms
// now store only a plaintext-free pointer `(threadRootId -> summaryEventId)` in `meta` and
// re-decrypt the cached ciphertext notice from `events` on load.

type EncryptedRoomCheck = (roomId: string) => boolean;
type EncryptedEventDecryptor = (event: MatrixEvent) => Promise<void>;

const sessions = new Map<
  string,
  { check: EncryptedRoomCheck; decryptEvent?: EncryptedEventDecryptor }
>();

/**
 * Lets the cache of `sessionId` ask its client whether a room is encrypted and decrypt cached
 * summary notices on load. Returns a function that forgets this registration again.
 */
export const registerEncryptedRoomCheck = (
  sessionId: string,
  check: EncryptedRoomCheck,
  decryptEvent?: EncryptedEventDecryptor
): (() => void) => {
  const entry = { check, decryptEvent };
  sessions.set(sessionId, entry);
  return () => {
    if (sessions.get(sessionId) === entry) sessions.delete(sessionId);
  };
};

const isEncryptedRoom = (sessionId: string, roomId: string): boolean =>
  sessions.get(sessionId)?.check(roomId) ?? false;

const isValidEventId = (eventId: unknown): eventId is string =>
  typeof eventId === 'string' && eventId.length > 0 && !eventId.startsWith('~');

const decodeThreadRootId = (scope: unknown): string | undefined => {
  if (typeof scope !== 'string' || !scope.startsWith(ENCRYPTED_THREAD_SUMMARY_META_PREFIX)) {
    return undefined;
  }
  try {
    return (
      decodeURIComponent(scope.slice(ENCRYPTED_THREAD_SUMMARY_META_PREFIX.length)) || undefined
    );
  } catch {
    return undefined;
  }
};

const tryDecrypt = (event: MatrixEvent, decryptEvent: EncryptedEventDecryptor): Promise<void> =>
  Promise.resolve()
    .then(() => decryptEvent(event))
    .catch(() => undefined);

const transactionComplete = (transaction: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    // A failed request aborts the transaction. Wait for rollback before retrying a scrub.
    transaction.onabort = () => reject(transaction.error);
  });

/** Deletes plaintext titles the cache holds for a room without reading their values. */
const scrubLegacySummaries = (
  transaction: IDBTransaction,
  roomId: string,
  onScrubQueued?: (keys: IDBValidKey[]) => void
): void => {
  const summaries = transaction.objectStore(THREAD_SUMMARIES_STORE);
  const request = summaries.index(THREAD_SUMMARIES_BY_ROOM_INDEX).getAllKeys(roomId);
  request.onsuccess = () => {
    request.result.forEach((key) => summaries.delete(key));
    onScrubQueued?.(request.result);
  };
};

const decryptCachedSummaryEvent = async (
  roomId: string,
  threadRootId: string,
  rawEvent: Partial<IEvent> | undefined,
  decryptEvent: EncryptedEventDecryptor | undefined
): Promise<ThreadSummaryInfo | undefined> => {
  if (!rawEvent || isOtherRoomEvent(rawEvent, roomId) || rawEvent.unsigned?.redacted_because) {
    return undefined;
  }
  const event = new MatrixEvent({ ...rawEvent, room_id: roomId });
  if (event.isRedacted()) return undefined;

  if (event.getType() === 'm.room.encrypted' || event.isEncrypted()) {
    if (!decryptEvent) return undefined;
    await tryDecrypt(event, decryptEvent);
    if (event.isDecryptionFailure() || event.getType() === 'm.room.encrypted') return undefined;
  }

  if (event.getId() === threadRootId) return undefined;
  const relatesTo = event.getContent()['m.relates_to'];
  const decryptedThreadRootId =
    isRecord(relatesTo) &&
    relatesTo.rel_type === RelationType.Thread &&
    typeof relatesTo.event_id === 'string'
      ? relatesTo.event_id
      : undefined;
  if ((decryptedThreadRootId ?? event.threadRootId) !== threadRootId) return undefined;

  const replacement = getSerializedRelationEvent(event, RelationType.Replace);
  const unsigned = event.getUnsigned();
  const relations = unsigned['m.relations'];
  if (isRecord(relations) && RelationType.Replace in relations) {
    const otherRelations = { ...relations };
    delete otherRelations[RelationType.Replace];
    event.setUnsigned({ ...unsigned, 'm.relations': otherRelations });
  }
  if (
    replacement &&
    !isOtherRoomEvent(replacement.event, roomId) &&
    isSameSenderEditEvent(event, replacement) &&
    !replacement.isRedacted() &&
    !replacement.getUnsigned()?.redacted_because
  ) {
    replacement.event.room_id = roomId;
    if (
      decryptEvent &&
      (replacement.getType() === 'm.room.encrypted' || replacement.isEncrypted())
    ) {
      await tryDecrypt(replacement, decryptEvent);
    }
    if (
      !replacement.isRedacted() &&
      !replacement.isDecryptionFailure() &&
      replacement.getType() !== 'm.room.encrypted'
    ) {
      event.makeReplaced(replacement);
    }
  }

  if (!isThreadSummaryEvent(event)) return undefined;
  const info = getThreadSummaryEventInfo(event);
  return info?.summaryText ? info : undefined;
};

/** Saves a room's titles, storing only event-ID pointers for encrypted rooms. */
export const saveCachedThreadSummaries = async (
  sessionId: string,
  roomId: string,
  entries: ReadonlyMap<string, ThreadSummaryInfo>
): Promise<void> => {
  if (!entries.size) return;
  if (!isEncryptedRoom(sessionId, roomId)) return saveSummaries(sessionId, roomId, entries);

  const lease = captureCacheStoreWriteLease(sessionId, roomId);
  const canWritePointers = () => isCacheWritable() && isCacheStoreWriteLeaseCurrent(lease);
  let db: IDBDatabase | undefined;
  let scrubbedKeys: IDBValidKey[] | undefined;
  try {
    db = await openCacheStore(sessionId);
    if (!db) return;
    const pointers: Array<{ record: CachedMetaRecord; redactionKey: string }> = [];
    if (canWritePointers()) {
      const updatedAt = Date.now();
      entries.forEach(({ eventId }, threadRootId) => {
        if (!threadRootId || !isValidEventId(eventId)) return;
        try {
          const scope = `${ENCRYPTED_THREAD_SUMMARY_META_PREFIX}${encodeURIComponent(threadRootId)}`;
          pointers.push({
            record: {
              metaKey: buildMetaKey(roomId, scope),
              roomId,
              scope,
              summaryEventId: eventId,
              updatedAt,
            },
            redactionKey: buildRedactedRelationMetaKey(roomId, eventId),
          });
        } catch (error) {
          // A malformed ID must not prevent the legacy scrub or saving other pointers.
          reportCacheWriteError('threadSummaryCache.savePointer', error);
        }
      });
    }
    const transaction = db.transaction(
      pointers.length ? [THREAD_SUMMARIES_STORE, META_STORE] : THREAD_SUMMARIES_STORE,
      'readwrite'
    );
    // Every batch scrubs, even if it cannot write pointers. An older tab might still write titles.
    scrubLegacySummaries(transaction, roomId, (keys) => {
      if (!pointers.length || !canWritePointers()) return;
      scrubbedKeys = keys;
      const meta = transaction.objectStore(META_STORE);
      const pending = pointers.map(({ record, redactionKey }) => ({
        record,
        redacted: meta.get(redactionKey),
      }));
      // All deletes and tombstone checks run before the last request succeeds.
      pending.at(-1)!.redacted.onsuccess = () => {
        if (!canWritePointers()) return;
        pending.forEach(({ record, redacted }) => {
          if (!redacted.result) meta.put(record);
        });
      };
    });
    await transactionComplete(transaction);
  } catch (error) {
    if (!scrubbedKeys || isCacheStoreWriteLeaseCurrent(lease)) {
      reportCacheWriteError(
        scrubbedKeys ? 'threadSummaryCache.savePointer' : 'threadSummaryCache.forget',
        error
      );
    }
    if (!db || !scrubbedKeys?.length) return;
    // A pointer write (e.g. quota failure) must not leave existing plaintext behind.
    try {
      const transaction = db.transaction(THREAD_SUMMARIES_STORE, 'readwrite');
      const summaries = transaction.objectStore(THREAD_SUMMARIES_STORE);
      scrubbedKeys.forEach((key) => summaries.delete(key));
      await transactionComplete(transaction);
    } catch (scrubError) {
      reportCacheWriteError('threadSummaryCache.forget', scrubError);
    }
  }
};

export const saveCachedThreadSummary = (
  sessionId: string,
  roomId: string,
  threadRootId: string,
  info: ThreadSummaryInfo
): Promise<void> => saveCachedThreadSummaries(sessionId, roomId, new Map([[threadRootId, info]]));

type SummaryPointer = { threadRootId: string; eventId: string };

const withUnredactedSummary = (
  meta: IDBObjectStore,
  roomId: string,
  eventId: string,
  onUnredacted: () => void
): void => {
  const request = meta.get(buildRedactedRelationMetaKey(roomId, eventId));
  request.onsuccess = () => {
    if (!request.result) onUnredacted();
  };
};

const readSummaryPointers = async (db: IDBDatabase, roomId: string) => {
  const transaction = db.transaction([META_STORE, THREAD_SUMMARIES_STORE], 'readonly');
  const meta = transaction.objectStore(META_STORE);
  const legacyCount = transaction
    .objectStore(THREAD_SUMMARIES_STORE)
    .index(THREAD_SUMMARIES_BY_ROOM_INDEX)
    .count(roomId);
  const request = meta.getAll(
    IDBKeyRange.bound(
      buildMetaKey(roomId, ENCRYPTED_THREAD_SUMMARY_META_PREFIX),
      buildMetaKey(roomId, `${ENCRYPTED_THREAD_SUMMARY_META_PREFIX}\uffff`)
    )
  );
  const pointers: SummaryPointer[] = [];
  request.onsuccess = () => {
    (request.result as CachedMetaRecord[]).forEach(
      ({ roomId: storedRoomId, scope, summaryEventId }) => {
        if (storedRoomId !== roomId) return;
        const threadRootId = decodeThreadRootId(scope);
        if (!threadRootId || !isValidEventId(summaryEventId)) return;
        withUnredactedSummary(meta, roomId, summaryEventId, () => {
          pointers.push({ threadRootId, eventId: summaryEventId });
        });
      }
    );
  };
  await transactionComplete(transaction);
  return { hasLegacyRows: legacyCount.result > 0, pointers };
};

const SUMMARY_EVENT_CHUNK_SIZE = 32;

type SummaryCandidate = { threadRootId: string; rawEvent: Partial<IEvent> };

const readSummaryEventChunk = async (
  db: IDBDatabase,
  roomId: string,
  pointers: readonly SummaryPointer[]
): Promise<SummaryCandidate[]> => {
  const transaction = db.transaction([META_STORE, EVENTS_STORE], 'readonly');
  const meta = transaction.objectStore(META_STORE);
  const events = transaction.objectStore(EVENTS_STORE);
  const candidates: SummaryCandidate[] = [];
  pointers.forEach(({ threadRootId, eventId }) => {
    // Redaction can commit between phases. Read its marker in the same snapshot as the event.
    withUnredactedSummary(meta, roomId, eventId, () => {
      const request = events.get(buildEventCacheKey(roomId, threadRootId, eventId));
      request.onsuccess = () => {
        const record = request.result as CachedEventRecord | undefined;
        if (record?.rawEvent) candidates.push({ threadRootId, rawEvent: record.rawEvent });
      };
    });
  });
  await transactionComplete(transaction);
  return candidates;
};

/** The titles the cache holds for a room; for encrypted rooms, decrypted from cached pointers. */
export const loadCachedThreadSummaries = async (
  sessionId: string,
  roomId: string
): Promise<Map<string, ThreadSummaryInfo>> => {
  const session = sessions.get(sessionId);
  if (!session?.check(roomId)) return loadSummaries(sessionId, roomId);

  const lease = captureCacheStoreWriteLease(sessionId, roomId);
  const db = await openCacheStore(sessionId);
  if (!db || !isCacheStoreWriteLeaseCurrent(lease)) return new Map();

  const { hasLegacyRows, pointers } = await readSummaryPointers(db, roomId);
  if (hasLegacyRows) {
    const transaction = db.transaction(THREAD_SUMMARIES_STORE, 'readwrite');
    scrubLegacySummaries(transaction, roomId);
    await transactionComplete(transaction);
  }

  const candidates: SummaryCandidate[] = [];
  for (let start = 0; start < pointers.length; start += SUMMARY_EVENT_CHUNK_SIZE) {
    if (!isCacheStoreWriteLeaseCurrent(lease)) return new Map();
    const chunk = pointers.slice(start, start + SUMMARY_EVENT_CHUNK_SIZE);
    // eslint-disable-next-line no-await-in-loop
    candidates.push(...(await readSummaryEventChunk(db, roomId, chunk)));
  }
  if (!isCacheStoreWriteLeaseCurrent(lease)) return new Map();

  const result = new Map<string, ThreadSummaryInfo>();
  await Promise.all(
    candidates.map(async ({ threadRootId, rawEvent }) => {
      const info = await decryptCachedSummaryEvent(
        roomId,
        threadRootId,
        rawEvent,
        session.decryptEvent
      );
      if (info) result.set(threadRootId, info);
    })
  );
  return isCacheStoreWriteLeaseCurrent(lease) ? result : new Map();
};
