import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { encryptAttachment } from 'browser-encrypt-attachment';
import { MatrixEvent } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  createLegacyMediaClient,
  persistAttachmentEvents,
} from '../../event-store/cache/__tests__/attachmentFixtures';
import { createSessionId } from '../session/sessions';
import {
  readRoomAttachmentStorage,
  resetCacheStoreForTesting,
  loadCachedAttachment,
  getCachedAttachmentMetadata,
} from '../../event-store/cache/db';
import { resetCacheHealthForTesting } from '../../event-store/cache/cacheHealth';
import {
  clearAttachmentRepositoryMemory,
  downloadCachedAttachment,
} from '../../event-store/cache/attachmentRepository';
import { BACKGROUND_IMAGE_MAX_BYTES, collectEventAttachments } from './eventAttachments';
import { INLINE_MEDIA_CONTENT_KEY } from './inlineMedia';
import { prefetchEventAttachments } from '../../event-store/cache/attachmentRepository';

const saveAndReadCoverage = async (...args: Parameters<typeof prefetchEventAttachments>) => {
  await persistAttachmentEvents(args[0], args[1]);
  await prefetchEventAttachments(...args);
  return readRoomAttachmentStorage(
    createSessionId(args[0].getHomeserverUrl(), args[0].getSafeUserId()),
    args[1][0]!.getRoomId()!
  );
};

const mx = createLegacyMediaClient({
  baseUrl: 'https://matrix.example.org',
  userId: '@alice:example.org',
});
const sessionId = createSessionId(mx.getHomeserverUrl(), mx.getSafeUserId());
const event = (eventId: string, content: Record<string, unknown>, ts = 1) =>
  new MatrixEvent({
    event_id: eventId,
    sender: '@alice:example.org',
    room_id: '!room',
    type: 'm.room.message',
    origin_server_ts: ts,
    content,
  });
beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  resetCacheStoreForTesting();
  resetCacheHealthForTesting();
  clearAttachmentRepositoryMemory();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('describes current essential bodies, images, audio and thumbnails with stable message ownership', () => {
  const result = collectEventAttachments([
    event('$body', {
      msgtype: 'm.text',
      body: 'preview',
      url: 'mxc://test/body',
      'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
    }),
    event('$image', {
      msgtype: 'm.image',
      url: 'mxc://test/image',
      info: {
        size: 1024,
        mimetype: 'image/png',
        thumbnail_url: 'mxc://test/thumb',
        thumbnail_info: { size: 100, mimetype: 'image/png' },
      },
    }),
    event('$audio', {
      msgtype: 'm.audio',
      url: 'mxc://test/audio',
      info: { size: 5 * 1024 * 1024 },
    }),
    event('$video', {
      msgtype: 'm.video',
      url: 'mxc://test/video',
      info: { size: 10 * 1024 * 1024 },
    }),
  ]);
  expect(
    result.flatMap((message) =>
      message.attachments.map((a) => [a.mxcUri, a.tier, a.size, a.essential, a.autoDownload])
    )
  ).toEqual([
    ['mxc://test/body', 'essential', undefined, true, true],
    ['mxc://test/image', 'images', 1024, false, true],
    ['mxc://test/thumb', 'images', 100, false, true],
    ['mxc://test/audio', 'files', 5 * 1024 * 1024, false, true],
    ['mxc://test/video', 'files', 10 * 1024 * 1024, false, false],
  ]);
  expect(result[0]).toMatchObject({ eventId: '$body', roomId: '!room', revisionTs: 1 });
});

it('counts missing essentials before failed fetch and retires old revisions on replacement/redaction', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')));
  const body = {
    msgtype: 'm.text',
    url: 'mxc://test/body',
    'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
  };
  expect(await saveAndReadCoverage(mx, [event('$body', body)])).toMatchObject({
    saved: 0,
    missing: 1,
  });
  expect(await readRoomAttachmentStorage(sessionId, '!room')).toMatchObject({
    missingEssential: 1,
  });
  await saveAndReadCoverage(mx, [
    event('$body', body),
    event(
      '$edit',
      {
        'm.relates_to': { rel_type: 'm.replace', event_id: '$body' },
        'm.new_content': { msgtype: 'm.text', body: 'short' },
      },
      2
    ),
  ]);
  expect(await readRoomAttachmentStorage(sessionId, '!room')).toMatchObject({
    missingEssential: 0,
  });
  await saveAndReadCoverage(mx, [event('$body', body)]);
  expect(await readRoomAttachmentStorage(sessionId, '!room')).toMatchObject({
    missingEssential: 0,
  });
});

