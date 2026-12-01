import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  avatarCacheKey,
  avatarCacheName,
  forgetAvatars,
  pruneAvatarCaches,
  isAvatarThumbnailUrl,
  LEGACY_AVATAR_CACHE_NAME,
  MAX_CACHED_AVATARS,
  recallAvatar,
  rememberAvatar,
} from './avatarCache';

const HS = 'https://hs.test';
const avatar = (id: string, size = 96) =>
  `${HS}/_matrix/client/v1/media/thumbnail/hs.test/${id}?width=${size}&height=${size}&method=crop`;

const ALICE = '@alice:hs.test';
const BOB = '@bob:hs.test';

const makeCaches = () => {
  const buckets = new Map<string, Map<string, Response>>();
  return {
    buckets,
    open: async (name: string) => {
      const entries = buckets.get(name) ?? new Map<string, Response>();
      buckets.set(name, entries);
      return {
        put: async (url: string, response: Response) => entries.set(url, response),
        match: async (url: string) => entries.get(url)?.clone(),
        keys: async () => [...entries.keys()].map((url) => new Request(url)),
        delete: async (key: Request) => entries.delete(key.url),
      };
    },
    keys: async () => [...buckets.keys()],
    delete: async (name: string) => buckets.delete(name),
  };
};

describe('avatar cache', () => {
  let fake: ReturnType<typeof makeCaches>;

  beforeEach(() => {
    fake = makeCaches();
    vi.stubGlobal('caches', fake);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps only small homeserver thumbnails', () => {
    expect(isAvatarThumbnailUrl(avatar('face'))).toBe(true);
    expect(
      isAvatarThumbnailUrl(`${HS}/_matrix/media/v3/thumbnail/hs.test/face?width=32&height=32`)
    ).toBe(true);
    expect(isAvatarThumbnailUrl(avatar('photo', 800))).toBe(false);
    expect(isAvatarThumbnailUrl(`${HS}/_matrix/client/v1/media/download/hs.test/face`)).toBe(false);
    expect(isAvatarThumbnailUrl('not a url')).toBe(false);
  });

  it('keeps only successful small thumbnails for a known account', async () => {
    await rememberAvatar(avatar('face'), new Response('png'), ALICE);
    await rememberAvatar(avatar('photo', 800), new Response('jpeg'), ALICE);
    await rememberAvatar(avatar('refused'), new Response('no', { status: 404 }), ALICE);

    expect(await (await recallAvatar(avatar('face'), ALICE))?.text()).toBe('png');
    expect(await recallAvatar(avatar('photo', 800), ALICE)).toBeUndefined();
    expect(await recallAvatar(avatar('refused'), ALICE)).toBeUndefined();

    await rememberAvatar(avatar('anonymous'), new Response('png'), '');
    expect(await recallAvatar(avatar('face'), '')).toBeUndefined();
    expect(await fake.keys()).toEqual([avatarCacheName(ALICE)]);
  });

  it('isolates identical URLs by owner and removes only the selected bucket plus v1', async () => {
    const url = avatar('face');
    await rememberAvatar(url, new Response('alice'), ALICE);
    expect(await recallAvatar(url, BOB)).toBeUndefined();
    await rememberAvatar(url, new Response('bob'), BOB);
    await fake.open(LEGACY_AVATAR_CACHE_NAME);
    await forgetAvatars(ALICE);

    expect(await fake.keys()).toEqual([avatarCacheName(BOB)]);
    expect(await (await recallAvatar(url, BOB))?.text()).toBe('bob');
  });

  it('prunes legacy and signed-out buckets on boot and every avatar bucket on global clear', async () => {
    await fake.open(LEGACY_AVATAR_CACHE_NAME);
    await fake.open(avatarCacheName(ALICE));
    await fake.open(avatarCacheName(BOB));
    await fake.open('app-assets');
    await pruneAvatarCaches([ALICE]);
    expect(await fake.keys()).toEqual([avatarCacheName(ALICE), 'app-assets']);

    await fake.open(LEGACY_AVATAR_CACHE_NAME);
    await fake.open(avatarCacheName(BOB));
    await forgetAvatars();
    expect(await fake.keys()).toEqual(['app-assets']);
  });

  it('drops the oldest avatars beyond the limit', async () => {
    for (let index = 0; index <= MAX_CACHED_AVATARS; index += 1) {
      await rememberAvatar(avatar(`face${index}`), new Response('png'), ALICE);
    }
    expect(fake.buckets.get(avatarCacheName(ALICE))?.size).toBe(MAX_CACHED_AVATARS);
    expect(await recallAvatar(avatar('face0'), ALICE)).toBeUndefined();
    expect(await recallAvatar(avatar(`face${MAX_CACHED_AVATARS}`), ALICE)).toBeDefined();
  });

  it('does nothing where there is no cache storage', async () => {
    vi.stubGlobal('caches', undefined);
    await rememberAvatar(avatar('face'), new Response('png'), ALICE);
    expect(await recallAvatar(avatar('face'), ALICE)).toBeUndefined();
    await expect(forgetAvatars()).resolves.toBeUndefined();
  });

  it('keeps one picture under one key, by either path and with transport parameters', async () => {
    const legacy = `${HS}/_matrix/media/v3/thumbnail/hs.test/face?width=96&height=96&method=crop`;
    const online = `${avatar('face')}&allow_redirect=true`;
    expect(avatarCacheKey(legacy)).toBe(avatarCacheKey(online));
    expect(avatarCacheKey(avatar('face', 32))).not.toBe(avatarCacheKey(avatar('face')));

    await rememberAvatar(online, new Response('png'), ALICE);
    expect(await (await recallAvatar(legacy, ALICE))?.text()).toBe('png');
  });
});
