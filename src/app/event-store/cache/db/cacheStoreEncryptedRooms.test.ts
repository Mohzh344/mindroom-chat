import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import type { IEvent, MatrixEvent } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ThreadSummaryInfo } from '../../../matrix/protocol/threadSummary';
import { reportCacheWriteError, resetCacheHealthForTesting } from '../cacheHealth';
import * as cache from './index';
import { putLegacyRows } from './__tests__/legacyRows';
import {
  openCacheStore,
  resetCacheStoreForTesting,
  revokeCacheStoreWrites,
  revokeRoomCacheStoreWrites,
} from './cacheStoreDb';
import {
  clearThreadSummarySharedState,
  ensureThreadSummaryStateLoaded,
  getThreadSummaryStateSnapshot,
  storeThreadSummaryInState,
} from '../../threads/threadSummaryState';
import { registerEncryptedRoomCheck } from './cacheStoreEncryptedRooms';
import {
  EVENTS_STORE,
  META_STORE,
  THREAD_SUMMARIES_BY_ROOM_INDEX,
  THREAD_SUMMARIES_STORE,
  buildEventCacheKey,
  buildRedactedRelationMetaKey,
  buildSummaryCacheKey,
  type CachedMetaRecord,
  type CachedThreadSummaryRecord,
} from './cacheStoreSchema';

// Regression (P2-e2ee-F011): the offline cache keeps an encrypted room's events as ciphertext, but
// it kept the room's AI thread titles, read out of decrypted notices, in the clear.

vi.mock('./cacheStoreLegacyWipe', () => ({
  performLegacyDbWipe: vi.fn(async () => undefined),
}));

const SESSION_ID = 'encrypted-titles-session';
const SECURE = '!secure:example.org';
const PLAIN = '!plain:example.org';
const AGENT = '@helper_bot:example.org';
const TITLE = { summaryText: 'Quarterly budget review', generatedTs: 1, messageCount: 2 };

type ClearPayload = { type: string; content: Record<string, unknown> };

const readAll = async <T>(storeName: string): Promise<T[]> => {
  const db = (await openCacheStore(SESSION_ID))!;
  return new Promise((resolve, reject) => {
    const request = db.transaction(storeName, 'readonly').objectStore(storeName).getAll();
    request.onsuccess = () => resolve(request.result as T[]);
    request.onerror = () => reject(request.error);
  });
};

const storedTitles = () => readAll<{ roomId: string; summaryText: string }>(THREAD_SUMMARIES_STORE);
const storedMeta = () => readAll<CachedMetaRecord>(META_STORE);

const putLegacyTitle = async (roomId: string, threadRootId: string): Promise<void> => {
  const db = (await openCacheStore(SESSION_ID))!;
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(THREAD_SUMMARIES_STORE, 'readwrite');
    tx.objectStore(THREAD_SUMMARIES_STORE).put({
      ...TITLE,
      roomId,
      threadRootId,
      cacheKey: buildSummaryCacheKey(roomId, threadRootId),
      updatedAt: 1,
    } satisfies CachedThreadSummaryRecord);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
};

const redactSummary = (eventId: string): Promise<void> =>
  cache.saveRoomEventsToCache(SESSION_ID, SECURE, [
    {
      event_id: '$redaction',
      room_id: SECURE,
      sender: AGENT,
      type: 'm.room.redaction',
      origin_server_ts: 3000,
      redacts: eventId,
      content: { redacts: eventId },
    },
  ]);

const encEvent = (
  eventId: string,
  ts: number,
  threadRootId?: string,
  extra?: Partial<IEvent>
): Partial<IEvent> => ({
  event_id: eventId,
  room_id: SECURE,
  sender: AGENT,
  type: 'm.room.encrypted',
  origin_server_ts: ts,
  content: {
    algorithm: 'm.megolm.v1.aes-sha2',
    ciphertext: `cipher:${eventId}`,
    ...(threadRootId ? { 'm.relates_to': { rel_type: 'm.thread', event_id: threadRootId } } : {}),
  },
  ...extra,
});

const summaryClear = (
  text: string,
  ts = 1000,
  extraContent?: Record<string, unknown>
): ClearPayload => ({
  type: 'm.room.message',
  content: {
    msgtype: 'm.notice',
    body: text,
    'io.mindroom.thread_summary': {
      version: 1,
      summary: text,
      generated_at: new Date(ts).toISOString(),
    },
    ...extraContent,
  },
});

