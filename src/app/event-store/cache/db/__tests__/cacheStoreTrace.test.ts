import 'fake-indexeddb/auto';
import { forceCloseDatabase } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { isDeepTraceRecording, recordDeepTraceEvent } from '../../../../diagnostics/deepTrace';
import { deleteCacheStoreDb, openCacheStore } from '../cacheStoreDb';
import { EVENTS_BY_SCOPE_TS_INDEX } from '../cacheStoreSchema';
import { CACHE_STALL_MS, openCacheWriteTransaction } from '../cacheStoreTrace';
import { sampleMemory } from '../../../../diagnostics/memorySampler';

vi.mock('../../../../diagnostics/deepTrace', () => ({
  isDeepTraceRecording: vi.fn(() => true),
  recordDeepTraceEvent: vi.fn(),
}));

const sessionId = 'cache-trace';
const otherSessionId = 'cache-trace-other';
const record = vi.mocked(recordDeepTraceEvent);
const settled = (transaction: IDBTransaction) =>
  new Promise<void>((resolve) => {
    transaction.addEventListener('complete', () => resolve(), { once: true });
  });

afterEach(async () => {
  vi.useRealTimers();
  vi.mocked(isDeepTraceRecording).mockReturnValue(true);
  await deleteCacheStoreDb(sessionId);
  await deleteCacheStoreDb(otherSessionId);
  record.mockClear();
});

it('separates delays before and after the first IndexedDB request completion', async () => {
  const db = (await openCacheStore(sessionId))!;
  // IndexedDB runs on setImmediate. Advance only the trace's clock, not the request queue.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const write = openCacheWriteTransaction(db, ['events', 'meta'], 'save_room_events');
  const read = db.transaction('events', 'readonly');
  const firstWrite = write.objectStore('meta').get('fixture');
  const firstRead = read.objectStore('events').index(EVENTS_BY_SCOPE_TS_INDEX).count();
  vi.advanceTimersByTime(100);
  firstWrite.onsuccess = () => {
    vi.advanceTimersByTime(CACHE_STALL_MS - 100);
    vi.advanceTimersByTime(200);
  };
  firstRead.onsuccess = () => vi.advanceTimersByTime(150);
  await Promise.all([settled(write), settled(read)]);

  const open = { open: 2, open_readwrite: 1, oldest_open_ms: CACHE_STALL_MS };
  const writeScope = { readwrite: true, events: true, meta: true, operation: 'save_room_events' };
  const readScope = { readwrite: false, events: true };
  const writeRequest = { first_request_delay_ms: 100, first_request_on_index: false };
  expect(record.mock.calls).toEqual([
    ['storage.cache.transaction_stalled', { ...writeScope, ...open, ...writeRequest }],
    ['storage.cache.transaction_stalled', { ...readScope, ...open, first_request_delay_ms: null }],
    [
      'storage.cache.transaction_settled',
      { ...writeScope, ...writeRequest, duration_ms: CACHE_STALL_MS + 200, aborted: false },
    ],
    [
      'storage.cache.transaction_settled',
      {
        ...readScope,
        first_request_delay_ms: CACHE_STALL_MS + 200,
        first_request_on_index: true,
        duration_ms: CACHE_STALL_MS + 350,
        aborted: false,
      },
    ],
  ]);
});

it('does not treat cancellation of a queued request as a completion', async () => {
  const db = (await openCacheStore(sessionId))!;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const read = db.transaction('events');
  read.objectStore('events').get('fixture');
  const aborted = new Promise<void>((resolve) => {
    read.addEventListener('abort', () => resolve(), { once: true });
  });
  vi.advanceTimersByTime(CACHE_STALL_MS);
  read.abort();
  await aborted;
  expect(record).toHaveBeenLastCalledWith(
    'storage.cache.transaction_settled',
    expect.objectContaining({ aborted: true, first_request_delay_ms: null })
  );
});

it("counts the newest connection's open transactions in memory samples", async () => {
  const db = (await openCacheStore(sessionId))!;
  const read = db.transaction('events', 'readonly');
  const openCount = () => {
    record.mockClear();
    sampleMemory('interval');
    return record.mock.calls.find(([name]) => name === 'memory.sample')?.[1]
      ?.cache_open_transactions;
  };

  expect(openCount()).toBe(1);
  await settled(read);
  expect(openCount()).toBe(0);
});

it("drops a connection's count from memory samples once it closes or is deleted", async () => {
  const sampledCount = () => {
    record.mockClear();
    sampleMemory('interval');
    return record.mock.calls.find(([name]) => name === 'memory.sample')?.[1]
      ?.cache_open_transactions;
  };
  const db = (await openCacheStore(sessionId))!;
  expect(sampledCount()).toBe(0);
  const closed = new Promise<void>((resolve) => {
    db.addEventListener('close', () => resolve(), { once: true });
  });
  forceCloseDatabase(db as unknown as Parameters<typeof forceCloseDatabase>[0]);
  await closed;
  expect(sampledCount()).toBeUndefined();

  await openCacheStore(otherSessionId);
  expect(sampledCount()).toBe(0);
  await deleteCacheStoreDb(otherSessionId);
  expect(sampledCount()).toBeUndefined();
});

it('records nothing for cache transactions that finish in time', async () => {
  const db = (await openCacheStore(sessionId))!;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await settled(db.transaction('events', 'readonly'));
  vi.advanceTimersByTime(CACHE_STALL_MS);

  expect(record).not.toHaveBeenCalled();
});

it('counts only the open transactions of the stalled transaction’s account', async () => {
  const db = (await openCacheStore(sessionId))!;
  const other = (await openCacheStore(otherSessionId))!;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const read = db.transaction('events', 'readonly');
  const otherWrite = other.transaction('events', 'readwrite');
  vi.advanceTimersByTime(CACHE_STALL_MS);

  const counts = record.mock.calls.map(([, data]) => [data?.open, data?.open_readwrite]);
  expect(counts).toEqual([
    [1, 0],
    [1, 1],
  ]);
  await Promise.all([settled(read), settled(otherWrite)]);
});

it('tracks no cache transactions while the deep trace is off', async () => {
  const db = (await openCacheStore(sessionId))!;
  vi.mocked(isDeepTraceRecording).mockReturnValue(false);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const read = db.transaction('events', 'readonly');
  vi.advanceTimersByTime(CACHE_STALL_MS);
  await settled(read);

  expect(record).not.toHaveBeenCalled();
});

it('records a cache connection that the browser closes', async () => {
  const db = (await openCacheStore(sessionId))!;
  const closed = new Promise<void>((resolve) => {
    db.addEventListener('close', () => resolve(), { once: true });
  });
  forceCloseDatabase(db as unknown as Parameters<typeof forceCloseDatabase>[0]);
  await closed;

  expect(record).toHaveBeenCalledWith('storage.cache.close', { version_change: false });
});

it('records a cache open that stalls and how it ends', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const request = {} as IDBOpenDBRequest;
  const open = vi.spyOn(indexedDB, 'open').mockReturnValue(request);
  try {
    const opening = openCacheStore(sessionId).catch(() => undefined);
    vi.advanceTimersByTime(CACHE_STALL_MS);
    expect(record).toHaveBeenCalledWith('storage.cache.open_stalled');

    request.onblocked?.call(request, {} as IDBVersionChangeEvent);
    await opening;
    expect(record).toHaveBeenLastCalledWith('storage.cache.open_settled', {
      duration_ms: expect.any(Number),
      ok: false,
      blocked: true,
    });
  } finally {
    open.mockRestore();
  }
});
