import type { IPreviewUrlResponse } from 'matrix-js-sdk';

export type UrlPreviewClient = {
  getUrlPreview(url: string, ts: number): Promise<IPreviewUrlResponse>;
};

const MAX_URL_PREVIEW_CACHE_ENTRIES = 500;
const resolved = new WeakMap<object, Map<string, IPreviewUrlResponse>>();
const inFlight = new WeakMap<object, Map<string, Promise<IPreviewUrlResponse>>>();

// Match MatrixClient.getUrlPreview so a fragment or a change within a minute reuses the result.
function previewKey(url: string, ts: number): string | undefined {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    return `${Math.floor(ts / 60_000) * 60_000}_${parsed.toString()}`;
  } catch {
    return undefined;
  }
}

function readResolved(entries: Map<string, IPreviewUrlResponse> | undefined, key: string) {
  const raw = entries?.get(key);
  if (entries && raw !== undefined) {
    entries.delete(key);
    entries.set(key, raw);
  }
  return raw;
}

export function peekUrlPreview(owner: object, url: string, ts: number) {
  const entries = resolved.get(owner);
  if (!entries?.size) return undefined;
  const key = previewKey(url, ts);
  return key === undefined ? undefined : readResolved(entries, key);
}

export function fetchUrlPreview(mx: UrlPreviewClient, url: string, ts: number) {
  const key = previewKey(url, ts);
  if (key === undefined) return mx.getUrlPreview(url, ts);
  const entries = resolved.get(mx) ?? new Map<string, IPreviewUrlResponse>();
  const raw = readResolved(entries, key);
  if (raw !== undefined) return Promise.resolve(raw);
  const requests = inFlight.get(mx) ?? new Map<string, Promise<IPreviewUrlResponse>>();
  const pending = requests.get(key);
  if (pending) return pending;

  resolved.set(mx, entries);
  inFlight.set(mx, requests);
  const request = mx
    .getUrlPreview(url, ts)
    .then((preview) => {
      entries.set(key, preview);
      if (entries.size > MAX_URL_PREVIEW_CACHE_ENTRIES) {
        const oldest = entries.keys().next();
        if (!oldest.done) entries.delete(oldest.value);
      }
      return preview;
    })
    .finally(() => {
      requests.delete(key);
    });
  requests.set(key, request);
  return request;
}

export function clearUrlPreviewCache(owner: object): void {
  resolved.delete(owner);
  inFlight.delete(owner);
}
