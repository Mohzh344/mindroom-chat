import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { createClient, MatrixEvent, Room, type IEvent } from 'matrix-js-sdk';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { createSessionId } from '../../matrix/session/sessions';
import { createEnginePersistFacade } from '../engine/enginePersistFacade';
import {
  persistRoomChunkWithPreferLive,
  persistRoomEventCacheSnapshot,
  persistThreadEventCacheSnapshotCommitted,
} from './eventRepository';
import {
  prefetchEventAttachments,
  hydrateCachedLongText,
  clearAttachmentRepositoryMemory,
} from './attachmentRepository';
import { getEventAttachmentOwner } from '../../matrix/protocol/eventAttachments';
import { getLongTextSource, clearLongTextHydrationCache } from '../../matrix/protocol/longText';
import {
  resetCacheStoreForTesting,
  saveRoomEventsToCacheCommitted,
  loadCachedThreadEvent,
  loadCachedAttachment,
  loadCachedRoomEvent,
  getCachedAttachmentMetadata,
  openCacheStore,
  readRoomAttachmentStorage,
  ATTACHMENTS_STORE,
  ATTACHMENT_REFERENCES_STORE,
  EVENTS_STORE,
  type CachedAttachmentReferenceRecord,
} from './db';
import { resetCacheHealthForTesting } from './cacheHealth';
import { ATTACHMENT_REFERENCES_BY_OWNER_INDEX } from './db/cacheStoreSchema';

const roomId = '!canonical:test';
const userId = '@owner:test';
const raw = (id: string, ts: number, content: IEvent['content']): Partial<IEvent> => ({
  event_id: id,
  room_id: roomId,
  sender: userId,
  origin_server_ts: ts,
  type: 'm.room.message',
  content,
});
const body = (name: string) => ({
  msgtype: 'm.text',
  body: name + ' preview',
  url: 'mxc://test/' + name,
  'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
});
const edited = (original: Partial<IEvent>, ts: number, content: IEvent['content']) => {
  const event = new MatrixEvent(original);
  event.makeReplaced(
    new MatrixEvent(
      raw(`$edit-${ts}`, ts, {
        'm.new_content': content,
        'm.relates_to': { rel_type: 'm.replace', event_id: original.event_id },
      })
    )
  );
  return event;
};
const text = { msgtype: 'm.text', body: 'plain text' };
const storeNames = (scope: string | Iterable<string>) =>
  typeof scope === 'string' ? [scope] : [...scope];
const writeThread = (ctx: ReturnType<typeof client>, event: MatrixEvent) =>
  persistThreadEventCacheSnapshotCommitted({ ...ctx, threadId: '$thread', events: [event] }).write;