it('skips unknown and large optional media unless explicitly included', async () => {
  const fetchMock = vi.fn(async () => new Response('file bytes'));
  vi.stubGlobal('fetch', fetchMock);
  const events = [
    event('$unknown', { msgtype: 'm.image', url: 'mxc://test/unknown' }),
    event('$file', { msgtype: 'm.file', url: 'mxc://test/file', info: { size: 6 * 1024 * 1024 } }),
  ];
  expect(await saveAndReadCoverage(mx, events)).toMatchObject({ saved: 0, missing: 2 });
  expect(fetchMock).not.toHaveBeenCalled();
  expect(await saveAndReadCoverage(mx, events, { includeAllMedia: true })).toMatchObject({
    saved: 2,
    missing: 0,
  });
  expect(await loadCachedAttachment(sessionId, 'mxc://test/file')).toBeDefined();
});

it.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])(
  'validates shared essential bytes per owner (reverse=%s, crossRoom=%s)',
  async (reverse, crossRoom) => {
    vi.stubGlobal('window', { crypto, atob, btoa, location: { protocol: 'https:' } });
    const encrypted = await encryptAttachment(
      new TextEncoder().encode(JSON.stringify({ msgtype: 'm.text', body: 'complete body' }))
    );
    const mxcUri = 'mxc://test/shared-encrypted';
    const valid = event('$valid', {
      msgtype: 'm.text',
      file: { ...encrypted.info, url: mxcUri },
      'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
    });
    const invalid = event('$invalid', {
      ...valid.getContent(),
      file: { ...encrypted.info, url: mxcUri, hashes: { sha256: 'invalid' } },
    });
    if (crossRoom) invalid.event.room_id = '!other';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(encrypted.data))
    );
    const events = reverse ? [invalid, valid] : [valid, invalid];
    await saveAndReadCoverage(mx, events);
    expect((await getCachedAttachmentMetadata(sessionId, mxcUri))?.references).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ eventId: '$valid', status: 'cached' }),
        expect.objectContaining({ eventId: '$invalid', status: 'missing' }),
      ])
    );
    expect(await readRoomAttachmentStorage(sessionId, invalid.getRoomId()!)).toMatchObject({
      missingEssential: 1,
    });
    // Retrying the unreadable owner cannot downgrade its independently validated sibling.
    await saveAndReadCoverage(mx, events);
    expect(await readRoomAttachmentStorage(sessionId, invalid.getRoomId()!)).toMatchObject({
      saved: 0,
      missing: 1,
    });
  }
);

it('downloads a historical sticker through optional media policy and reopens it offline', async () => {
  const sticker = new MatrixEvent({
    event_id: '$sticker',
    room_id: '!room',
    sender: '@alice:example.org',
    origin_server_ts: 1,
    type: 'm.sticker',
    content: { body: 'sticker', url: 'mxc://test/sticker', info: { mimetype: 'image/png' } },
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('sticker bytes'))
  );
  expect(await saveAndReadCoverage(mx, [sticker])).toMatchObject({ saved: 0, missing: 1 });
  expect(fetch).not.toHaveBeenCalled();
  expect(await saveAndReadCoverage(mx, [sticker], { includeAllMedia: true })).toMatchObject({
    saved: 1,
    missing: 0,
  });
  clearAttachmentRepositoryMemory();
  resetCacheStoreForTesting();
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')));
  const coldClient = createLegacyMediaClient({
    baseUrl: mx.getHomeserverUrl(),
    userId: mx.getSafeUserId(),
  });
  const blob = await downloadCachedAttachment(coldClient, { mxcUri: 'mxc://test/sticker' });
  expect(await blob.text()).toBe('sticker bytes');
  expect(fetch).not.toHaveBeenCalled();
});

