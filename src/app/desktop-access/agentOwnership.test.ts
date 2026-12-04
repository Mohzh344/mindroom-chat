// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { Capacitor, CapacitorHttp } from '@capacitor/core';
import type { MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getClientConfig } from '../config/useClientConfig';
import { notifyLocalMindroomConnectionsChanged } from '../local-mindroom/provisioning';
import {
  clearAgentOwnershipCache,
  ownedAgentNameBinding,
  requireOwnedAgent,
  useAgentOwnership,
} from './agentOwnership';
import { isValidAgentNameForUserId } from './desktopAccessHelpers';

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
const localAgent = '@mindroom_code_ab12cd34:example.org';
const hostedAgent = '@mindroom_search_ab12cd34:example.org';
const customAgent = '@z.alice.studio:example.org';
const connections = (...entries: unknown[]) => Response.json({ connections: entries });
const ownedAgents = (...entries: [userId: string, agentName: string][]) =>
  Response.json({
    owned_agents: entries.map(([user_id, agent_name]) => ({ user_id, agent_name })),
  });
const httpError = (status: number) => new Response(null, { status });
const deferredResponse = () => {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
};
const ownInstall = { namespace: ' AB12CD34 ', client_name: ' Studio Mac ' };
const request = vi.fn<typeof fetch>();
type Probe = () => Response | Promise<Response>;
let listing: Probe;
let hostedListing: Probe;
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
  hostedListing = () => httpError(404);
  check = () => Response.json({ owned_usernames: [] });
  mintToken.mockReset().mockResolvedValue(openIdToken);
  request.mockReset().mockImplementation(async (url) => {
    if (String(url).endsWith('/connections')) return listing();
    if (String(url).endsWith('/owned-agents')) return hostedListing();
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

  it.each([404, 500])('fails closed when the exempt agent check returns %i', async (status) => {
    listing = () => connections({ namespace: '' }, ownInstall);
    check = () => httpError(status);
    await expect(requireOwnedAgent(hosted, code, force)).resolves.toMatchObject({
      source: 'namespace',
    });
    for (const localpart of ['general', 'code_helper', 'code_ab12cd35']) {
      await expect(
        requireOwnedAgent(hosted, `@mindroom_${localpart}:mindroom.chat`, force)
      ).rejects.toThrow(status === 404 ? /does not belong/ : /500/);
    }
  });

  it('keeps hosted and namespaced room agents when check-agents cannot verify exemptions', async () => {
    listing = () => connections(ownInstall, { namespace: '' });
    hostedListing = () => ownedAgents([customAgent, 'studio']);
    check = () => httpError(404);
    const candidates = [customAgent, localAgent, safe, '@unowned:example.org'].map((userId) => ({
      userId,
    }));
    const { result } = renderHook(() => useAgentOwnership(selfHosted, candidates));
    await waitFor(() => expect(result.current.kind).toBe('ready'));
    expect([...result.current.owned!.keys()].sort()).toEqual([localAgent, customAgent].sort());
    expect(checkCalls().map(([, init]) => init?.body)).toEqual(['{"usernames":["mindroom_code"]}']);
  });

  it('fails closed on a malformed exempt agent check', async () => {
    listing = () => connections({ namespace: '' });
    check = () => Response.json({ owned_usernames: 'mindroom_code_helper' });
    await expect(
      requireOwnedAgent(hosted, '@mindroom_code_helper:mindroom.chat', force)
    ).rejects.toThrow('Invalid Local MindRoom agent check.');
  });

  it('merges local and hosted ownership with parallel probes and one OpenID token', async () => {
    const pendingLocal = deferredResponse();
    listing = () => pendingLocal.promise;
    hostedListing = () => ownedAgents([customAgent, 'studio'], [hostedAgent, 'search']);
    const decision = requireOwnedAgent(selfHosted, hostedAgent);
    try {
      await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    } finally {
      pendingLocal.resolve(connections(ownInstall));
    }
    expect(mintToken).toHaveBeenCalledOnce();
    expect(request.mock.calls).toEqual(
      ['/v1/local-mindroom/connections', '/v1/desktop/owned-agents'].map((path) => [
        `https://example.org${path}`,
        expect.objectContaining({
          method: 'GET',
          headers: { Accept: 'application/json', 'X-Matrix-OpenID-Token': 'openid' },
        }),
      ])
    );
    const ownership = await decision;
    expect(ownership).toEqual({ owned: true, source: 'hosted', agentName: 'search' });
    const binding = ownedAgentNameBinding(ownership);
    expect(binding).toEqual({ expectedAgentName: 'search' });
    expect(isValidAgentNameForUserId('search', hostedAgent, binding)).toBe(true);
    expect(isValidAgentNameForUserId('search_ab12cd34', hostedAgent, binding)).toBe(false);
    await expect(requireOwnedAgent(selfHosted, customAgent)).resolves.toMatchObject({
      source: 'hosted',
      agentName: 'studio',
    });
    await expect(requireOwnedAgent(selfHosted, localAgent)).resolves.toMatchObject({
      source: 'namespace',
    });
    await expect(requireOwnedAgent(selfHosted, safe)).rejects.toThrow(/does not belong/);
  });

  it.each([404, 405])(
    'enforces local ownership when hosted ownership returns %i',
    async (status) => {
      hostedListing = () => httpError(status);
      await expect(requireOwnedAgent(selfHosted, localAgent)).resolves.toMatchObject({
        source: 'namespace',
      });
      await expect(requireOwnedAgent(selfHosted, safe)).rejects.toThrow(/does not belong/);
    }
  );

  it.each([404, 405])(
    'enforces hosted ownership when local connections return %i',
    async (status) => {
      listing = () => httpError(status);
      hostedListing = () => ownedAgents([safe, 'code']);
      await expect(requireOwnedAgent(selfHosted, safe)).resolves.toMatchObject({
        source: 'hosted',
      });
      await expect(requireOwnedAgent(selfHosted, localAgent)).rejects.toThrow(/does not belong/);
      expect(checkCalls()).toHaveLength(0);
    }
  );

  it('enforces ownership on a successful empty listing', async () => {
    listing = () => connections();
    await expect(requireOwnedAgent(selfHosted, safe, force)).rejects.toThrow(/does not belong/);
    listing = () => httpError(404);
    hostedListing = () => ownedAgents();
    await expect(requireOwnedAgent(selfHosted, safe, force)).rejects.toThrow(/does not belong/);
  });

  it('allows unmanaged ownership only if both endpoints are unsupported and probing is optional', async () => {
    listing = () => httpError(404);
    hostedListing = () => httpError(405);
    await expect(requireOwnedAgent(selfHosted, safe, force)).resolves.toEqual({
      owned: true,
      source: 'unmanaged',
    });
    await expect(requireOwnedAgent(selfHosted, customAgent, force)).rejects.toThrow(
      /does not belong/
    );
    vi.mocked(getClientConfig).mockReturnValue({
      sidebar: { mindRoomProvisioningUrl: 'https://example.org' },
    });
    await expect(requireOwnedAgent(selfHosted, safe, force)).rejects.toThrow(/does not belong/);
  });

  it('checks ownership on a managed custom homeserver even with the sidebar item hidden', async () => {
    vi.mocked(getClientConfig).mockReturnValue({ sidebar: { showMindRoom: false } });
    await expect(
      requireOwnedAgent(selfHosted, '@mindroom_code_ab12cd34:example.org', force)
    ).resolves.toMatchObject({ source: 'namespace' });
    await expect(requireOwnedAgent(selfHosted, safe, force)).rejects.toThrow(/does not belong/);
    expect(listingCalls()).toHaveLength(2);
  });

  it.each([0, 404, 405])(
    'allows a v2 invite when an optional browser listing is blocked and the other probe returns %i',
    async (status) => {
      listing = () => {
        throw new TypeError('Failed to fetch');
      };
      hostedListing = status === 0 ? listing : () => httpError(status);
      await expect(requireOwnedAgent(selfHosted, safe)).resolves.toMatchObject({
        source: 'unmanaged',
        unverifiedCrossOriginBrowser: true,
      });
      await expect(requireOwnedAgent(selfHosted, customAgent)).rejects.toThrow(/does not belong/);
    }
  );

  it('fails closed on blocked probes when provisioning is required or same-origin', async () => {
    request.mockRejectedValue(new TypeError('Failed to fetch'));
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
  });

  it('does not fall back when a blocked browser probe is paired with an HTTP error', async () => {
    listing = () => {
      throw new TypeError('Failed to fetch');
    };
    hostedListing = () => httpError(503);
    await expect(requireOwnedAgent(selfHosted, safe, force)).rejects.toMatchObject({ status: 503 });
  });

  it('fails closed when Electron or Capacitor cannot reach optional provisioning', async () => {
    const provisioningRequest = vi
      .fn()
      .mockResolvedValue({ ok: false, code: 'PROVISIONING_REQUEST_FAILED' });
    vi.stubGlobal('mindroomDesktop', { provisioningRequest });
    await expect(requireOwnedAgent(selfHosted, safe, force)).rejects.toMatchObject({ status: 0 });
    expect(provisioningRequest).toHaveBeenCalledTimes(2);
    vi.stubGlobal('mindroomDesktop', undefined);
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(true);
    const nativeRequest = vi
      .mocked(CapacitorHttp.request)
      .mockRejectedValue(new TypeError('offline'));
    await expect(requireOwnedAgent(selfHosted, safe, force)).rejects.toMatchObject({ status: 0 });
    expect(nativeRequest).toHaveBeenCalledTimes(2);
    expect(request).not.toHaveBeenCalled();
  });

  it('does not use the browser fallback in Electron without the provisioning IPC method', async () => {
    vi.stubGlobal('mindroomDesktop', {});
    request.mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(requireOwnedAgent(selfHosted, safe, force)).rejects.toMatchObject({ status: 0 });
  });

  it.each([200, 404, 405, 500])(
    'probes the custom homeserver rather than a foreign bundled override (HTTP %s)',
    async (status) => {
      vi.mocked(getClientConfig).mockReturnValue({
        sidebar: { mindRoomProvisioningUrl: 'https://mindroom.chat' },
      });
      const custom = client('matrix.example');
      const user = '@mindroom_code_ab12cd34:matrix.example';
      listing = () => (status === 200 ? connections(ownInstall) : new Response(null, { status }));
      const decision = requireOwnedAgent(custom, user, force);
      if (status === 200) {
        await expect(decision).resolves.toMatchObject({ source: 'namespace' });
        await expect(
          requireOwnedAgent(custom, '@mindroom_code_other:matrix.example', force)
        ).rejects.toThrow(/does not belong/);
      } else if (status === 500) {
        await expect(decision).rejects.toMatchObject({ status });
      } else {
        await expect(decision).resolves.toMatchObject({ source: 'unmanaged' });
      }
      expect(mintToken).toHaveBeenCalledTimes(status === 200 ? 2 : 1);
      expect(request.mock.calls.map(([url]) => String(url))).toEqual(
        Array.from({ length: status === 200 ? 2 : 1 }).flatMap(() => [
          'https://matrix.example/v1/local-mindroom/connections',
          'https://matrix.example/v1/desktop/owned-agents',
        ])
      );
    }
  );

  it.each(['mindroom.chat', 'MINDROOM.CHAT'])(
    'keeps %s accounts local-only even with a foreign override',
    async (server) => {
      vi.mocked(getClientConfig).mockReturnValue({
        sidebar: { showMindRoom: false, mindRoomProvisioningUrl: 'https://other.org' },
      });
      const unowned = `@mindroom_general:${server}`;
      hostedListing = () => ownedAgents([unowned, 'general']);
      await expect(
        requireOwnedAgent(client(server), `@mindroom_code_ab12cd34:${server}`)
      ).resolves.toMatchObject({ source: 'namespace' });
      await expect(requireOwnedAgent(client(server), unowned)).rejects.toThrow(/does not belong/);
      expect(request.mock.calls.map(([url]) => String(url))).toEqual([
        'https://mindroom.chat/v1/local-mindroom/connections',
      ]);
    }
  );

  it('does not reuse ownership decisions across Matrix homeserver paths', async () => {
    const first = client('example.org');
    const second = client('example.org');
    vi.spyOn(first, 'getHomeserverUrl').mockReturnValue('https://example.org/first');
    vi.spyOn(second, 'getHomeserverUrl').mockReturnValue('https://example.org/second');
    // Same Matrix ID and origin, but separate Matrix accounts served at different paths.
    listing = () => new Response(null, { status: 404 });
    await expect(requireOwnedAgent(first, safe)).resolves.toMatchObject({ owned: true });
    listing = () => connections();
    await expect(requireOwnedAgent(second, safe)).rejects.toThrow(/does not belong/);
    expect(listingCalls()).toHaveLength(2);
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
    await expect(requireOwnedAgent(selfHosted, safe)).rejects.toThrow(/does not belong/);
    expect(listingCalls()).toHaveLength(4);
  });

  describe.each(['connections', 'owned-agents'])('%s probe', (endpoint) => {
    const respond = (probe: Probe) => {
      if (endpoint === 'connections') listing = probe;
      else hostedListing = probe;
    };

    beforeEach(() => {
      // The sibling probe enforces ownership, so errors cannot be ignored even when it owns the agent.
      listing = () => connections(ownInstall);
      hostedListing = () => ownedAgents([customAgent, 'studio']);
    });

    it.each([201, 401, 403, 429, 500, 503])('fails closed on HTTP %i', async (status) => {
      respond(() => httpError(status));
      await expect(requireOwnedAgent(selfHosted, localAgent, force)).rejects.toMatchObject({
        status,
      });
    });

    it('fails closed on malformed payloads and network errors', async () => {
      for (const bad of [
        () => Response.json(null),
        () => Response.json({ connections: {}, owned_agents: {} }),
        () => new Response('<html>'),
        () => {
          throw new Error('Unexpected transport failure');
        },
      ]) {
        respond(bad);
        await expect(requireOwnedAgent(selfHosted, localAgent, force)).rejects.toThrow();
      }
    });

    it('keeps only verified grants if the other cross-origin browser probe is blocked', async () => {
      respond(() => {
        throw new TypeError('Failed to fetch');
      });
      const hostedOnly = endpoint === 'connections';
      await expect(
        requireOwnedAgent(selfHosted, hostedOnly ? customAgent : localAgent, force)
      ).resolves.toMatchObject({
        source: hostedOnly ? 'hosted' : 'namespace',
        unverifiedCrossOriginBrowser: true,
      });
      await expect(
        requireOwnedAgent(selfHosted, hostedOnly ? localAgent : customAgent, force)
      ).rejects.toThrow(/does not belong/);
    });

    it('fails closed on timeout', async () => {
      vi.useFakeTimers();
      const pending = deferredResponse();
      respond(() => pending.promise);
      const decision = expect(requireOwnedAgent(selfHosted, localAgent, force)).rejects.toThrow(
        /timed out/
      );
      await vi.advanceTimersByTimeAsync(8_000);
      expect(request).toHaveBeenCalledTimes(2);
      await decision;
      pending.resolve(httpError(404));
    });
  });

  it('fails closed on token errors and missing authentication', async () => {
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

  it.each([false, true])(
    'refreshes a mounted room when the policy expires (candidate already cached: %s)',
    async (alreadyCached) => {
      vi.useFakeTimers();
      hostedListing = () => ownedAgents();
      if (alreadyCached) {
        await expect(requireOwnedAgent(selfHosted, customAgent)).rejects.toThrow(/does not belong/);
      } else {
        await requireOwnedAgent(selfHosted, localAgent);
      }
      await vi.advanceTimersByTimeAsync(60_000);
      const refresh = deferredResponse();
      hostedListing = () => refresh.promise;
      const { result, unmount } = renderHook(() =>
        useAgentOwnership(selfHosted, [{ userId: customAgent }])
      );
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(result.current.kind).toBe('ready');
      expect(result.current.owned?.has(customAgent)).toBe(false);
      expect(listingCalls()).toHaveLength(1);

      await act(() => vi.advanceTimersByTimeAsync(239_999));
      expect(result.current.owned?.has(customAgent)).toBe(false);
      expect(listingCalls()).toHaveLength(1);
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(listingCalls()).toHaveLength(2);
      expect(result.current.kind).toBe('ready');
      expect(result.current.owned?.has(customAgent)).toBe(false);
      await act(async () => refresh.resolve(ownedAgents([customAgent, 'studio'])));
      expect(result.current.owned?.get(customAgent)).toMatchObject({ agentName: 'studio' });

      unmount();
      await vi.advanceTimersByTimeAsync(300_000);
      expect(listingCalls()).toHaveLength(2);
    }
  );

  it('discovers a custom agent after a 503 without showing loading during automatic retries', async () => {
    vi.useFakeTimers();
    hostedListing = () => httpError(503);
    const { result } = renderHook(() => useAgentOwnership(selfHosted, [{ userId: customAgent }]));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(result.current.kind).toBe('error');
    expect(listingCalls()).toHaveLength(1);

    for (const [index, delay] of [5_000, 10_000, 20_000, 40_000, 60_000].entries()) {
      await act(() => vi.advanceTimersByTimeAsync(delay));
      expect(result.current.kind).toBe('error');
      expect(listingCalls()).toHaveLength(index + 2);
    }

    const retry = deferredResponse();
    hostedListing = () => retry.promise;
    await act(() => vi.advanceTimersByTimeAsync(59_999));
    expect(listingCalls()).toHaveLength(6);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(listingCalls()).toHaveLength(7);
    expect(result.current.kind).toBe('error');

    await act(async () => retry.resolve(ownedAgents([customAgent, 'studio'])));
    expect(result.current.owned?.get(customAgent)).toMatchObject({ agentName: 'studio' });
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
