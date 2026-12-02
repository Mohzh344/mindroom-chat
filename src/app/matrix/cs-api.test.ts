import { describe, expect, it, vi } from 'vitest';
import {
  AutoDiscoveryAction,
  autoDiscovery,
  freshFetch,
  isAllowedHomeserverBaseUrl,
  specVersions,
} from './cs-api';

type MockResponse = Pick<Response, 'status' | 'json'>;

const createResponse = (status: number, body?: unknown): MockResponse => ({
  status,
  json: vi.fn().mockResolvedValue(body),
});

describe('isAllowedHomeserverBaseUrl', () => {
  it('allows https urls', () => {
    expect(isAllowedHomeserverBaseUrl('https://matrix.org')).toBe(true);
  });

  it('rejects non-local http urls', () => {
    expect(isAllowedHomeserverBaseUrl('http://matrix.org')).toBe(false);
  });

  it('allows local-network http urls', () => {
    expect(isAllowedHomeserverBaseUrl('http://localhost')).toBe(true);
    expect(isAllowedHomeserverBaseUrl('http://127.0.0.1')).toBe(true);
    expect(isAllowedHomeserverBaseUrl('http://192.168.1.20')).toBe(true);
    expect(isAllowedHomeserverBaseUrl('http://my-hs.local')).toBe(true);
  });
});

describe('autoDiscovery', () => {
  it('fails before fetch for insecure non-local http server', async () => {
    const request = vi.fn();

    const [error, discovery] = await autoDiscovery(request, 'http://matrix.org');

    expect(error).toEqual({
      host: 'http://matrix.org',
      action: AutoDiscoveryAction.FAIL_INSECURE,
    });
    expect(discovery).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
  });

  it('allows local-network http server fallback on 404', async () => {
    const request = vi.fn().mockResolvedValue(createResponse(404));

    const [error, discovery] = await autoDiscovery(request, 'http://192.168.1.20');

    expect(error).toBeUndefined();
    expect(discovery?.['m.homeserver'].base_url).toBe('http://192.168.1.20');
    expect(request).toHaveBeenCalledWith('http://192.168.1.20/.well-known/matrix/client', {
      method: 'GET',
    });
  });

  it('rejects insecure base_url from well-known response', async () => {
    const request = vi
      .fn()
      .mockResolvedValue(
        createResponse(200, { 'm.homeserver': { base_url: 'http://matrix.org' } })
      );

    const [error, discovery] = await autoDiscovery(request, 'matrix.org');

    expect(error).toEqual({
      host: 'https://matrix.org',
      action: AutoDiscoveryAction.FAIL_INSECURE,
    });
    expect(discovery).toBeUndefined();
  });

  it('returns discovery info for secure well-known response', async () => {
    const request = vi
      .fn()
      .mockResolvedValue(
        createResponse(200, { 'm.homeserver': { base_url: 'https://matrix.example.com/' } })
      );

    const [error, discovery] = await autoDiscovery(request, 'matrix.org');

    expect(error).toBeUndefined();
    expect(discovery?.['m.homeserver'].base_url).toBe('https://matrix.example.com');
  });
});

describe('freshFetch', () => {
  it('asks past the HTTP cache', async () => {
    const request = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', request);

    await freshFetch('https://matrix.example.com/_matrix/client/versions', { method: 'GET' });

    expect(request).toHaveBeenCalledWith('https://matrix.example.com/_matrix/client/versions', {
      method: 'GET',
      cache: 'no-store',
    });
    vi.unstubAllGlobals();
  });
});

describe('specVersions', () => {
  it('returns versions for successful homeserver response', async () => {
    const request = vi
      .fn()
      .mockResolvedValue(createResponse(200, { versions: ['r0.6.1'], unstable_features: {} }));

    await expect(
      specVersions(request as unknown as typeof fetch, 'https://matrix.example.com')
    ).resolves.toEqual({
      versions: ['r0.6.1'],
      unstable_features: {},
    });
  });

  it('fails on non-2xx homeserver response', async () => {
    const request = vi.fn().mockResolvedValue(createResponse(502));

    await expect(
      specVersions(request as unknown as typeof fetch, 'https://matrix.example.com')
    ).rejects.toThrow('HTTP 502');
  });

  it.each(['headers', 'body'])('aborts the transport on a stalled %s deadline', async (phase) => {
    const held = new Promise<never>(() => {});
    const json = vi.fn(() => held);
    const request = vi.fn<typeof fetch>(() =>
      phase === 'body' ? Promise.resolve(Object.assign(new Response(), { json })) : held
    );

    await expect(specVersions(request, 'https://matrix.example.com', 1)).rejects.toThrow(
      'Request timed out'
    );
    expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(json).toHaveBeenCalledTimes(phase === 'body' ? 1 : 0);
  });

  it.each([false, true])('stops on caller abort (already aborted: %s)', async (alreadyAborted) => {
    const request = vi.fn<typeof fetch>(() => new Promise(() => {}));
    const controller = new AbortController();
    if (alreadyAborted) controller.abort();
    const result = specVersions(request, 'https://matrix.example.com', undefined, controller.signal);
    controller.abort();

    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    if (alreadyAborted) expect(request).not.toHaveBeenCalled();
    else expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });
});