it('leaves oversized essential bodies incomplete even if an explicit download already cached bytes', async () => {
  const { putCachedAttachment } = await import('../../event-store/cache/db');
  await putCachedAttachment(sessionId, {
    mxcUri: 'mxc://test/oversized',
    mimeType: 'application/json',
    bytes: new ArrayBuffer(32 * 1024 * 1024 + 1),
  });
  const body = event('$huge', {
    msgtype: 'm.text',
    body: 'preview',
    url: 'mxc://test/oversized',
    'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
  });
  expect(await saveAndReadCoverage(mx, [body])).toMatchObject({ saved: 0, missing: 1 });
  expect(await readRoomAttachmentStorage(sessionId, '!room')).toMatchObject({
    missingEssential: 1,
    saved: 0,
  });
});

it('keeps body coverage incomplete after quota failure while interactive bytes remain usable', async () => {
  // eslint-disable-next-line no-console
  const originalWarn = console.warn;
  // eslint-disable-next-line no-console
  const originalError = console.error;
  const warn = vi.spyOn(console, 'warn').mockImplementation((...args) => {
    if (!String(args[0]).startsWith('[mindroom-cache:attachment.save]')) originalWarn(...args);
  });
  const error = vi.spyOn(console, 'error').mockImplementation((...args) => {
    if (!String(args[0]).startsWith('[mindroom-cache] storage quota exceeded'))
      originalError(...args);
  });
  const original = IDBObjectStore.prototype.put;
  const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function failBlob(
    this: IDBObjectStore,
    value,
    key
  ) {
    if (this.name === 'attachments') throw new DOMException('Storage full', 'QuotaExceededError');
    return key === undefined ? original.call(this, value) : original.call(this, value, key);
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ msgtype: 'm.text', body: 'complete body' })))
  );
  const body = event('$quota', {
    msgtype: 'm.text',
    url: 'mxc://test/quota',
    'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
  });
  expect(await saveAndReadCoverage(mx, [body])).toMatchObject({ saved: 0, missing: 1 });
  expect(await readRoomAttachmentStorage(sessionId, '!room')).toMatchObject({
    missingEssential: 1,
  });
  expect(fetch).toHaveBeenCalledOnce();
  expect(await loadCachedAttachment(sessionId, 'mxc://test/quota')).toBeUndefined();
  const { downloadCachedAttachment } = await import('../../event-store/cache/attachmentRepository');
  const interactive = await downloadCachedAttachment(
    mx,
    { mxcUri: 'mxc://test/quota', isV2ContentJson: true },
    { essential: true }
  );
  expect(await interactive.text()).toContain('complete body');
  const { getCacheHealth } = await import('../../event-store/cache/cacheHealth');
  expect(getCacheHealth().state).toBe('read-only');
  expect(warn).toHaveBeenCalledWith(
    expect.stringContaining('[mindroom-cache:attachment.save]'),
    expect.objectContaining({ name: 'QuotaExceededError' })
  );
  expect(error).toHaveBeenCalledWith(
    expect.stringContaining('[mindroom-cache] storage quota exceeded')
  );
  put.mockRestore();
  resetCacheHealthForTesting();
});

it('does not count malformed body JSON as readable saved content', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('not valid body JSON'))
  );
  const body = event('$invalid', {
    msgtype: 'm.text',
    body: 'preview',
    url: 'mxc://test/invalid',
    'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
  });
  expect(await saveAndReadCoverage(mx, [body])).toMatchObject({ saved: 0, missing: 1 });
  expect(await readRoomAttachmentStorage(sessionId, '!room')).toMatchObject({
    missingEssential: 1,
    saved: 0,
  });
});

it('ignores foreign-sender and unresolved edits when tracking essential ownership', async () => {
  const content = {
    msgtype: 'm.text',
    body: 'preview',
    url: 'mxc://test/protected',
    'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
  };
  const root = event('$protected', content);
  const foreign = new MatrixEvent({
    event_id: '$foreign',
    room_id: '!room',
    sender: '@mallory:example.org',
    type: 'm.room.message',
    origin_server_ts: 2,
    content: {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$protected' },
      'm.new_content': { msgtype: 'm.text', body: 'replace' },
    },
  });
  expect(collectEventAttachments([root, foreign])).toHaveLength(1);
  expect(collectEventAttachments([root, foreign])[0]!.attachments[0]!.mxcUri).toBe(
    'mxc://test/protected'
  );
  expect(collectEventAttachments([foreign])).toEqual([]);
});

