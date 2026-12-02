// The renderer and the service worker keep small homeserver thumbnails per account, so an offline
// start can show avatars instead of initials without sharing images between accounts.

export const LEGACY_AVATAR_CACHE_NAME = 'mindroom-avatars-v1';
const AVATAR_CACHE_PREFIX = 'mindroom-avatars-v2:';
export const avatarCacheName = (owner: string): string =>
  `${AVATAR_CACHE_PREFIX}${encodeURIComponent(owner)}`;

/** The most avatars kept; the oldest go first. */
export const MAX_CACHED_AVATARS = 500;

// Avatars are asked for at up to 112 px; larger thumbnails are message previews, not avatars.
const MAX_AVATAR_SIDE = 256;

// The authenticated endpoint (Matrix 1.11) and the legacy ones.
const THUMBNAIL_PATH = /\/_matrix\/(client\/v1\/media|media\/(v3|r0))\/thumbnail\//;

const availableCaches = (): CacheStorage | undefined =>
  typeof caches === 'undefined' ? undefined : caches;

/** Whether `url` is a homeserver thumbnail small enough to be an avatar. */
export const isAvatarThumbnailUrl = (url: string): boolean => {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (!THUMBNAIL_PATH.test(parsed.pathname)) return false;
  const width = Number(parsed.searchParams.get('width'));
  const height = Number(parsed.searchParams.get('height'));
  return width > 0 && height > 0 && width <= MAX_AVATAR_SIDE && height <= MAX_AVATAR_SIDE;
};

// Parameters that change how the picture is fetched, not which picture it is.
const TRANSPORT_PARAMETERS = ['allow_redirect', 'allow_remote', 'access_token'];
const AUTHENTICATED_THUMBNAIL = '/_matrix/client/v1/media/thumbnail/';

/**
 * The key a thumbnail is kept under: one picture by the authenticated path and its size, whether
 * it was asked for by the legacy path or with transport parameters (the client switches between
 * them as it learns what the server supports, also between an online and an offline start).
 */
export const avatarCacheKey = (url: string): string => {
  const parsed = new URL(url);
  parsed.pathname = parsed.pathname.replace(
    /\/_matrix\/media\/(v3|r0)\/thumbnail\//,
    AUTHENTICATED_THUMBNAIL
  );
  TRANSPORT_PARAMETERS.forEach((name) => parsed.searchParams.delete(name));
  parsed.searchParams.sort();
  return parsed.href;
};

/** Keeps a loaded avatar for offline starts; does nothing for other responses. */
export const rememberAvatar = async (
  url: string,
  response: Response,
  owner: string
): Promise<void> => {
  if (!owner) return;
  const storage = availableCaches();
  if (!storage || !response.ok || !isAvatarThumbnailUrl(url)) return;
  try {
    const cache = await storage.open(avatarCacheName(owner));
    await cache.put(avatarCacheKey(url), response);
    const keys = await cache.keys();
    await Promise.all(
      keys.slice(0, Math.max(0, keys.length - MAX_CACHED_AVATARS)).map((key) => cache.delete(key))
    );
  } catch {
    // A full or unavailable cache only costs the offline picture.
  }
};

/** The avatar kept for `url`, if any. */
export const recallAvatar = async (url: string, owner: string): Promise<Response | undefined> => {
  if (!owner) return undefined;
  const storage = availableCaches();
  if (!storage || !isAvatarThumbnailUrl(url)) return undefined;
  try {
    const cache = await storage.open(avatarCacheName(owner));
    return await cache.match(avatarCacheKey(url));
  } catch {
    return undefined;
  }
};

/** Drops the old shared bucket and buckets that are no longer in the account registry. */
export const pruneAvatarCaches = async (keepOwners: Iterable<string>): Promise<void> => {
  const storage = availableCaches();
  if (!storage) return;
  try {
    await storage.delete(LEGACY_AVATAR_CACHE_NAME);
    if (typeof storage.keys !== 'function') return;
    const keep = new Set(Array.from(keepOwners, avatarCacheName));
    const names = await storage.keys();
    await Promise.all(
      names
        .filter((name) => name.startsWith(AVATAR_CACHE_PREFIX) && !keep.has(name))
        .map((name) => storage.delete(name))
    );
  } catch {
    // Nothing kept, or no cache storage here.
  }
};

/** Removes one account's cached avatars, or all avatar buckets if no owner is given. */
export const forgetAvatars = async (owner?: string): Promise<void> => {
  if (owner === undefined) return pruneAvatarCaches([]);
  const storage = availableCaches();
  if (!storage) return;
  try {
    await Promise.all([
      storage.delete(LEGACY_AVATAR_CACHE_NAME),
      owner ? storage.delete(avatarCacheName(owner)) : undefined,
    ]);
  } catch {
    // Nothing kept, or no cache storage here.
  }
};
