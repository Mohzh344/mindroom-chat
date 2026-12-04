import type { IPreviewUrlResponse } from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import {
  clearUrlPreviewCache,
  fetchUrlPreview,
  peekUrlPreview,
  type UrlPreviewClient,
} from './urlPreviewCache';

const url = 'https://example.org/guide';
const raw = {
  'og:title': 'Field guide',
  'og:description': 'Notes from the ridge.',
  'og:type': 'website',
  'og:url': url,
};
const client = () => ({
  getUrlPreview: vi.fn<UrlPreviewClient['getUrlPreview']>().mockResolvedValue(raw),
});

function pending() {
  let complete!: (value: IPreviewUrlResponse) => void;
  const promise = new Promise<IPreviewUrlResponse>((resolve) => {
    complete = resolve;
  });
  return { promise, complete };
}

describe('URL preview cache', () => {
  it('shares fragments, URL spelling and timestamps in one minute, but not across buckets', async () => {
    const mx = client();
    const original = 'https://EXAMPLE.org:443/guide#section';
    expect(peekUrlPreview(mx, url, 60_000)).toBeUndefined();
    await expect(fetchUrlPreview(mx, original, 119_999)).resolves.toBe(raw);
    expect(mx.getUrlPreview).toHaveBeenCalledExactlyOnceWith(original, 119_999);
    expect(peekUrlPreview(mx, url, 60_000)).toBe(raw);
    await expect(fetchUrlPreview(mx, `${url}#other`, 60_100)).resolves.toBe(raw);
    expect(mx.getUrlPreview).toHaveBeenCalledOnce();
    expect(peekUrlPreview(mx, url, 120_000)).toBeUndefined();
    await fetchUrlPreview(mx, url, 120_000);
    expect(mx.getUrlPreview).toHaveBeenCalledTimes(2);
  });

  it('delegates invalid URLs without caching them', async () => {
    const mx = client();
    await expect(fetchUrlPreview(mx, 'relative', 0)).resolves.toBe(raw);
    await expect(fetchUrlPreview(mx, 'relative', 0)).resolves.toBe(raw);
    expect(mx.getUrlPreview.mock.calls).toEqual([
      ['relative', 0],
      ['relative', 0],
    ]);
    expect(peekUrlPreview(mx, 'relative', 0)).toBeUndefined();
  });

  it('deduplicates pending requests, caches empty results, and isolates clients', async () => {
    const mx = client();
    const other = client();
    const request = pending();
    mx.getUrlPreview.mockReturnValueOnce(request.promise);
    const first = fetchUrlPreview(mx, url, 0);
    expect(mx.getUrlPreview).toHaveBeenCalledOnce();
    expect(fetchUrlPreview(mx, `${url}#next`, 1)).toBe(first);
    expect(peekUrlPreview(mx, url, 0)).toBeUndefined();
    const empty = {} as IPreviewUrlResponse; // The SDK type requires fields the server can omit.
    request.complete(empty);
    await first;
    expect(peekUrlPreview(mx, url, 0)).toBe(empty);
    await expect(fetchUrlPreview(mx, url, 0)).resolves.toBe(empty);
    expect(mx.getUrlPreview).toHaveBeenCalledOnce();
    expect(peekUrlPreview(other, url, 0)).toBeUndefined();
    await expect(fetchUrlPreview(other, url, 0)).resolves.toBe(raw);
  });

  it('allows retry after a rejected request', async () => {
    const mx = client();
    mx.getUrlPreview.mockRejectedValueOnce(new Error('Unavailable'));
    await expect(fetchUrlPreview(mx, url, 0)).rejects.toThrow('Unavailable');
    expect(peekUrlPreview(mx, url, 0)).toBeUndefined();
    await expect(fetchUrlPreview(mx, url, 0)).resolves.toBe(raw);
  });

  it('evicts the least recently used entry, not the oldest insertion', async () => {
    const mx = client();
    const key = (i: number) => `${url}/${i}`;
    await Promise.all(Array.from({ length: 500 }, (_, i) => fetchUrlPreview(mx, key(i), 0)));
    expect(peekUrlPreview(mx, key(0), 0)).toBe(raw);
    await fetchUrlPreview(mx, key(500), 0);
    expect(peekUrlPreview(mx, key(0), 0)).toBe(raw);
    expect(peekUrlPreview(mx, key(1), 0)).toBeUndefined();
    expect(peekUrlPreview(mx, key(500), 0)).toBe(raw);
  });

  it('clears resolved entries and detaches a pending request from the new cache', async () => {
    const mx = client();
    await fetchUrlPreview(mx, url, 0);
    const old = pending();
    const next = pending();
    mx.getUrlPreview.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
    const first = fetchUrlPreview(mx, url, 60_000);
    clearUrlPreviewCache(mx);
    expect(peekUrlPreview(mx, url, 0)).toBeUndefined();
    const second = fetchUrlPreview(mx, url, 60_000);
    expect(second).not.toBe(first);
    old.complete(raw);
    await first;
    expect(peekUrlPreview(mx, url, 60_000)).toBeUndefined();
    expect(fetchUrlPreview(mx, url, 60_000)).toBe(second);
    next.complete(raw);
    await second;
    expect(peekUrlPreview(mx, url, 60_000)).toBe(raw);
  });
});
