import {
  isDeepTraceRecording,
  recordDeepTraceEvent,
  type CacheTransactionOperation,
  type DeepTraceData,
} from '../../../diagnostics/deepTrace';
import { registerMemoryGauge } from '../../../diagnostics/memorySampler';

// An iPhone export showed every cache read hanging after a long suspension while the
// deep trace's own IndexedDB kept working, with nothing recorded about the cache
// database. These events record only operations that stall, so the next export shows
// whether opening the database or a transaction stopped, and which ones were still open.

/** A cache open or transaction still running after this long is recorded as stalled. */
export const CACHE_STALL_MS = 5_000;

type OpenTransaction = { startedAt: number; readwrite: boolean };
type OpenTransactions = Map<IDBTransaction, OpenTransaction>;
const operationByTransaction = new WeakMap<IDBTransaction, CacheTransactionOperation>();

export const openCacheWriteTransaction = (
  db: IDBDatabase,
  stores: string | string[],
  operation: CacheTransactionOperation
): IDBTransaction => {
  const transaction = db.transaction(stores, 'readwrite');
  if (isDeepTraceRecording()) operationByTransaction.set(transaction, operation);
  return transaction;
};

const elapsed = (startedAt: number): number => Math.round(performance.now() - startedAt);

// Fixed schema names only, even if an unexpected store exists on a cache connection.
const CACHE_STORES =
  'attachments attachment_references embedded_events events meta room_ledger thread_summaries'.split(
    ' '
  );
const storeFields = (transaction: IDBTransaction): DeepTraceData =>
  Object.fromEntries(
    CACHE_STORES.filter((store) => transaction.objectStoreNames.contains(store)).map((store) => [
      store,
      true,
    ])
  );

const contentionFields = (openTransactions: OpenTransactions): DeepTraceData => {
  let oldestStartedAt = performance.now();
  let openReadwrite = 0;
  openTransactions.forEach((transaction) => {
    oldestStartedAt = Math.min(oldestStartedAt, transaction.startedAt);
    if (transaction.readwrite) openReadwrite += 1;
  });
  return {
    open: openTransactions.size,
    open_readwrite: openReadwrite,
    oldest_open_ms: elapsed(oldestStartedAt),
  };
};

/** Records an open that has not settled after CACHE_STALL_MS, and how a stalled open ended. */
export const traceCacheStoreOpen = (opening: Promise<IDBDatabase | undefined>): void => {
  if (!isDeepTraceRecording()) return;
  const startedAt = performance.now();
  let stalled = false;
  const timer = setTimeout(() => {
    stalled = true;
    recordDeepTraceEvent('storage.cache.open_stalled');
  }, CACHE_STALL_MS);
  const settle = (ok: boolean, blocked: boolean) => {
    clearTimeout(timer);
    if (stalled) {
      recordDeepTraceEvent('storage.cache.open_settled', {
        duration_ms: elapsed(startedAt),
        ok,
        blocked,
      });
    }
  };
  opening.then(
    (db) => settle(!!db, false),
    (error: unknown) =>
      settle(false, error instanceof Error && error.name === 'CacheStoreBlockedError')
  );
};

/**
 * Every cache transaction starts on its connection, so watch them there. Each account has
 * its own cache database, so open counts cover only this connection's transactions. Returns the
 * function that takes the connection's count out of memory samples, for when it closes.
 */
export const traceCacheTransactions = (db: IDBDatabase): (() => void) => {
  // Resolve the inherited method per call, so it stays the browser's (or a test's) current one.
  const inherited = Object.getPrototypeOf(db) as IDBDatabase;
  const openTransactions: OpenTransactions = new Map();
  // The newest connection is the signed-in account's; an older one's count would be stale.
  const unregisterGauge = registerMemoryGauge(
    'cache_open_transactions',
    () => openTransactions.size
  );
  db.transaction = (
    storeNames: string | string[],
    mode?: IDBTransactionMode,
    options?: IDBTransactionOptions
  ) => {
    const transaction = inherited.transaction.call(db, storeNames, mode, options);
    if (!isDeepTraceRecording()) return transaction;
    const readwrite = transaction.mode === 'readwrite';
    const startedAt = performance.now();
    openTransactions.set(transaction, { startedAt, readwrite });
    let firstRequest: DeepTraceData | undefined;
    // Native IDB has no queue-start signal. This includes queueing, request execution and
    // delivery of the first non-cancelled completion event to the main thread.
    const observe = (event: Event) => {
      const request = event.target;
      if (!(request instanceof IDBRequest) || request.error?.name === 'AbortError') return;
      firstRequest = {
        first_request_delay_ms: elapsed(startedAt),
        first_request_on_index: request.source instanceof IDBIndex,
      };
      stopObserving();
    };
    const stopObserving = () => {
      transaction.removeEventListener('success', observe, true);
      transaction.removeEventListener('error', observe, true);
    };
    transaction.addEventListener('success', observe, true);
    transaction.addEventListener('error', observe, true);
    const fields = () => {
      const operation = operationByTransaction.get(transaction);
      return {
        readwrite,
        ...storeFields(transaction),
        ...(operation && { operation }),
        first_request_delay_ms: null,
        ...firstRequest,
      };
    };
    let stalled = false;
    const timer = setTimeout(() => {
      stalled = true;
      recordDeepTraceEvent('storage.cache.transaction_stalled', {
        ...fields(),
        ...contentionFields(openTransactions),
      });
    }, CACHE_STALL_MS);
    const settle = (event: Event) => {
      clearTimeout(timer);
      openTransactions.delete(transaction);
      if (!firstRequest) stopObserving();
      transaction.removeEventListener('complete', settle);
      transaction.removeEventListener('abort', settle);
      if (stalled) {
        recordDeepTraceEvent('storage.cache.transaction_settled', {
          ...fields(),
          duration_ms: elapsed(startedAt),
          aborted: event.type === 'abort',
        });
      }
    };
    transaction.addEventListener('complete', settle);
    transaction.addEventListener('abort', settle);
    return transaction;
  };
  return unregisterGauge;
};

/** The browser or another tab closed the cache connection. */
export const traceCacheStoreClose = (versionChange: boolean): void => {
  recordDeepTraceEvent('storage.cache.close', { version_change: versionChange });
};