it.each([false, true])(
  'counts mixed optional/essential shared bytes after all validation (reverse=%s)',
  async (reverse) => {
    const body = event('$body', {
      msgtype: 'm.text',
      body: 'preview',
      url: 'mxc://test/shared',
      'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
    });
    const file = event('$file', {
      msgtype: 'm.file',
      url: 'mxc://test/shared',
      info: { size: 12 },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('invalid json'))
    );
    const events = reverse ? [body, file] : [file, body];
    expect(await saveAndReadCoverage(mx, events)).toMatchObject({ saved: 0, missing: 1 });
    expect(await readRoomAttachmentStorage(sessionId, '!room')).toMatchObject({
      bytes: 12,
      missingEssential: 1,
    });
  }
);

it('registers valid io.mindroom.inline_media entries and updates them across edits and redactions', () => {
  const file = (url: string) => ({
    url,
    v: 'v2',
    key: { kty: 'oct', key_ops: ['encrypt', 'decrypt'], alg: 'A256CTR', k: 'key', ext: true },
    iv: 'iv',
    hashes: { sha256: 'hash' },
    mimetype: 'image/png',
    size: 256,
  });
  const root = event('$inline', {
    msgtype: 'm.text',
    body: '![a](mxc://test/a)',
    [INLINE_MEDIA_CONTENT_KEY]: {
      'mxc://test/a': file('mxc://test/a'),
      'mxc://test/mismatch': file('mxc://test/other'),
    },
  });
  expect(collectEventAttachments([root])[0]!.attachments.map((item) => item.mxcUri)).toEqual([
    'mxc://test/a',
  ]);

  const edit = new MatrixEvent({
    event_id: '$inline-edit',
    room_id: '!room',
    sender: '@alice:example.org',
    type: 'm.room.message',
    origin_server_ts: 2,
    content: {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$inline' },
      'm.new_content': {
        msgtype: 'm.text',
        body: '![b](mxc://test/b)',
        [INLINE_MEDIA_CONTENT_KEY]: { 'mxc://test/b': file('mxc://test/b') },
      },
    },
  });
  expect(collectEventAttachments([root, edit])[0]!.attachments.map((item) => item.mxcUri)).toEqual([
    'mxc://test/b',
  ]);

  const redaction = new MatrixEvent({
    event_id: '$inline-redaction',
    room_id: '!room',
    sender: '@alice:example.org',
    type: 'm.room.redaction',
    redacts: '$inline',
    origin_server_ts: 3,
    content: {},
  });
  expect(collectEventAttachments([root, edit, redaction])[0]).toMatchObject({
    redacted: true,
    attachments: [],
  });
});

it('downloads bounded image-tier media without fetching main video, audio or file payloads', async () => {
  const fetch = vi.fn(
    async (url: string) =>
      new Response(
        url.endsWith('/stream-limit') ? new Uint8Array(BACKGROUND_IMAGE_MAX_BYTES + 1) : 'image'
      )
  );
  vi.stubGlobal('fetch', fetch);
  const small = ['video', 'audio', 'file'].map((type) =>
    event('$' + type, {
      msgtype: 'm.' + type,
      url: 'mxc://test/' + type,
      info: { size: 100, thumbnail_url: 'mxc://test/thumb-' + type, thumbnail_info: { size: 100 } },
    })
  );
  const image = (id: string, size?: number) =>
    event('$' + id, {
      msgtype: 'm.image',
      url: 'mxc://test/' + id,
      info: { size },
    });
  const sticker = image('sticker', 100);
  sticker.event.type = 'm.sticker';
  const events = [
    ...small,
    sticker,
    image('at-cap', BACKGROUND_IMAGE_MAX_BYTES),
    image('over-cap', BACKGROUND_IMAGE_MAX_BYTES + 1),
    image('unknown'),
    image('stream-limit', 10),
  ];

  await saveAndReadCoverage(mx, events, { tier: 'images', skipEvictionCheck: true });
  expect(fetch.mock.calls.map(([url]) => url.split('/').at(-1))).toEqual([
    'thumb-video',
    'thumb-audio',
    'thumb-file',
    'sticker',
    'at-cap',
    'stream-limit',
  ]);
  expect(await loadCachedAttachment(sessionId, 'mxc://test/at-cap')).toBeDefined();
  expect(await loadCachedAttachment(sessionId, 'mxc://test/stream-limit')).toBeUndefined();
});