const client = () => {
  const mx = createClient({ baseUrl: 'https://matrix.test', userId });
  const room = new Room(roomId, mx, userId);
  mx.getRoom = (id) => (id === roomId ? room : null);
  return { mx, room, sessionId: createSessionId(mx.getHomeserverUrl(), userId) };
};
const readOwnerRefs = async (sessionId: string, eventId: string) => {
  const db = (await openCacheStore(sessionId))!;
  const request = db
    .transaction(ATTACHMENT_REFERENCES_STORE)
    .objectStore(ATTACHMENT_REFERENCES_STORE)
    .index(ATTACHMENT_REFERENCES_BY_OWNER_INDEX)
    .getAll([roomId, eventId]);
  return new Promise<CachedAttachmentReferenceRecord[]>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result as CachedAttachmentReferenceRecord[]);
    request.onerror = () => reject(request.error);
  });
};
beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  resetCacheStoreForTesting();
  resetCacheHealthForTesting();
  clearAttachmentRepositoryMemory();
  clearLongTextHydrationCache();
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () => new Response(JSON.stringify({ msgtype: 'm.text', body: 'complete original' }))
    )
  );
});
afterEach(() => {
  resetCacheStoreForTesting();
  clearAttachmentRepositoryMemory();
  clearLongTextHydrationCache();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(['room', 'thread'] as const)(
  '%s writes leave attachment stores unlocked unless tracking owners',
  async (scope) => {
    const ctx = client();
    const db = (await openCacheStore(ctx.sessionId))!;
    const transactions = vi.spyOn(db, 'transaction');
    const write = (event: MatrixEvent) =>
      scope === 'room'
        ? persistRoomEventCacheSnapshot({ ...ctx, events: [event] }).write
        : persistThreadEventCacheSnapshotCommitted({
            ...ctx,
            threadId: '$thread',
            events: [event],
          }).write;

    const plain = edited(raw('$text', 1, text), 2, { ...text, body: 'edited text' });
    await write(plain);
    const eventWrites = transactions.mock.calls
      .filter(([, mode]) => mode === 'readwrite')
      .map(([stores]) => storeNames(stores))
      .filter((stores) => stores.includes(EVENTS_STORE));
    expect(eventWrites).toHaveLength(1);
    expect(eventWrites[0]).not.toContain(ATTACHMENTS_STORE);
    expect(eventWrites[0]).not.toContain(ATTACHMENT_REFERENCES_STORE);

    const count = db
      .transaction(ATTACHMENT_REFERENCES_STORE)
      .objectStore(ATTACHMENT_REFERENCES_STORE)
      .count();
    await new Promise<void>((resolve, reject) => {
      count.onsuccess = () => resolve();
      count.onerror = () => reject(count.error);
    });
    expect(count.result).toBe(0);

    await write(new MatrixEvent(raw('$long', 2, body('long'))));
    expect(await readRoomAttachmentStorage(ctx.sessionId, roomId)).toMatchObject({
      missingEssential: 1,
    });
  }
);

it('retires an older edit’s attachment after reopening the database with a plain base event', async () => {
  const ctx = client();
  const original = raw('$owner', 1, text);
  const attached = edited(original, 2, body('edit-body'));
  expect(await writeThread(ctx, attached)).toBe(true);
  await prefetchEventAttachments(ctx.mx, [attached]);
  expect(await loadCachedAttachment(ctx.sessionId, 'mxc://test/edit-body')).toBeDefined();
  (await openCacheStore(ctx.sessionId))?.close();
  resetCacheStoreForTesting();

  expect(await writeThread(ctx, edited(original, 3, text))).toBe(true);
  expect(await loadCachedAttachment(ctx.sessionId, 'mxc://test/edit-body')).toBeUndefined();
});

it('includes ownership if another tab admits an attachment between the edit-only probe and its write', async () => {
  const ctx = client();
  const db = (await openCacheStore(ctx.sessionId))!;
  // Same database, separate module state (including the per-tab event write queue).
  vi.resetModules();
  const otherTab = await import('./eventRepository');
  const otherDb = (await (await import('./db')).openCacheStore(ctx.sessionId))!;
  const original = raw('$owner', 1, text);
  const transaction = db.transaction.bind(db);
  let roomWrite: Promise<void | boolean> | undefined;
  const writes: string[][] = [];
  vi.spyOn(db, 'transaction').mockImplementation((scope, mode, options) => {
    const tx = transaction(scope, mode, options);
    const stores = storeNames(scope);
    if (!roomWrite && mode === 'readonly' && stores.includes(ATTACHMENT_REFERENCES_STORE)) {
      roomWrite = otherTab.persistRoomEventCacheSnapshot({
        ...ctx,
        events: [edited(original, 2, body('raced'))],
      }).write;
    }
    if (mode === 'readwrite' && stores.includes(EVENTS_STORE)) writes.push(stores);
    return tx;
  });
  try {
    expect(await writeThread(ctx, edited(original, 3, text))).toBe(true);
    expect(roomWrite).toBeDefined();
    await roomWrite;
  } finally {
    otherDb.close();
  }
  expect(writes.map((stores) => stores.includes(ATTACHMENT_REFERENCES_STORE))).toEqual([
    false,
    true,
  ]);
  expect(await readOwnerRefs(ctx.sessionId, '$owner')).toMatchObject([
    { mxcUri: '', revisionId: '$edit-3' },
  ]);
});

it('never admits an attachment superseded by text in another scope of the same batch', async () => {
  const ctx = client();
  const original = raw('$owner', 1, text);
  const root = persistThreadEventCacheSnapshotCommitted({
    ...ctx,
    threadId: '$owner',
    events: [],
    rootEvent: edited(original, 2, body('shared')),
  }).write;
  const newer = writeThread(ctx, edited(original, 3, text));
  expect(await Promise.all([root, newer])).toEqual([true, true]);
  expect(await readOwnerRefs(ctx.sessionId, '$owner')).toEqual([]);
});

it.each(['room', 'thread', 'room-thread-reply'] as const)(
  '%s write retires attachments after a confirmed inline edit',
  async (scope) => {
    const ctx = client();
    const initial = raw('$image', 1, {
      msgtype: 'm.image',
      body: 'image',
      url: 'mxc://test/image',
      info: { size: 4 },
      ...(scope === 'room-thread-reply'
        ? { 'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' } }
        : {}),
    });
    const saved = await persistRoomChunkWithPreferLive({ ...ctx, chunk: [initial] });
    await prefetchEventAttachments(ctx.mx, saved!.events);
    const target = new MatrixEvent(initial);
    const inline = { msgtype: 'm.text', body: 'inline' };
    target.makeReplaced(
      new MatrixEvent(
        raw('$edit', 2, {
          'm.new_content': inline,
          'm.relates_to': { rel_type: 'm.replace', event_id: '$image' },
        })
      )
    );
    const facade = createEnginePersistFacade({ sessionId: ctx.sessionId });
    // A room write also writes the thread replies it carries ('room-thread-reply').
    if (scope === 'thread') facade.persistThreadEventCache(ctx.room, '$thread', [target]);
    else facade.persistRoomEventCache(ctx.room, [target]);
    await vi.waitFor(async () =>
      expect(
        (
          await (scope === 'room'
            ? loadCachedRoomEvent(ctx.sessionId, roomId, '$image')
            : loadCachedThreadEvent(ctx.sessionId, roomId, '$thread', '$image'))
        )?.unsigned?.['m.relations']?.['m.replace']?.event_id
      ).toBe('$edit')
    );
    expect(await loadCachedAttachment(ctx.sessionId, 'mxc://test/image')).toBeUndefined();
  }
);
it('authoritative thread repair must allow original full-body ownership after edit redaction', async () => {
  const ctx = client();
  const original = raw('$reply', 1, {
    ...body('original'),
    'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' },
  });
  const edit = raw('$edit', 2, {
    'm.new_content': body('edited'),
    'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
  });
  const current = new MatrixEvent(original);
  current.makeReplaced(new MatrixEvent(edit));
  await persistThreadEventCacheSnapshotCommitted({ ...ctx, threadId: '$thread', events: [current] })
    .write;
  await prefetchEventAttachments(ctx.mx, [current]);
  const restored = new MatrixEvent(original);
  const redactedEdit = new MatrixEvent(edit);
  redactedEdit.makeRedacted(
    new MatrixEvent({ ...raw('$redaction', 3, {}), type: 'm.room.redaction', redacts: '$edit' }),
    ctx.room
  );
  const saved = persistThreadEventCacheSnapshotCommitted({
    ...ctx,
    threadId: '$thread',
    events: [restored, redactedEdit],
    relationSnapshotMode: 'authoritative',
    authoritativeRawEvents: [original, redactedEdit.event],
  });
  expect(await saved.write).toBe(true);
  const source = {
    ...getLongTextSource(restored.getContent())!,
    owner: getEventAttachmentOwner(restored),
  };
  expect(await hydrateCachedLongText(ctx.mx, source)).toMatchObject({
    body: 'complete original',
  });
  expect(
    (await getCachedAttachmentMetadata(ctx.sessionId, 'mxc://test/original'))?.references
  ).toEqual([expect.objectContaining({ eventId: '$reply', revisionId: '', status: 'cached' })]);
});

