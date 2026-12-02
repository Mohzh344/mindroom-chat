// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { Capacitor, CapacitorHttp } from '@capacitor/core';
import type { MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getClientConfig } from '../config/useClientConfig';
import { notifyLocalMindroomConnectionsChanged } from '../local-mindroom/provisioning';
import { clearAgentOwnershipCache, requireOwnedAgent, useAgentOwnership } from './agentOwnership';

vi.mock('@capacitor/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@capacitor/core')>();
  return {
    ...actual,
    Capacitor: { ...actual.Capacitor, isNativePlatform: vi.fn(() => false) },
    CapacitorHttp: { request: vi.fn() },
  };
});
vi.mock('../config/useClientConfig', () => ({ getClientConfig: vi.fn() }));
const mintToken = vi.fn<MatrixClient['getOpenIdToken']>();
const openIdToken: Awaited<ReturnType<MatrixClient['getOpenIdToken']>> = {
  access_token: 'openid',
  token_type: 'Bearer',
  matrix_server_name: 'mindroom.chat',
  expires_in: 3600,
};
const client = (server = 'mindroom.chat', user = 'alice', token: string | null = 'matrix-token') =>
  ({
    getUserId: () => `@${user}:${server}`,
    getHomeserverUrl: () => `https://${server}`,
    getAccessToken: () => token,
    getOpenIdToken: mintToken,
  }) as unknown as MatrixClient;
const hosted = client();
const selfHosted = client('example.org');
const code = '@mindroom_code_ab12cd34:mindroom.chat';
const safe = '@mindroom_code:example.org';
const connections = (...entries: unknown[]) => Response.json({ connections: entries });
const ownInstall = { namespace: ' AB12CD34 ', client_name: ' Studio Mac ' };
const request = vi.fn<typeof fetch>();
let listing: () => Response;
let check: () => Response;
const listingCalls = () =>
  request.mock.calls.filter(([url]) => String(url).endsWith('/connections'));
const checkCalls = () =>
  request.mock.calls.filter(([url]) => String(url).endsWith('/check-agents'));

