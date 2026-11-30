import type { IEvent } from 'matrix-js-sdk';
import { openCacheStore } from './cacheStoreDb';
import { PAGE_SIZE, yieldMacrotask } from './cacheStoreEvents';
import {
  EVENTS_BY_SCOPE_TS_INDEX,
  EVENTS_STORE,
  MAX_EVENT_ID,
  MAX_EVENT_TS,
  META_STORE,
  buildMetaKey,
  type CachedEventRecord,
  type CachedMetaRecord,
} from './cacheStoreSchema';
import { isOtherRoomEvent, type CursorAnchor } from './cacheStoreNormalize';

/**
 * Every event the cache holds in a room's thread scopes from `from` (inclusive) to `before`
 * (exclusive) in cache order (sent time, then event ID): the thread replies, edits and reactions of
 * a span of the room's history. Without `before`, everything from `from` on. Thread roots, which
 * the room's own scope holds, are left out, and so are events that name another room and every
 * event of a thread whose root does.
 */
export const loadCachedThreadEventsInSpan = async (
  sessionId: string,
  roomId: string,
  from: CursorAnchor,
  before?: CursorAnchor
): Promise<Partial<IEvent>[]> => {
  // An empty span: nothing lies from `from` up to `before`.
  if (before && (from.ts > before.ts || (from.ts === before.ts && from.eventId >= before.eventId)))
    return [];
  const db = await openCacheStore(sessionId);
  if (!db) return [];
  const events: Partial<IEvent>[] = [];
  const upper = buildMetaKey(roomId, '%');
  let range = IDBKeyRange.bound(buildMetaKey(roomId, '$'), upper, false, true);
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const lastKey = await readThreadSpanPage(db, roomId, range, from, before, events);
    if (!lastKey) return events;
    range = IDBKeyRange.bound(lastKey, upper, true, true);
    // eslint-disable-next-line no-await-in-loop
    await yieldMacrotask();
  }
};

const readThreadSpanPage = (
  db: IDBDatabase,
  roomId: string,
  range: IDBKeyRange,
  from: CursorAnchor,
  before: CursorAnchor | undefined,
  events: Partial<IEvent>[]
): Promise<string | undefined> =>
  new Promise((resolve, reject) => {
    const transaction = db.transaction([EVENTS_STORE, META_STORE], 'readonly');
    let lastKey: string | undefined;
    // One meta row per thread scope names the room's cached threads.
    const metas = transaction.objectStore(META_STORE).getAll(range, PAGE_SIZE);
    const index = transaction.objectStore(EVENTS_STORE).index(EVENTS_BY_SCOPE_TS_INDEX);
    metas.onsuccess = () => {
      const rows = metas.result as CachedMetaRecord[];
      if (rows.length === PAGE_SIZE) lastKey = rows.at(-1)?.metaKey;
      rows.forEach(({ roomId: metaRoomId, scope, rootEvent }) => {
        // Rows written before relations were checked can hold a scope of any type. A thread whose
        // root names another room is that room's, as the other thread readers hold.
        if (metaRoomId !== roomId || typeof scope !== 'string' || !scope.startsWith('$')) return;
        if (isOtherRoomEvent(rootEvent, roomId)) return;
        const span = IDBKeyRange.bound(
          [roomId, scope, from.ts, from.eventId],
          before
            ? [roomId, scope, before.ts, before.eventId]
            : [roomId, scope, MAX_EVENT_TS, MAX_EVENT_ID],
          false,
          !!before
        );
        const request = index.getAll(span);
        request.onsuccess = () => {
          (request.result as CachedEventRecord[]).forEach(({ rawEvent }) => {
            // An older build could save another room's events under this room's thread scopes.
            if (rawEvent.event_id !== scope && !isOtherRoomEvent(rawEvent, roomId)) {
              events.push(rawEvent);
            }
          });
        };
      });
    };
    transaction.oncomplete = () => resolve(lastKey);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