it('ignores attachment candidates older than the accepted stored event revision', async () => {
  const ctx = client();
  const original = raw('$owner', 1, body('stale'));
  const latest = raw('$latest', 3, {
    'm.new_content': body('latest'),
    'm.relates_to': { rel_type: 'm.replace', event_id: '$owner' },
  });
  await saveRoomEventsToCacheCommitted(ctx.sessionId, roomId, [
    {
      ...original,
      unsigned: { 'm.relations': { 'm.replace': latest } },
    },
  ]);
  const stale = new MatrixEvent(original);
  createEnginePersistFacade({ sessionId: ctx.sessionId }).persistRoomEventCache(ctx.room, [stale]);
  await prefetchEventAttachments(ctx.mx, [stale]);
  expect(await loadCachedAttachment(ctx.sessionId, 'mxc://test/stale')).toBeUndefined();
});

it('takes attachment content from the authoritative snapshot rather than older live content', async () => {
  const ctx = client();
  const original = raw('$reply', 1, {
    ...body('original'),
    'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' },
  });
  const edit = raw('$latest', 3, {
    'm.new_content': body('latest'),
    'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
  });
  const authoritative = { ...original, unsigned: { 'm.relations': { 'm.replace': edit } } };
  const stale = new MatrixEvent(original);
  const snapshot = persistThreadEventCacheSnapshotCommitted({
    ...ctx,
    threadId: '$thread',
    events: [stale],
    relationSnapshotMode: 'authoritative',
    authoritativeRawEvents: [authoritative],
  });
  expect(await snapshot.write).toBe(true);
  await prefetchEventAttachments(ctx.mx, [stale]);
  expect(await loadCachedAttachment(ctx.sessionId, 'mxc://test/original')).toBeUndefined();
  const current = new MatrixEvent(original);
  current.makeReplaced(new MatrixEvent(edit));
  await prefetchEventAttachments(ctx.mx, [current]);
  expect(
    (await getCachedAttachmentMetadata(ctx.sessionId, 'mxc://test/latest'))?.references
  ).toEqual([
    expect.objectContaining({ eventId: '$reply', revisionId: '$latest', status: 'cached' }),
  ]);
});

