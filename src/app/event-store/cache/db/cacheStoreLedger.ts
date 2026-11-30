import {
  ATTACHMENT_REFERENCES_BY_ROOM_INDEX,
  ATTACHMENT_REFERENCES_STORE,
  EVENTS_BY_SCOPE_TS_INDEX,
  MAX_EVENT_ID,
  MAX_EVENT_TS,
  ROOM_LEDGER_STORE,
  type CachedAttachmentReferenceRecord,
  type CachedEventRecord,
  type CachedRoomLedgerRecord,
} from './cacheStoreSchema';
import { openCacheStore } from './cacheStoreDb';
import { noteEvictionBytesFreed } from './cacheEviction';

// ISSUE-207 P2.2 commit 1: room byte/activity ledger.
//
// Ledger deltas are computed inside the SAME readwrite transaction as
// the event puts/deletes so ledger totals stay consistent with the
// events store. The flow inside each save/delete transaction is:
//
//   1. `readBaseline` schedules a ledger.get(roomId), and if
//      missing, a bounded sum-scan over just this room to seed the
//      baseline. Both happen BEFORE the caller schedules any event
//      put/delete, so the baseline reflects the pre-write state.
//   2. The caller schedules event puts/deletes, and for each records
//      the exact delta via `notePut` / `noteDelete`.
//   3. `finalize` — writes ledger row = baseline + accumulated deltas,
//      scheduled from the last put/delete's onsuccess so all deltas
//      are known.
//
// Pure IDB request callbacks throughout (no async/await) — awaiting on
// a JS promise between IDB requests lets the transaction auto-commit.

export type EventsIndexLike = {
  openCursor: (
    range?: IDBKeyRange,
    direction?: IDBCursorDirection
  ) => IDBRequest<IDBCursorWithValue | null>;
};

export type EventsStoreLike = {
  index: (name: string) => EventsIndexLike;
};

export type LedgerStoreLike = {
  get: (key: IDBValidKey) => IDBRequest<CachedRoomLedgerRecord | undefined>;
  put: (value: CachedRoomLedgerRecord) => IDBRequest<IDBValidKey>;
  delete: (key: IDBValidKey) => IDBRequest<undefined>;
  transaction?: Partial<Pick<IDBTransaction, 'addEventListener'>>;
};

type LedgerBaseline = Pick<
  CachedRoomLedgerRecord,
  'approxBytes' | 'eventCount' | 'lastActivityTs' | 'pinned'
>;

type LedgerAccumulator = {
  bytesDelta: number;
  countDelta: number;
  latestActivityTsSeen: number;
};

const createAccumulator = (): LedgerAccumulator => ({
  bytesDelta: 0,
  countDelta: 0,
  latestActivityTsSeen: 0,
});

const readOrBootstrapBaseline = (
  ledgerStore: LedgerStoreLike,
  eventsStore: EventsStoreLike,
  roomId: string,
  onReady: (baseline: LedgerBaseline) => void
): void => {
  const readRequest = ledgerStore.get(roomId);
  readRequest.onsuccess = () => {
    const currentLedger = readRequest.result;
    if (currentLedger) {
      onReady(currentLedger);
      return;
    }
    // Missing — bootstrap by sum-scanning this room only.
    const index = eventsStore.index(EVENTS_BY_SCOPE_TS_INDEX);
    const range = IDBKeyRange.bound(
      [roomId, '', 0, ''],
      [roomId, MAX_EVENT_ID, MAX_EVENT_TS, MAX_EVENT_ID]
    );
    let approxBytes = 0;
    let eventCount = 0;
    let lastActivityTs = 0;

    const cursorRequest = index.openCursor(range);
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor) {
        onReady({ approxBytes, eventCount, lastActivityTs });
        return;
      }
      const record = cursor.value as CachedEventRecord;
      approxBytes += typeof record.approxBytes === 'number' ? record.approxBytes : 0;
      eventCount += 1;
      if (typeof record.ts === 'number' && record.ts > lastActivityTs) {
        lastActivityTs = record.ts;
      }
      cursor.continue();
    };
  };
};

const writeUpdatedLedger = (
  ledgerStore: LedgerStoreLike,
  roomId: string,
  baseline: LedgerBaseline,
  acc: LedgerAccumulator
): void => {
  const nextBytes = Math.max(0, baseline.approxBytes + acc.bytesDelta);
  const nextCount = Math.max(0, baseline.eventCount + acc.countDelta);
  const nextLastActivityTs = Math.max(baseline.lastActivityTs, acc.latestActivityTsSeen);
  const freedBytes = baseline.approxBytes - nextBytes;
  if (freedBytes > 0) {
    ledgerStore.transaction?.addEventListener?.(
      'complete',
      () => noteEvictionBytesFreed(freedBytes),
      { once: true }
    );
  }

  if (nextCount === 0 && nextBytes === 0 && !baseline.pinned) {
    ledgerStore.delete(roomId);
    return;
  }

  const nextLedger: CachedRoomLedgerRecord = {
    roomId,
    approxBytes: nextBytes,
    eventCount: nextCount,
    lastActivityTs: nextLastActivityTs,
    ...(baseline.pinned !== undefined ? { pinned: baseline.pinned } : {}),
  };
  ledgerStore.put(nextLedger);
};