const makeDecryptor =
  (clearById: Map<string, ClearPayload | Error>, onDecrypt?: (event: MatrixEvent) => void) =>
  async (event: MatrixEvent) => {
    onDecrypt?.(event);
    const outcome = clearById.get(event.getId() ?? '');
    if (!outcome) return;
    await event.attemptDecryption({
      decryptEvent: async () => {
        if (outcome instanceof Error) throw outcome;
        return { clearEvent: outcome };
      },
    } as never);
  };

describe('thread titles in the offline cache', () => {
  let disposers: Array<() => void> = [];
  const register = (
    check: (roomId: string) => boolean,
    decrypt?: (event: MatrixEvent) => Promise<void>
  ) => {
    const dispose = registerEncryptedRoomCheck(SESSION_ID, check, decrypt);
    disposers.push(dispose);
    return dispose;
  };

  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory();
    disposers = [];
  });

  afterEach(() => {
    disposers.forEach((dispose) => dispose());
    clearThreadSummarySharedState(SESSION_ID);
    resetCacheHealthForTesting();
    resetCacheStoreForTesting();
    vi.restoreAllMocks();
  });

  it('writes a plain batch once and reads only the selected room through by_room', async () => {
    await cache.saveCachedThreadSummary(SESSION_ID, SECURE, '$other-root', TITLE);
    const transactions = vi.spyOn((await openCacheStore(SESSION_ID))!, 'transaction');
    const getAll = vi.spyOn(IDBIndex.prototype, 'getAll');
    const openCursor = vi.spyOn(IDBIndex.prototype, 'openCursor');
    const first = { ...TITLE, eventId: '$notice1', eventTs: 0, isManual: true };
    const second = { ...TITLE, summaryText: 'Release notes' };
    await cache.saveCachedThreadSummaries(
      SESSION_ID,
      PLAIN,
      new Map<string, ThreadSummaryInfo>([
        ['$root1', first],
        ['$root2', second],
        ['$no-text', { eventId: '$notice3' }],
      ])
    );

    expect(await cache.loadCachedThreadSummaries(SESSION_ID, PLAIN)).toEqual(
      new Map<string, ThreadSummaryInfo>([
        ['$root1', first],
        ['$root2', second],
      ])
    );
    expect(transactions.mock.calls).toEqual([
      [THREAD_SUMMARIES_STORE, 'readwrite'],
      [THREAD_SUMMARIES_STORE, 'readonly'],
    ]);
    expect(getAll.mock.calls).toEqual([[PLAIN]]);
    expect(getAll.mock.contexts[0]).toMatchObject({ name: THREAD_SUMMARIES_BY_ROOM_INDEX });
    expect(openCursor).not.toHaveBeenCalled();
  });

  it('keep the titles of an encrypted room off disk and delete what an older version kept', async () => {
    // An older version, which had no check, kept the title in the clear.
    await cache.saveCachedThreadSummary(SESSION_ID, SECURE, '$old', TITLE);
    expect((await storedTitles()).map((record) => record.roomId)).toEqual([SECURE]);

    const forget = register((roomId) => roomId === SECURE);
    const transactions = vi.spyOn((await openCacheStore(SESSION_ID))!, 'transaction');
    expect((await cache.loadCachedThreadSummaries(SESSION_ID, SECURE)).size).toBe(0);
    expect(transactions.mock.calls).toEqual([
      [[META_STORE, THREAD_SUMMARIES_STORE], 'readonly'],
      [THREAD_SUMMARIES_STORE, 'readwrite'],
    ]);
    expect(await storedTitles()).toEqual([]);

    await cache.saveCachedThreadSummary(SESSION_ID, SECURE, '$new', TITLE);
    await cache.saveCachedThreadSummary(SESSION_ID, PLAIN, '$plain', TITLE);
    expect((await storedTitles()).map((record) => record.roomId)).toEqual([PLAIN]);
    expect((await cache.loadCachedThreadSummaries(SESSION_ID, PLAIN)).get('$plain')).toMatchObject(
      TITLE
    );

    // Once the session's client is gone, nothing is known to be encrypted.
    forget();
    await cache.saveCachedThreadSummary(SESSION_ID, SECURE, '$later', TITLE);
    expect((await storedTitles()).map((record) => record.roomId).sort()).toEqual([PLAIN, SECURE]);
  });

  it('round-trips pointers past 32 newer replies with no plaintext in meta or thread_summaries', async () => {
    const clearById = new Map<string, ClearPayload>([
      ['$sum-alpha', summaryClear('Lantern sprint notes', 1000)],
      [
        '$sum-inner',
        summaryClear('Harbor logistics plan', 1500, {
          'm.relates_to': { rel_type: 'm.thread', event_id: '$root-inner' },
        }),
      ],
    ]);
    const staleDispose = register((roomId) => roomId === SECURE);
    register((roomId) => roomId === SECURE, makeDecryptor(clearById));
    staleDispose();

    const replies = Array.from({ length: 35 }, (_, i) =>
      encEvent(`$reply-${i}`, 2000 + i, '$root-alpha')
    );
    await cache.saveThreadEventsToCache(SESSION_ID, SECURE, '$root-alpha', [
      encEvent('$sum-alpha', 1000, '$root-alpha'),
      ...replies,
    ]);
    await cache.saveThreadEventsToCache(SESSION_ID, SECURE, '$root-inner', [
      encEvent('$sum-inner', 1500),
    ]);
    const tail = await cache.loadLatestCachedThreadEventsBatch(
      SESSION_ID,
      SECURE,
      ['$root-alpha'],
      32
    );
    expect(tail.get('$root-alpha')?.events.map((e) => e.event_id)).not.toContain('$sum-alpha');

    // The first save saw no legacy titles. Another tab can still add them afterwards.
    await cache.saveCachedThreadSummary(SESSION_ID, SECURE, '$earlier-root', {
      eventId: '$earlier-notice',
    });
    await putLegacyTitle(SECURE, '$old');
    await putLegacyTitle(PLAIN, '$old');
    const transactions = vi.spyOn((await openCacheStore(SESSION_ID))!, 'transaction');
    const getAllKeys = vi.spyOn(IDBIndex.prototype, 'getAllKeys');
    const openCursor = vi.spyOn(IDBIndex.prototype, 'openCursor');
    await cache.saveCachedThreadSummaries(
      SESSION_ID,
      SECURE,
      new Map([
        ['$root-alpha', { summaryText: 'Lantern sprint notes', eventId: '$sum-alpha' }],
        ['$root-inner', { summaryText: 'Harbor logistics plan', eventId: '$sum-inner' }],
      ])
    );

    expect(transactions.mock.calls).toEqual([[[THREAD_SUMMARIES_STORE, META_STORE], 'readwrite']]);
    expect(getAllKeys.mock.calls).toEqual([[SECURE]]);
    expect(getAllKeys.mock.contexts[0]).toMatchObject({ name: THREAD_SUMMARIES_BY_ROOM_INDEX });
    expect(openCursor).not.toHaveBeenCalled();
    expect((await storedTitles()).map((row) => row.roomId)).toEqual([PLAIN]);
    const meta = await storedMeta();
    expect(meta).toContainEqual(
      expect.objectContaining({
        metaKey: `${SECURE}|__threadSummary:%24root-alpha`,
        scope: '__threadSummary:%24root-alpha',
        summaryEventId: '$sum-alpha',
      })
    );
    expect(JSON.stringify(meta)).not.toMatch(/Lantern|Harbor/);

    const loaded = await cache.loadCachedThreadSummaries(SESSION_ID, SECURE);
    expect(loaded.get('$root-alpha')).toMatchObject({
      summaryText: 'Lantern sprint notes',
      eventId: '$sum-alpha',
      eventTs: 1000,
    });
    expect(loaded.get('$root-inner')?.summaryText).toBe('Harbor logistics plan');
  });

  it.each(['invalid', 'write-gated', 'lease-revoked'] as const)(
    'scrubs legacy plaintext even when the encrypted batch is %s',
    async (mode) => {
      await putLegacyTitle(SECURE, '$old');
      register((roomId) => roomId === SECURE);
      if (mode === 'write-gated') {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        reportCacheWriteError('test', new DOMException('quota', 'QuotaExceededError'));
      }
      const batch = cache.saveCachedThreadSummaries(
        SESSION_ID,
        SECURE,
        new Map([['$root1', { ...TITLE, eventId: mode === 'invalid' ? '~local' : '$notice1' }]])
      );
      if (mode === 'lease-revoked') revokeRoomCacheStoreWrites(SESSION_ID, SECURE);
      await batch;
      expect(await storedTitles()).toEqual([]);
      expect((await storedMeta()).some((row) => row.summaryEventId)).toBe(false);
    }
  );

  it('keeps no plaintext if the combined transaction aborts during pointer writes', async () => {
    await putLegacyTitle(SECURE, '$old');
    register((roomId) => roomId === SECURE);
    const put = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      row: unknown
    ) {
      const request = put.call(this, row);
      if (this.name === META_STORE) {
        request.addEventListener('success', () => this.transaction.abort());
      }
      return request;
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await cache.saveCachedThreadSummary(SESSION_ID, SECURE, '$root1', { eventId: '$notice1' });
    expect(await storedTitles()).toEqual([]);
    expect((await storedMeta()).some((row) => row.summaryEventId)).toBe(false);
  });

  it('does not open an events transaction when every pointer is redacted or invalid', async () => {
    register((roomId) => roomId === SECURE);
    await cache.saveCachedThreadSummary(SESSION_ID, SECURE, '$root1', { eventId: '$notice1' });
    await redactSummary('$notice1');
    const db = (await openCacheStore(SESSION_ID))!;
    const transaction = db.transaction(META_STORE, 'readwrite');
    transaction.objectStore(META_STORE).put({
      metaKey: `${SECURE}|__threadSummary:%24root2`,
      roomId: SECURE,
      scope: '__threadSummary:%24root2',
      summaryEventId: '~local',
      updatedAt: 1,
    } satisfies CachedMetaRecord);
    const transactions = vi.spyOn(db, 'transaction');
    expect((await cache.loadCachedThreadSummaries(SESSION_ID, SECURE)).size).toBe(0);
    expect(transactions.mock.calls).toEqual([[[META_STORE, THREAD_SUMMARIES_STORE], 'readonly']]);
  });

  it('reads at most 32 notices per transaction and respects redaction between the read phases', async () => {
    const roots = Array.from({ length: 34 }, (_, i) => `$root${String(i).padStart(2, '0')}`);
    const first = roots[0]!;
    const last = roots.at(-1)!;
    const eventId = (id: string) => `${id}-notice`;
    const decrypt = vi.fn(makeDecryptor(new Map([[eventId(first), summaryClear('Cached title')]])));
    register((roomId) => roomId === SECURE, decrypt);
    await putLegacyRows(SESSION_ID, SECURE, {
      events: [first, last].map((scope) => ({
        scope,
        rawEvent: encEvent(eventId(scope), 1000, scope),
      })),
    });
    await cache.saveCachedThreadSummaries(
      SESSION_ID,
      SECURE,
      new Map(roots.map((id) => [id, { eventId: eventId(id) }]))
    );

    const db = (await openCacheStore(SESSION_ID))!;
    const transaction = db.transaction.bind(db);
    const transactions = vi.spyOn(db, 'transaction').mockImplementationOnce((stores, mode) => {
      const read = transaction(stores, mode);
      // Queue the durable marker after the pointer scan and before the event reads.
      transaction(META_STORE, 'readwrite')
        .objectStore(META_STORE)
        .put({
          metaKey: buildRedactedRelationMetaKey(SECURE, eventId(last)),
        });
      return read;
    });
    const get = vi.spyOn(IDBObjectStore.prototype, 'get');
    expect([...(await cache.loadCachedThreadSummaries(SESSION_ID, SECURE)).keys()]).toEqual([
      first,
    ]);
    expect(decrypt).toHaveBeenCalledTimes(1);
    expect(transactions.mock.calls).toEqual([
      [[META_STORE, THREAD_SUMMARIES_STORE], 'readonly'],
      [[META_STORE, EVENTS_STORE], 'readonly'],
      [[META_STORE, EVENTS_STORE], 'readonly'],
    ]);
    const eventReads = new Map<IDBTransaction, number>();
    for (const store of get.mock.contexts as IDBObjectStore[]) {
      if (store.name !== EVENTS_STORE) continue;
      eventReads.set(store.transaction, (eventReads.get(store.transaction) ?? 0) + 1);
    }
    expect([...eventReads.values()]).toEqual([32, 1]);
  });

  it('applies same-sender encrypted m.replace edits and ignores cross-sender, redacted, or unreadable edits', async () => {
    const editPayload = (targetId: string, text: string): ClearPayload => ({
      type: 'm.room.message',
      content: {
        msgtype: 'm.notice',
        body: `* ${text}`,
        'm.new_content': summaryClear(text, 2000).content,
        'm.relates_to': { rel_type: 'm.replace', event_id: targetId },
      },
    });
    const clearById = new Map<string, ClearPayload | Error>([
      ['$sum-ed', summaryClear('Initial cedar draft')],
      ['$ed-ok', editPayload('$sum-ed', 'Final cedar itinerary')],
      ['$sum-x', summaryClear('Original maple title')],
      ['$ed-x', editPayload('$sum-x', 'Spoofed title')],
      ['$sum-red', summaryClear('Original birch title')],
      ['$sum-bad', summaryClear('Original willow title')],
      ['$ed-bad', new Error('missing key')],
    ]);
    const observedRooms = new Map<string, string | undefined>();
    register(
      (roomId) => roomId === SECURE,
      makeDecryptor(clearById, (e) => observedRooms.set(e.getId() ?? '', e.getRoomId()))
    );
    const withEdit = (id: string, sender = AGENT, redacted = false) => ({
      unsigned: {
        'm.relations': {
          'm.replace': {
            event_id: id,
            sender,
            type: 'm.room.encrypted',
            origin_server_ts: 2000,
            content: { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: `cipher:${id}` },
            ...(redacted ? { unsigned: { redacted_because: { event_id: '$red' } } } : {}),
          },
        },
      },
    });
    const cases: Array<[string, string, Partial<IEvent>]> = [
      ['$r-ed', '$sum-ed', withEdit('$ed-ok')],
      ['$r-x', '$sum-x', withEdit('$ed-x', '@other:example.org')],
      ['$r-red', '$sum-red', withEdit('$ed-red', AGENT, true)],
      ['$r-bad', '$sum-bad', withEdit('$ed-bad')],
    ];
    for (const [root, sumId, extra] of cases) {
      await cache.saveThreadEventsToCache(SESSION_ID, SECURE, root, [
        encEvent(sumId, 1000, root, extra),
      ]);
      await cache.saveCachedThreadSummary(SESSION_ID, SECURE, root, { eventId: sumId });
    }

    const loaded = await cache.loadCachedThreadSummaries(SESSION_ID, SECURE);
    expect(observedRooms.get('$ed-ok')).toBe(SECURE);
    expect(loaded.get('$r-ed')).toMatchObject({
      summaryText: 'Final cedar itinerary',
      eventTs: 2000,
      eventId: '$sum-ed',
      replacingEventId: '$ed-ok',
    });
    expect(loaded.get('$r-x')).toMatchObject({
      summaryText: 'Original maple title',
      eventTs: 1000,
      eventId: '$sum-x',
    });
    expect(loaded.get('$r-x')?.replacingEventId).toBeUndefined();
    expect(loaded.get('$r-red')).toMatchObject({
      summaryText: 'Original birch title',
      eventTs: 1000,
      eventId: '$sum-red',
    });
    expect(loaded.get('$r-red')?.replacingEventId).toBeUndefined();
    expect(loaded.get('$r-bad')).toMatchObject({
      summaryText: 'Original willow title',
      eventTs: 1000,
      eventId: '$sum-bad',
    });
    expect(loaded.get('$r-bad')?.replacingEventId).toBeUndefined();
  });

  it('omits redacted notices and skips saving pointers for known-redacted event IDs', async () => {
    const clearById = new Map<string, ClearPayload>([
      ['$sum-live', summaryClear('Kept pine notes')],
      ['$sum-redacted', summaryClear('Redacted secret', 2000)],
      ['$sum-tomb', summaryClear('Tombstone secret', 2000)],
    ]);
    register((roomId) => roomId === SECURE, makeDecryptor(clearById));

    await cache.saveThreadEventsToCache(SESSION_ID, SECURE, '$r-live', [
      encEvent('$sum-live', 1000, '$r-live'),
    ]);
    await cache.saveThreadEventsToCache(SESSION_ID, SECURE, '$r-tomb', [
      encEvent('$sum-tomb', 2000, '$r-tomb', {
        unsigned: {
          redacted_because: {
            event_id: '$red-1',
            room_id: SECURE,
            sender: AGENT,
            type: 'm.room.redaction',
            origin_server_ts: 2500,
            content: {},
            unsigned: {},
          },
        },
      }),
    ]);
    await cache.saveCachedThreadSummary(SESSION_ID, SECURE, '$r-live', { eventId: '$sum-live' });
    await cache.saveCachedThreadSummary(SESSION_ID, SECURE, '$r-tomb', { eventId: '$sum-tomb' });
    await redactSummary('$sum-redacted');
    await cache.saveCachedThreadSummary(SESSION_ID, SECURE, '$r-live', {
      eventId: '$sum-redacted',
    });
    await cache.saveCachedThreadSummary(SESSION_ID, SECURE, '$r-new-red', {
      eventId: '$sum-redacted',
    });

    const loaded = await cache.loadCachedThreadSummaries(SESSION_ID, SECURE);
    expect(loaded.get('$r-live')?.summaryText).toBe('Kept pine notes');
    expect(loaded.has('$r-tomb')).toBe(false);
    expect(
      (await storedMeta()).some((row) => row.metaKey === `${SECURE}|__threadSummary:%24r-new-red`)
    ).toBe(false);
  });

  it('keeps pointers across missing rows or decryption failures and ignores ID-less or local-echo saves', async () => {
    const clearById = new Map<string, ClearPayload | Error>([
      ['$sum-locked', new Error('key pending')],
    ]);
    register((roomId) => roomId === SECURE, makeDecryptor(clearById));

    await cache.saveThreadEventsToCache(SESSION_ID, SECURE, '$r-locked', [
      encEvent('$sum-locked', 1000, '$r-locked'),
    ]);
    await cache.saveCachedThreadSummary(SESSION_ID, SECURE, '$r-locked', {
      eventId: '$sum-locked',
    });
    await cache.saveCachedThreadSummary(SESSION_ID, SECURE, '$r-missing', {
      eventId: '$sum-missing',
    });
    // ID-less and local-echo candidates must not overwrite existing pointers.
    await cache.saveCachedThreadSummary(SESSION_ID, SECURE, '$r-locked', { summaryText: 'No ID' });
    await cache.saveCachedThreadSummary(SESSION_ID, SECURE, '$r-locked', {
      summaryText: 'Local echo',
      eventId: '~local-1',
    });

    expect((await cache.loadCachedThreadSummaries(SESSION_ID, SECURE)).size).toBe(0);
    expect(
      (await storedMeta())
        .map((r) => r.summaryEventId)
        .filter(Boolean)
        .sort()
    ).toEqual(['$sum-locked', '$sum-missing']);

    clearById.set('$sum-locked', summaryClear('Unlocked juniper title'));
    clearById.set('$sum-missing', summaryClear('Synced spruce title', 1100));
    await cache.saveThreadEventsToCache(SESSION_ID, SECURE, '$r-missing', [
      encEvent('$sum-missing', 1100, '$r-missing'),
    ]);

    const loaded = await cache.loadCachedThreadSummaries(SESSION_ID, SECURE);
    expect(loaded.get('$r-locked')?.summaryText).toBe('Unlocked juniper title');
    expect(loaded.get('$r-missing')?.summaryText).toBe('Synced spruce title');
  });

  it('honors revoked write leases, rejects invalid targets, and clears pointers on whole-room eviction', async () => {
    const clearById = new Map<string, ClearPayload>([
      ['$sum-good', summaryClear('Aspen review notes')],
      ['$sum-xroom', summaryClear('Foreign room title')],
      ['$sum-wrong', summaryClear('Other thread title')],
      [
        '$msg-plain',
        {
          type: 'm.room.message',
          content: {
            msgtype: 'm.text',
            body: 'Regular reply',
            'm.relates_to': { rel_type: 'm.thread', event_id: '$r-plain' },
          },
        },
      ],
    ]);
    let releaseDecrypt: (() => void) | undefined;
    let holdNextDecrypt = false;
    const baseDecrypt = makeDecryptor(clearById);
    register(
      (roomId) => roomId === SECURE,
      async (event) => {
        if (holdNextDecrypt) {
          holdNextDecrypt = false;
          await new Promise<void>((resolve) => {
            releaseDecrypt = resolve;
          });
        }
        await baseDecrypt(event);
      }
    );

    const blocked = cache.saveCachedThreadSummary(SESSION_ID, SECURE, '$r-blocked', {
      eventId: '$sum-blocked',
    });
    revokeRoomCacheStoreWrites(SESSION_ID, SECURE);
    await blocked;
    expect(
      (await storedMeta()).some((r) => r.metaKey === `${SECURE}|__threadSummary:%24r-blocked`)
    ).toBe(false);

    await cache.saveThreadEventsToCache(SESSION_ID, SECURE, '$r-good', [
      encEvent('$sum-good', 1000, '$r-good'),
    ]);
    await cache.saveThreadEventsToCache(SESSION_ID, SECURE, '$r-wrong', [
      encEvent('$sum-wrong', 1000, '$r-other'),
    ]);
    await cache.saveThreadEventsToCache(SESSION_ID, SECURE, '$r-plain', [
      encEvent('$msg-plain', 1000, '$r-plain'),
    ]);
    const db = (await openCacheStore(SESSION_ID))!;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(EVENTS_STORE, 'readwrite');
      tx.objectStore(EVENTS_STORE).put({
        cacheKey: buildEventCacheKey(SECURE, '$r-xroom', '$sum-xroom'),
        roomId: SECURE,
        scope: '$r-xroom',
        eventId: '$sum-xroom',
        ts: 1000,
        approxBytes: 100,
        rawEvent: encEvent('$sum-xroom', 1000, '$r-xroom', { room_id: '!other:example.org' }),
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    for (const [root, id] of [
      ['$r-good', '$sum-good'],
      ['$r-xroom', '$sum-xroom'],
      ['$r-wrong', '$sum-wrong'],
      ['$r-plain', '$msg-plain'],
    ] as const) {
      await cache.saveCachedThreadSummary(SESSION_ID, SECURE, root, { eventId: id });
    }

    // Revoking lease mid-decryption discards in-flight load results.
    holdNextDecrypt = true;
    const pending = cache.loadCachedThreadSummaries(SESSION_ID, SECURE);
    await vi.waitFor(() => expect(releaseDecrypt).toBeDefined());
    revokeRoomCacheStoreWrites(SESSION_ID, SECURE);
    releaseDecrypt!();
    expect((await pending).size).toBe(0);

    // Without revocation, only the valid same-room, matching-thread summary survives.
    const loaded = await cache.loadCachedThreadSummaries(SESSION_ID, SECURE);
    expect([...loaded.keys()]).toEqual(['$r-good']);
    expect(loaded.get('$r-good')?.summaryText).toBe('Aspen review notes');

    // Whole-room eviction removes the pointer rows too.
    await cache.clearRoomCachedContent(SESSION_ID, SECURE);
    expect((await storedMeta()).some((r) => r.roomId === SECURE && r.summaryEventId)).toBe(false);
  });

  it('does not flush queued live titles in plaintext when account switch revokes the load lease', async () => {
    const clearById = new Map<string, ClearPayload>([
      ['$sum-slow', summaryClear('Cached encrypted title', 1000)],
    ]);
    let releaseDecrypt: (() => void) | undefined;
    const baseDecrypt = makeDecryptor(clearById);
    const forget = register(
      (roomId) => roomId === SECURE,
      async (event) => {
        await new Promise<void>((resolve) => {
          releaseDecrypt = resolve;
        });
        await baseDecrypt(event);
      }
    );

    await cache.saveThreadEventsToCache(SESSION_ID, SECURE, '$r-slow', [
      encEvent('$sum-slow', 1000, '$r-slow'),
    ]);
    await cache.saveCachedThreadSummary(SESSION_ID, SECURE, '$r-slow', {
      eventId: '$sum-slow',
    });

    const pending = ensureThreadSummaryStateLoaded(SESSION_ID, SECURE);
    await vi.waitFor(() => expect(releaseDecrypt).toBeDefined());

    storeThreadSummaryInState(SESSION_ID, SECURE, '$r-live', {
      summaryText: 'Queued encrypted live title',
      eventId: '$sum-live',
      eventTs: 2000,
    });

    // Simulate syncEngine.stop() on account switch: revoke session writes and drop encryption check.
    revokeCacheStoreWrites(SESSION_ID);
    forget();
    releaseDecrypt!();
    await pending;
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(await storedTitles()).toEqual([]);
    expect(getThreadSummaryStateSnapshot(SESSION_ID, SECURE).has('$r-slow')).toBe(false);
  });
});