it('keeps newer attachment ownership when another scope first receives an older event', async () => {
  const ctx = client();
  const original = raw('$owner', 1, body('old-scope'));
  const current = new MatrixEvent(original);
  current.makeReplaced(
    new MatrixEvent(
      raw('$latest', 3, {
        'm.new_content': body('new-scope'),
        'm.relates_to': { rel_type: 'm.replace', event_id: '$owner' },
      })
    )
  );
  await persistThreadEventCacheSnapshotCommitted({ ...ctx, threadId: '$thread', events: [current] })
    .write;
  await prefetchEventAttachments(ctx.mx, [current]);
  const stale = new MatrixEvent(original);
  await persistRoomChunkWithPreferLive({ ...ctx, chunk: [original], mappedEvents: [stale] });
  await prefetchEventAttachments(ctx.mx, [stale]);
  expect(await loadCachedAttachment(ctx.sessionId, 'mxc://test/old-scope')).toBeUndefined();
  expect(
    (await getCachedAttachmentMetadata(ctx.sessionId, 'mxc://test/new-scope'))?.references
  ).toEqual([
    expect.objectContaining({ eventId: '$owner', revisionId: '$latest', status: 'cached' }),
  ]);
});

it('does not restore attachment ownership when room backfill sees an older edit of a cached thread root', async () => {
  const ctx = client();
  const original = raw('$root', 1, text);
  const newer = edited(original, 3, { ...text, body: 'newer plain text' });
  createEnginePersistFacade({ sessionId: ctx.sessionId }).persistThreadEventCache(
    ctx.room,
    '$root',
    [],
    newer
  );
  await vi.waitFor(async () => {
    const root = await loadCachedThreadEvent(ctx.sessionId, roomId, '$root', '$root');
    expect(root?.unsigned?.['m.relations']?.['m.replace']?.event_id).toBe('$edit-3');
  });
  expect(await readOwnerRefs(ctx.sessionId, '$root')).toEqual([]);

  const older = edited(original, 2, body('obsolete'));
  const backfill = await persistRoomChunkWithPreferLive({
    ...ctx,
    chunk: [original, older.replacingEvent()!.event],
  });
  const roomCopy = await loadCachedRoomEvent(ctx.sessionId, roomId, '$root');
  expect(roomCopy?.unsigned?.['m.relations']?.['m.replace']?.event_id).toBe('$edit-2');
  expect(await readRoomAttachmentStorage(ctx.sessionId, roomId)).toMatchObject({
    missingEssential: 0,
  });
  await prefetchEventAttachments(ctx.mx, backfill!.events);
  expect(await loadCachedAttachment(ctx.sessionId, 'mxc://test/obsolete')).toBeUndefined();
});

it('admits attachment ownership for a metadata-only thread root', async () => {
  const ctx = client();
  const root = new MatrixEvent(raw('$thread', 1, body('root')));
  expect(
    await persistThreadEventCacheSnapshotCommitted({
      ...ctx,
      threadId: '$thread',
      events: [],
      rootEvent: root,
    }).write
  ).toBe(true);
  await prefetchEventAttachments(ctx.mx, [root]);
  expect((await getCachedAttachmentMetadata(ctx.sessionId, 'mxc://test/root'))?.references).toEqual(
    [expect.objectContaining({ eventId: '$thread', status: 'cached' })]
  );
});