// ---------- Public API ----------

/**
 * Tracker instance per readwrite transaction. Records deltas as event
 * puts/deletes complete, then writes the final ledger row.
 *
 * Usage pattern (inside the caller's IDB txn):
 *
 *   const ledger = createLedgerTracker(roomId);
 *   ledger.readBaseline(ledgerStore, eventsStore, () => {
 *     // ... schedule your event.get → put chains, calling notePut inside
 *     // each onsuccess ...
 *   });
 *   // From the LAST put's onsuccess:
 *   ledger.finalize(ledgerStore);
 */
export type LedgerTracker = {
  /**
   * Schedule the ledger baseline read (get + optional bootstrap
   * sum-scan). The `onReady` callback fires as soon as the baseline is
   * captured — the caller schedules event puts/deletes from inside
   * `onReady` so the bootstrap sum reflects ONLY the pre-write state.
   */
  readBaseline: (
    ledgerStore: LedgerStoreLike,
    eventsStore: EventsStoreLike,
    onReady: () => void
  ) => void;
  notePut: (newRecord: CachedEventRecord, previous: CachedEventRecord | undefined) => void;
  noteDelete: (previous: CachedEventRecord | undefined) => void;
  /**
   * Write the ledger row. Callers schedule this from the last
   * put/delete's onsuccess so all deltas are recorded.
   */
  finalize: (ledgerStore: LedgerStoreLike) => void;
};

export const createLedgerTracker = (roomId: string): LedgerTracker => {
  const acc = createAccumulator();
  let baseline: LedgerBaseline | undefined;

  return {
    readBaseline: (ledgerStore, eventsStore, onReady) => {
      readOrBootstrapBaseline(ledgerStore, eventsStore, roomId, (result) => {
        baseline = result;
        onReady();
      });
    },
    notePut: (newRecord, previous) => {
      const previousBytes =
        previous && typeof previous.approxBytes === 'number' ? previous.approxBytes : 0;
      acc.bytesDelta += newRecord.approxBytes - previousBytes;
      if (!previous) acc.countDelta += 1;
      if (newRecord.ts > acc.latestActivityTsSeen) {
        acc.latestActivityTsSeen = newRecord.ts;
      }
    },
    noteDelete: (previous) => {
      if (!previous) return;
      acc.bytesDelta -= typeof previous.approxBytes === 'number' ? previous.approxBytes : 0;
      acc.countDelta -= 1;
    },
    finalize: (ledgerStore) => {
      if (!baseline) return;
      writeUpdatedLedger(ledgerStore, roomId, baseline, acc);
    },
  };
};

// ---------- Read-only accessor ----------

export const readLedgerSnapshot = async (db: IDBDatabase): Promise<CachedRoomLedgerRecord[]> => {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(ROOM_LEDGER_STORE, 'readonly');
    const store = transaction.objectStore(ROOM_LEDGER_STORE);
    const rows: CachedRoomLedgerRecord[] = [];
    const cursorRequest = store.openCursor();
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor) return;
      rows.push(cursor.value as CachedRoomLedgerRecord);
      cursor.continue();
    };
    cursorRequest.onerror = () => reject(cursorRequest.error);
    transaction.oncomplete = () => resolve(rows);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
};

/** The text cap includes essential sidecars but not optional media. */
export const readRoomTextBytes = async (sessionId: string, roomId: string): Promise<number> => {
  const db = await openCacheStore(sessionId);
  if (!db) return 0;
  return new Promise((resolve, reject) => {
    const txn = db.transaction([ROOM_LEDGER_STORE, ATTACHMENT_REFERENCES_STORE], 'readonly');
    const ledger = txn.objectStore(ROOM_LEDGER_STORE).get(roomId);
    const references = txn
      .objectStore(ATTACHMENT_REFERENCES_STORE)
      .index(ATTACHMENT_REFERENCES_BY_ROOM_INDEX)
      .getAll(roomId);
    txn.oncomplete = () => {
      const bytesByUri = new Map<string, number>();
      for (const row of references.result as CachedAttachmentReferenceRecord[]) {
        if (!row.mxcUri || !row.essential || row.status !== 'cached') continue;
        bytesByUri.set(row.mxcUri, Math.max(row.byteLength, bytesByUri.get(row.mxcUri) ?? 0));
      }
      const textBytes = (ledger.result as CachedRoomLedgerRecord | undefined)?.approxBytes ?? 0;
      resolve([...bytesByUri.values()].reduce((total, bytes) => total + bytes, textBytes));
    };
    txn.onabort = txn.onerror = () => reject(txn.error);
  });
};