beforeEach(() => {
  clearAgentOwnershipCache();
  vi.mocked(Capacitor.isNativePlatform).mockReturnValue(false);
  vi.mocked(CapacitorHttp.request).mockReset();
  vi.mocked(getClientConfig).mockReset();
  listing = () => connections(ownInstall);
  check = () => Response.json({ owned_usernames: [] });
  mintToken.mockReset().mockResolvedValue(openIdToken);
  request.mockReset().mockImplementation(async (url) => {
    if (String(url).endsWith('/connections')) return listing();
    if (String(url).endsWith('/check-agents')) return check();
    throw new Error(`Unexpected provisioning URL: ${String(url)}`);
  });
  vi.stubGlobal('fetch', request);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const force = { forceRefresh: true };

describe('desktop agent ownership', () => {
  it('matches only the viewer’s active namespaces and rejects non-agents before HTTP', async () => {
    for (const invalid of [
      '@human:mindroom.chat',
      '@mindroom_router:mindroom.chat',
      '@mindroom_code:evil.org',
    ]) {
      await expect(requireOwnedAgent(hosted, invalid, force)).rejects.toThrow(/does not belong/);
    }
    expect(request).not.toHaveBeenCalled();
    listing = () =>
      connections(
        ownInstall,
        { namespace: 'ef12', revoked_at: '' },
        { namespace: '', revokedAt: false },
        { revoked_at: '2026-11-15' }
      );
    await expect(requireOwnedAgent(hosted, code)).resolves.toEqual({
      owned: true,
      source: 'namespace',
      matchedNamespace: 'ab12cd34',
      installName: 'Studio Mac',
    });
    for (const localpart of ['code', 'code_ab12cd35', '_ab12cd34', 'code_ef12']) {
      await expect(
        requireOwnedAgent(hosted, `@mindroom_${localpart}:mindroom.chat`)
      ).rejects.toThrow(/does not belong/);
    }
    expect(listingCalls()).toHaveLength(1);
  });

  it.each([{}, { namespace: '  ' }, { namespace: null }, { namespace: 'ab_12' }, null])(
    'fails closed on an invalid active connection %j',
    async (bad) => {
      listing = () => connections(ownInstall, bad);
      await expect(requireOwnedAgent(hosted, code, force)).rejects.toThrow();
    }
  );

  it('checks every exempt name with OpenID and denies a plain name the backend does not own', async () => {
    listing = () => connections({ namespace: '' });
    await expect(
      requireOwnedAgent(hosted, '@mindroom_general:mindroom.chat', force)
    ).rejects.toThrow(/does not belong/);
    expect(checkCalls().map(([, init]) => init?.body)).toEqual([
      '{"usernames":["mindroom_general"]}',
    ]);
    check = () => Response.json({ owned_usernames: [3, 'MINDROOM_CODE_AB12CD34'] });
    await expect(requireOwnedAgent(hosted, code, force)).resolves.toMatchObject({
      source: 'exempt',
    });
    expect(request).toHaveBeenLastCalledWith(
      'https://mindroom.chat/v1/local-mindroom/check-agents',
      {
        method: 'POST',
        body: '{"usernames":["mindroom_code_ab12cd34"]}',
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'X-Matrix-OpenID-Token': 'openid',
        },
        signal: expect.any(AbortSignal),
      }
    );
    check = () => Response.json({ owned_usernames: ['mindroom_different_ab12cd34'] });
    await expect(requireOwnedAgent(hosted, code, force)).rejects.toThrow(/does not belong/);
  });

  it('falls back only on 404, excluding both known namespace formats', async () => {
    listing = () => connections({ namespace: '' });
    check = () => new Response(null, { status: 404 });
    await expect(
      requireOwnedAgent(hosted, '@mindroom_general:mindroom.chat', force)
    ).resolves.toMatchObject({ source: 'exempt' });
    for (const user of [code, '@mindroom_code_qrstuvwx:mindroom.chat']) {
      await expect(requireOwnedAgent(hosted, user, force)).rejects.toThrow(/does not belong/);
    }
    await expect(
      requireOwnedAgent(hosted, '@mindroom_code_helper:mindroom.chat', force)
    ).resolves.toMatchObject({ source: 'exempt' });
    for (const response of [
      new Response(null, { status: 500 }),
      Response.json({ owned_usernames: 'mindroom_code_helper' }),
    ]) {
      check = () => response;
      await expect(
        requireOwnedAgent(hosted, '@mindroom_code_helper:mindroom.chat', force)
      ).rejects.toThrow();
    }
  });

  it('checks ownership on a managed custom homeserver even with the sidebar item hidden', async () => {
    vi.mocked(getClientConfig).mockReturnValue({ sidebar: { showMindRoom: false } });
    await expect(
      requireOwnedAgent(selfHosted, '@mindroom_code_ab12cd34:example.org', force)
    ).resolves.toMatchObject({ source: 'namespace' });
    await expect(requireOwnedAgent(selfHosted, safe, force)).rejects.toThrow(/does not belong/);
    expect(listingCalls()).toHaveLength(2);
  });

  it('tolerates a browser network/CORS failure only for an optional cross-origin listing', async () => {
    request.mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(requireOwnedAgent(selfHosted, safe, force)).resolves.toMatchObject({
      source: 'unmanaged',
      unverifiedCrossOriginBrowser: true,
    });
    await expect(requireOwnedAgent(hosted, code, force)).rejects.toMatchObject({ status: 0 });
    vi.mocked(getClientConfig).mockReturnValue({
      sidebar: { mindRoomProvisioningUrl: 'https://example.org' },
    });
    await expect(requireOwnedAgent(selfHosted, safe, force)).rejects.toMatchObject({ status: 0 });
    vi.mocked(getClientConfig).mockReturnValue(undefined);
    const here = client(globalThis.location.host);
    vi.spyOn(here, 'getHomeserverUrl').mockReturnValue(globalThis.location.origin);
    await expect(
      requireOwnedAgent(here, `@mindroom_code:${globalThis.location.host}`, force)
    ).rejects.toMatchObject({ status: 0 });
    expect(mintToken).toHaveBeenCalledTimes(4);
  });

  it('fails closed when Electron or Capacitor cannot reach optional provisioning', async () => {
    const provisioningRequest = vi
      .fn()
      .mockResolvedValue({ ok: false, code: 'PROVISIONING_REQUEST_FAILED' });
    vi.stubGlobal('mindroomDesktop', { provisioningRequest });
    await expect(requireOwnedAgent(selfHosted, safe, force)).rejects.toMatchObject({ status: 0 });
    expect(provisioningRequest).toHaveBeenCalledOnce();
    vi.stubGlobal('mindroomDesktop', undefined);
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(true);
    const nativeRequest = vi
      .mocked(CapacitorHttp.request)
      .mockRejectedValue(new TypeError('offline'));
    await expect(requireOwnedAgent(selfHosted, safe, force)).rejects.toMatchObject({ status: 0 });
    expect(nativeRequest).toHaveBeenCalledOnce();
    expect(request).not.toHaveBeenCalled();
  });

  it.each([200, 404, 405, 500])(
    'probes the custom homeserver rather than a foreign bundled override (HTTP %s)',
    async (status) => {
      vi.mocked(getClientConfig).mockReturnValue({
        sidebar: { mindRoomProvisioningUrl: 'https://mindroom.chat' },
      });
      const custom = client('matrix.acme.com');
      const user = '@mindroom_code_ab12cd34:matrix.acme.com';
      listing = () => (status === 200 ? connections(ownInstall) : new Response(null, { status }));
      const decision = requireOwnedAgent(custom, user, force);
      if (status === 200) {
        await expect(decision).resolves.toMatchObject({ source: 'namespace' });
        await expect(
          requireOwnedAgent(custom, '@mindroom_code_other:matrix.acme.com', force)
        ).rejects.toThrow(/does not belong/);
      } else if (status === 500) {
        await expect(decision).rejects.toMatchObject({ status });
      } else {
        await expect(decision).resolves.toMatchObject({ source: 'unmanaged' });
      }
      expect(mintToken).toHaveBeenCalledTimes(status === 200 ? 2 : 1);
      expect(request.mock.calls.map(([url]) => String(url))).toEqual(
        Array<string>(status === 200 ? 2 : 1).fill(
          'https://matrix.acme.com/v1/local-mindroom/connections'
        )
      );
    }
  );

  it('ignores a cross-origin override on hosted accounts even with Local MindRoom disabled', async () => {
    vi.mocked(getClientConfig).mockReturnValue({
      sidebar: { showMindRoom: false, mindRoomProvisioningUrl: 'https://other.org' },
    });
    await expect(requireOwnedAgent(hosted, code, force)).resolves.toMatchObject({ owned: true });
    expect(request.mock.calls.map(([url]) => new URL(String(url)).origin)).toEqual([
      'https://mindroom.chat',
    ]);
  });

  it('caches the optional self-hosted fallback for five minutes, not for the whole session', async () => {
    listing = () => new Response(null, { status: 404 });
    await expect(requireOwnedAgent(selfHosted, safe)).resolves.toMatchObject({
      source: 'unmanaged',
    });
    const now = vi.spyOn(Date, 'now');
    const expires = Date.now() + 5 * 60_000;
    now.mockReturnValue(expires - 100);
    await expect(requireOwnedAgent(selfHosted, safe)).resolves.toMatchObject({
      source: 'unmanaged',
    });
    expect(listingCalls()).toHaveLength(1);
    now.mockReturnValue(expires + 100);
    await expect(requireOwnedAgent(selfHosted, safe)).resolves.toMatchObject({
      source: 'unmanaged',
    });
    expect(listingCalls()).toHaveLength(2);
    await expect(requireOwnedAgent(hosted, code, force)).rejects.toMatchObject({ status: 404 });
    vi.mocked(getClientConfig).mockReturnValue({
      sidebar: { mindRoomProvisioningUrl: 'https://example.org/path' },
    });
    await expect(requireOwnedAgent(selfHosted, safe)).rejects.toMatchObject({ status: 404 });
    expect(listingCalls()).toHaveLength(4);
  });

  it.each([201, 401, 403, 429, 500])(
    'fails closed on unexpected provisioning HTTP %s',
    async (status) => {
      listing = () => Response.json({ connections: [{ namespace: '' }] }, { status });
      await expect(requireOwnedAgent(selfHosted, safe, force)).rejects.toMatchObject({ status });
    }
  );

  it('fails closed on malformed 200s, network errors, token errors and missing authentication', async () => {
    for (const bad of [
      () => Response.json(null),
      () => Response.json({ connections: {} }),
      () => new Response('<html>'),
      () => {
        throw new Error('Unexpected transport failure');
      },
    ]) {
      listing = bad;
      await expect(requireOwnedAgent(selfHosted, safe, force)).rejects.toThrow();
    }
    mintToken.mockRejectedValueOnce(
      Object.assign(new Error('OpenID unsupported'), { status: 404 })
    );
    await expect(requireOwnedAgent(selfHosted, safe, force)).rejects.toMatchObject({ status: 404 });
    mintToken.mockResolvedValueOnce({ ...openIdToken, access_token: '' });
    await expect(requireOwnedAgent(selfHosted, safe, force)).rejects.toThrow(/no OpenID token/);
    request.mockClear();
    await expect(
      requireOwnedAgent(client('example.org', 'alice', null), safe, force)
    ).rejects.toThrow(/signed in/);
    expect(request).not.toHaveBeenCalled();
  });

  it('deduplicates passive checks, expires them after five minutes, invalidates by account, and bypasses on force', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const bob = client('mindroom.chat', 'bob');
    await Promise.all([
      requireOwnedAgent(hosted, code),
      requireOwnedAgent(hosted, code),
      requireOwnedAgent(bob, code),
    ]);
    expect(listingCalls()).toHaveLength(2);
    listing = () => connections({ ...ownInstall, revoked_at: '2026-11-01' });
    await expect(requireOwnedAgent(hosted, code, force)).rejects.toThrow(/does not belong/);
    await expect(requireOwnedAgent(hosted, code)).resolves.toMatchObject({ owned: true });
    notifyLocalMindroomConnectionsChanged('@alice:mindroom.chat');
    await expect(requireOwnedAgent(hosted, code)).rejects.toThrow(/does not belong/);
    await expect(requireOwnedAgent(bob, code)).resolves.toMatchObject({ owned: true });
    now.mockReturnValue(301_001);
    await expect(requireOwnedAgent(bob, code)).rejects.toThrow(/does not belong/);
    expect(listingCalls()).toHaveLength(5);
  });

  it('does not cache failed policies and updates mounted readers on Retry', async () => {
    const candidates = [{ userId: code }];
    listing = () => new Response(null, { status: 500 });
    const passive = renderHook(() => useAgentOwnership(hosted, candidates));
    await waitFor(() => expect(passive.result.current.kind).toBe('error'));
    expect(listingCalls()).toHaveLength(1);
    listing = () => connections(ownInstall);
    await expect(requireOwnedAgent(hosted, code)).resolves.toMatchObject({ source: 'namespace' });
    expect(listingCalls()).toHaveLength(2);
    const modal = renderHook(() => useAgentOwnership(hosted, candidates));
    await waitFor(() => expect(modal.result.current.owned?.has(code)).toBe(true));
    listing = () => connections();
    act(() => modal.result.current.retry());
    await waitFor(() => expect(passive.result.current.owned?.has(code)).toBe(false));
    expect(listingCalls()).toHaveLength(3);
  });

  it.each([3, 65])(
    'batches %i usernames including plain exempt names with one SDK-issued OpenID token',
    async (count) => {
      listing = () => connections({ namespace: '' }, ownInstall);
      const usernames = [
        'mindroom_code',
        ...Array.from({ length: count - 1 }, (_, index) => `mindroom_code_helper${index}`),
      ];
      const ids = usernames.map((name) => `@${name}:mindroom.chat`);
      const candidates = [code, ...ids].map((userId) => ({ userId }));
      check = () =>
        Response.json({ owned_usernames: [usernames[0]?.toUpperCase(), usernames.at(-1)] });
      const { result } = renderHook(() => useAgentOwnership(hosted, candidates));
      await waitFor(() => expect(result.current.kind).toBe('ready'));
      expect(result.current.owned?.get(code)?.source).toBe('namespace');
      expect(result.current.owned?.get(ids[0]!)?.source).toBe('exempt');
      expect(result.current.owned?.get(ids.at(-1)!)?.source).toBe('exempt');
      expect(result.current.owned?.has(ids[1]!)).toBe(false);
      expect(mintToken).toHaveBeenCalledTimes(1);
      expect(listingCalls()).toHaveLength(1);
      const batches = checkCalls().map(
        ([, init]) => (JSON.parse(String(init?.body)) as { usernames: string[] }).usernames
      );
      expect(batches.map((batch) => batch.length)).toEqual(count > 64 ? [64, 1] : [count]);
      expect(batches.flat().sort()).toEqual([...usernames].sort());
    }
  );

  it('does not reload exempt ownership when candidates are reordered or display names change', async () => {
    listing = () => connections({ namespace: '' });
    check = () => Response.json({ owned_usernames: ['mindroom_code_ab12cd34'] });
    const other = '@mindroom_code_helper:mindroom.chat';
    const initial = [
      { userId: code, name: 'Code' },
      { userId: other, name: 'Helper' },
    ];
    const { result, rerender } = renderHook((candidates) => useAgentOwnership(hosted, candidates), {
      initialProps: initial,
    });
    await waitFor(() => expect(result.current.kind).toBe('ready'));
    rerender([
      { userId: other, name: 'Renamed' },
      { userId: code, name: 'Code' },
    ]);
    expect(result.current.kind).toBe('ready');
    expect(checkCalls()).toHaveLength(1);
  });

  it('enforces the eight-second deadline and never sends a token returned after cancellation', async () => {
    vi.useFakeTimers();
    let resolveToken!: (value: Awaited<ReturnType<MatrixClient['getOpenIdToken']>>) => void;
    mintToken.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveToken = resolve;
        })
    );
    const timeout = expect(requireOwnedAgent(hosted, code, force)).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(8_000);
    await timeout;
    resolveToken(openIdToken);
    await Promise.resolve();
    expect(request).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    const caller = new AbortController();
    const cancelled = expect(
      requireOwnedAgent(hosted, code, { ...force, signal: caller.signal })
    ).rejects.toThrow('closed');
    caller.abort(new Error('closed'));
    await cancelled;
    expect(vi.getTimerCount()).toBe(0);
    await expect(
      requireOwnedAgent(hosted, code, { ...force, signal: caller.signal })
    ).rejects.toThrow('closed');
    expect(mintToken).toHaveBeenCalledTimes(2);
  });
});
