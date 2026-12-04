import { sha256Sync } from './sha256';

/** Canonicalize a Matrix homeserver without query, fragment, or trailing slashes. */
export const normalizeHomeserverUrl = (homeserver: string): string => {
  const url = new URL(homeserver.trim());
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
    throw new Error('Desktop homeserver must be an HTTP(S) URL without credentials.');
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
};

/** Keep the compact UTF-8 JSON payload in sync with Python's desktop_account_key. */
export const desktopAccountKey = (homeserver: string, userId: string): string => {
  if (!userId || userId.trim() !== userId) {
    throw new Error('Desktop user ID must be nonempty and have no surrounding whitespace.');
  }
  const payload = JSON.stringify([normalizeHomeserverUrl(homeserver), userId]);
  return Array.from(sha256Sync(new TextEncoder().encode(payload)), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
};

export const tryDesktopAccountKey = (
  homeserver: string | null | undefined,
  userId: string | null | undefined
): string | null => {
  if (!homeserver || !userId) return null;
  try {
    return desktopAccountKey(homeserver, userId);
  } catch {
    return null;
  }
};

export const isDesktopAccountKey = (value: unknown): value is string =>
  typeof value === 'string' && value.length === 64 && /^[0-9a-f]{64}$/.test(value);
