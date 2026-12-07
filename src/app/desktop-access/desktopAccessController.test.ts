import type { ScopedDesktopAccess } from '../lib/desktopAccessStatus';
import { withTestAccount } from '../lib/desktopAccessTestFixtures';
// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import type { AuthDict, MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthenticationCancelled } from '../account/uia/useAuthenticatedAction';
import { desktopAccountKey } from '../lib/desktopAccountKey';
import type {
  DesktopAccessBridge,
  DesktopAccessControllerConfig,
  DesktopAccessSnapshot,
  DesktopBridge,
  DesktopShellEvent,
} from '../lib/desktopBridge';
import type { DesktopLoginTokenResult } from './mintDesktopLoginToken';
import type { AgentSetupOfferResult } from './desktopOlmTransport';
import {
  connectDesktopBrowser,
  disconnectAgentFromThisMac,
  disconnectDesktopBrowser,
  openBrowserExtensionDir,
  pairAgentOnThisMac,
  setDesktopBrowserConfig,
  useDesktopAccessSnapshot,
  type DesktopPairingStep,
} from './desktopAccessController';

const bridgeState = vi.hoisted(() => ({ current: undefined as DesktopBridge | undefined }));
const olmMocks = vi.hoisted(() => ({
  requestAgentSetupOffer: vi.fn<() => Promise<AgentSetupOfferResult>>(),
  confirmAgentPairing: vi.fn(),
  disconnectAgentPairing: vi.fn(),
}));
const tokenMock = vi.hoisted(() => ({
  mintDesktopLoginToken: vi.fn<() => Promise<DesktopLoginTokenResult>>(),
}));

vi.mock('../lib/nativeShell', () => ({
  desktopBridge: () => bridgeState.current,
  isDesktopAccessAvailable: () => Boolean(bridgeState.current?.desktopAccess),
}));

vi.mock('./desktopOlmTransport', () => olmMocks);
vi.mock('./mintDesktopLoginToken', () => tokenMock);

const makeSnapshot = (overrides?: {
  sessionState?: string;
  homeserver?: string | null;
  userId?: string | null;
  accessibility?: 'granted' | 'missing' | 'unknown';
  controllers?: DesktopAccessControllerConfig[];
}): ScopedDesktopAccess =>
  withTestAccount({
    availability: 'available',
    helperRunning: true,
    helperError: null,
    helperVersion: '1.2.3',
    browserExtensionPeer: null,
    status: {
      config: {
        state: 'ready',
        revision: 1,
        enabled: true,
        controllers: overrides?.controllers ?? [],
        allowed_app_ids: ['primary-screen'],
        file_roots: [],
        shell_enabled: true,
      },
      pairing: {
        state: 'paired',
        session_state: overrides?.sessionState ?? 'ready',
        homeserver:
          overrides?.homeserver !== undefined ? overrides.homeserver : 'https://example.org',
        user_id: overrides?.userId !== undefined ? overrides.userId : '@alice:example.org',
        device_id: 'HELPER_DEV',
      },

      bridge: { state: 'control', active_action: null, last_error: null },
      authority: {
        control_available: true,
        lease_remaining_seconds: 0,
        control_scope: 'computer',
        controllers: {},
      },
      shell: {
        enabled: true,
        ready: true,
        pending: null,
        auto_approve_remaining_seconds: 0,
        auto_approve_until_revoked: true,
        active_request_id: null,
        handles: [],
        controllers: {},
      },
    },
    consent: {},
    permissions: {
      accessibility: overrides?.accessibility ?? 'granted',
      screen_recording: 'granted',
      gui_permissions_ready: (overrides?.accessibility ?? 'granted') === 'granted',
    },
    relaunchRequired: false,
    browserExtension: null,
  });

const createMockBridge = (initialSnapshot: DesktopAccessSnapshot) => {
  let current = initialSnapshot;
  const listeners = new Set<(event: DesktopShellEvent) => void>();
  const desktopAccess: DesktopAccessBridge = {
    beginSetup: vi.fn(async () => ({ ok: true as const, value: undefined })),
    status: vi.fn(async () => ({ ok: true as const, value: current })),
    login: vi.fn(async () => ({ ok: true as const, value: current })),
    pair: vi.fn(async () => ({
      ok: true as const,
      value: {
        controllerKey: '["@mindroom_general:example.org", "AGENT_DEV", "agent-ed25519"]',
        deviceId: 'HELPER_DEV',
        deviceEd25519: 'helper-ed25519',
        verification: 'ABCD1234EFGH5678',
        confirmationCommand: '!desktop confirm',
        snapshot: current,
      },
    })),
    abortSetup: vi.fn(async () => ({ ok: true as const, value: current })),
    finishSetup: vi.fn(async () => ({ ok: true as const, value: current })),
    updateLimits: vi.fn(async () => ({ ok: true as const, value: current })),
    removeController: vi.fn(async () => ({ ok: true as const, value: current })),
    revokeAccount: vi.fn(async () => ({ ok: true as const, value: current })),
    revokeAll: vi.fn(async () => ({ ok: true as const, value: current })),
    requestPermission: vi.fn(async () => ({ ok: true as const, value: current })),
    relaunch: vi.fn(async () => ({ ok: true as const, value: undefined })),
    listInstalledApps: vi.fn(async () => ({ ok: true as const, value: [] })),
    pickFolder: vi.fn(async () => ({ ok: true as const, value: null })),
    killShellHandle: vi.fn(async () => ({ ok: true as const, value: current })),
    setBrowserConfig: vi.fn(async () => ({ ok: true as const, value: current })),
    browserConnect: vi.fn(async () => ({ ok: true as const, value: current })),
    browserDisconnect: vi.fn(async () => ({ ok: true as const, value: current })),
    openBrowserExtensionDir: vi.fn(async () => ({
      ok: true as const,
      value: {
        ok: true,
        extensionDir: '/Users/alice/Library/Application Support/MindRoom/browser-extension',
      },
    })),
  };

  const bridge = {
    onShellEvent: vi.fn((listener: (event: DesktopShellEvent) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
    desktopAccess,
  } as unknown as DesktopBridge;

  bridgeState.current = bridge;

  return {
    desktopAccess,
    setSnapshot: (next: DesktopAccessSnapshot) => {
      current = next;
    },
    emitShellEvent: (event: DesktopShellEvent) => {
      listeners.forEach((listener) => listener(event));
    },
    listenerCount: () => listeners.size,
  };
};

const mockMx = {
  getUserId: () => '@alice:example.org',
  getAccessToken: () => 'matrix-token',
  getOpenIdToken: async () => ({ access_token: 'openid' }),
  getHomeserverUrl: () => 'https://example.org',
} as unknown as MatrixClient;

const ACCOUNT_KEY = desktopAccountKey(mockMx.getHomeserverUrl(), mockMx.getUserId()!);

const directRunUia = <T>(request: (auth?: AuthDict) => Promise<T>) => request();

const ELIGIBLE_OFFER: AgentSetupOfferResult = {
  offer: {
    v: 1,
    nonce: 'abcdef0123456789abcdef0123456789',
    agent_name: 'general',
    eligible: true,
    homeserver: 'https://example.org',
    user_id: '@alice:example.org',
    code: 'pair-token-xyz',
    cloudflare_access: false,
    error: null,
  },
  controller: {
    user_id: '@mindroom_general:example.org',
    device_id: 'AGENT_DEV',
    ed25519: 'agent-ed25519',
  },
};

const provision = vi.fn<typeof fetch>();

beforeEach(() => {
  provision.mockReset().mockImplementation(async (url) => {
    if (String(url).endsWith('/owned-agents')) return new Response(null, { status: 404 });
    return String(url).endsWith('/check-agents')
      ? Response.json({ owned_usernames: ['mindroom_general'] })
      : Response.json({ connections: [{ namespace: '' }, { namespace: 'ab12' }] });
  });
  vi.stubGlobal('fetch', provision);
  vi.clearAllMocks();
  bridgeState.current = undefined;
  olmMocks.requestAgentSetupOffer.mockResolvedValue(ELIGIBLE_OFFER);
  olmMocks.confirmAgentPairing.mockResolvedValue({
    v: 1,
    nonce: '11111111111111111111111111111111',
    agent_name: 'general',
    ok: true,
    error: null,
  });
  olmMocks.disconnectAgentPairing.mockResolvedValue({
    v: 1,
    nonce: '22222222222222222222222222222222',
    agent_name: 'general',
    ok: true,
    error: null,
  });
  tokenMock.mintDesktopLoginToken.mockResolvedValue({
    kind: 'token',
    loginToken: 'msc3882-token',
    expiresAt: Date.now() + 120_000,
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useDesktopAccessSnapshot', () => {
  it('polls missing accessibility every 1000ms and stops once granted', async () => {
    vi.useFakeTimers();
    const mock = createMockBridge(makeSnapshot({ accessibility: 'missing' }));

    const { result } = renderHook(() =>
      useDesktopAccessSnapshot({ accountKey: ACCOUNT_KEY, pollAccessibility: true })
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.snapshot?.permissions.accessibility).toBe('missing');
    expect(mock.desktopAccess.status).toHaveBeenCalledTimes(1);

    // 1000 ms tick triggers live Accessibility poll.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(mock.desktopAccess.status).toHaveBeenCalledTimes(2);

    // Flip Accessibility to granted; next poll sees granted and stops polling.
    mock.setSnapshot(makeSnapshot({ accessibility: 'granted' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(result.current.snapshot?.permissions.accessibility).toBe('granted');
    expect(mock.desktopAccess.status).toHaveBeenCalledTimes(3);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(mock.desktopAccess.status).toHaveBeenCalledTimes(3);
  });

  it('shares a single cold read and receives pushes without pulling or rolling back', async () => {
    const stale = makeSnapshot({ accessibility: 'missing' });
    const pushed = makeSnapshot();
    const mock = createMockBridge(stale);
    let resolveStatus!: (value: { ok: true; value: DesktopAccessSnapshot }) => void;
    const deferred = new Promise<{ ok: true; value: DesktopAccessSnapshot }>((resolve) => {
      resolveStatus = resolve;
    });
    vi.mocked(mock.desktopAccess.status).mockReturnValueOnce(deferred);
    const useSnapshot = () => useDesktopAccessSnapshot({ accountKey: ACCOUNT_KEY });
    const first = renderHook(useSnapshot);
    const second = renderHook(useSnapshot);
    await act(async () => {
      await Promise.resolve();
    });
    expect(mock.desktopAccess.status).toHaveBeenCalledTimes(1);
    expect(mock.listenerCount()).toBe(1);
    expect(first.result.current.loading).toBe(true);

    act(() => mock.emitShellEvent({ type: 'desktop-access-status', snapshot: pushed }));
    expect(first.result.current.deviceSnapshot).toBe(pushed);
    expect(second.result.current.deviceSnapshot).toBe(pushed);
    expect(first.result.current.loading).toBe(false);
    await act(async () => {
      resolveStatus({ ok: true, value: stale });
    });
    expect(first.result.current.deviceSnapshot).toBe(pushed);
    expect(second.result.current.deviceSnapshot).toBe(pushed);

    first.unmount();
    second.unmount();
    const pushedBetweenMounts = { ...pushed, helperVersion: 'new' };
    mock.emitShellEvent({ type: 'desktop-access-status', snapshot: pushedBetweenMounts });
    const third = renderHook(useSnapshot);
    expect(third.result.current.deviceSnapshot).toBe(pushedBetweenMounts);
    await act(async () => {
      await Promise.resolve();
    });
    expect(mock.desktopAccess.status).toHaveBeenCalledTimes(1);
    expect(mock.listenerCount()).toBe(1);
  });

  it('shares one permission probe when multiple views mount with a cached missing permission', async () => {
    const mock = createMockBridge(makeSnapshot({ accessibility: 'missing' }));
    renderHook(() => useDesktopAccessSnapshot({ accountKey: ACCOUNT_KEY }));
    await act(async () => {});
    expect(mock.desktopAccess.status).toHaveBeenCalledTimes(1);

    const usePermissions = () =>
      useDesktopAccessSnapshot({ accountKey: ACCOUNT_KEY, pollAccessibility: true });
    renderHook(usePermissions);
    renderHook(usePermissions);
    await act(async () => {});
    expect(mock.desktopAccess.status).toHaveBeenCalledTimes(2);
    expect(mock.listenerCount()).toBe(1);
  });

  it('queues one permission reconnect when views mount during a passive read', async () => {
    const initial = makeSnapshot();
    const refreshed = makeSnapshot({ accessibility: 'missing' });
    const mock = createMockBridge(refreshed);
    let resolveStatus!: (value: { ok: true; value: DesktopAccessSnapshot }) => void;
    vi.mocked(mock.desktopAccess.status).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveStatus = resolve;
      })
    );
    renderHook(() => useDesktopAccessSnapshot({ accountKey: ACCOUNT_KEY }));
    const usePermissions = () =>
      useDesktopAccessSnapshot({ accountKey: ACCOUNT_KEY, pollAccessibility: true });
    const first = renderHook(usePermissions);
    const second = renderHook(usePermissions);
    expect(vi.mocked(mock.desktopAccess.status).mock.calls).toEqual([[]]);

    await act(async () => resolveStatus({ ok: true, value: initial }));
    expect(vi.mocked(mock.desktopAccess.status).mock.calls).toEqual([[], ['reconnect']]);
    expect(first.result.current.deviceSnapshot).toBe(refreshed);
    expect(second.result.current.deviceSnapshot).toBe(refreshed);
  });

  it('reprojects pushed status on account changes and never falls back to another homeserver', async () => {
    const mine = makeSnapshot();
    const otherHomeserver = 'https://matrix2.example.org';
    const otherKey = desktopAccountKey(otherHomeserver, mockMx.getUserId()!);
    const other = makeSnapshot({ homeserver: otherHomeserver });
    const deviceSnapshot: DesktopAccessSnapshot = {
      ...other,

      accounts: {
        [ACCOUNT_KEY]: {
          accountKey: ACCOUNT_KEY,
          homeserver: mockMx.getHomeserverUrl(),
          userId: mockMx.getUserId()!,
          status: mine.status!,
          consent: {},
        },
        [otherKey]: {
          accountKey: otherKey,
          homeserver: otherHomeserver,
          userId: mockMx.getUserId()!,
          status: other.status!,
          consent: { 'ctrl:agent': { mode: 'full', grantedAt: 1 } },
        },
      },
    };
    const mock = createMockBridge(deviceSnapshot);
    const { result, rerender } = renderHook(
      ({ accountKey }) => useDesktopAccessSnapshot({ accountKey }),
      {
        initialProps: { accountKey: ACCOUNT_KEY },
      }
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.snapshot?.status?.pairing.homeserver).toBe(mockMx.getHomeserverUrl());
    expect(result.current.snapshot?.consent).toEqual({});

    rerender({ accountKey: otherKey });
    expect(result.current.snapshot?.status?.pairing.homeserver).toBe(otherHomeserver);
    expect(result.current.snapshot?.consent['ctrl:agent']?.mode).toBe('full');

    const pushed = {
      ...deviceSnapshot,
      accounts: { [otherKey]: deviceSnapshot.accounts[otherKey]! },
    };
    rerender({ accountKey: ACCOUNT_KEY });
    act(() => mock.emitShellEvent({ type: 'desktop-access-status', snapshot: pushed }));
    expect(result.current.snapshot?.status ?? null).toBeNull();
    expect(result.current.snapshot?.consent ?? {}).toEqual({});
  });

  it('returns null cleanly when desktopAccess bridge is unavailable', () => {
    const { result } = renderHook(() =>
      useDesktopAccessSnapshot({ accountKey: ACCOUNT_KEY, pollAccessibility: true })
    );
    expect(result.current.snapshot).toBeNull();
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
  });
});

describe('pairAgentOnThisMac', () => {
  it('reuses an existing matching helper Matrix session without logging in again (2nd-agent live pairing)', async () => {
    const mock = createMockBridge(makeSnapshot({ sessionState: 'ready' }));
    const steps: DesktopPairingStep[] = [];

    const finalSnapshot = await pairAgentOnThisMac(
      mockMx,
      {
        agentUserId: '@mindroom_general:example.org',
        agentName: 'general',
        mode: 'full',
      },
      directRunUia,
      (step) => steps.push(step)
    );

    expect(finalSnapshot).toBeDefined();
    expect(steps).toEqual(['requesting_offer', 'pairing', 'confirming', 'finishing']);
    expect(tokenMock.mintDesktopLoginToken).not.toHaveBeenCalled();
    expect(mock.desktopAccess.login).not.toHaveBeenCalled();
    expect(mock.desktopAccess.pair).toHaveBeenCalledWith(
      {
        controller: {
          userId: '@mindroom_general:example.org',
          deviceId: 'AGENT_DEV',
          ed25519: 'agent-ed25519',
        },
        allowedRequesterIds: ['@alice:example.org'],
        allowedAgentNames: ['general'],
        code: 'pair-token-xyz',
        cloudflareAccess: false,
      },
      ACCOUNT_KEY
    );
    expect(olmMocks.confirmAgentPairing).toHaveBeenCalledWith(
      mockMx,
      ELIGIBLE_OFFER.controller,
      {
        token: 'pair-token-xyz',
        verification: 'ABCD1234EFGH5678',
        deviceId: 'HELPER_DEV',
        deviceEd25519: 'helper-ed25519',
      },
      undefined
    );
    expect(mock.desktopAccess.finishSetup).toHaveBeenCalledWith(
      {
        controllerKey: '["@mindroom_general:example.org", "AGENT_DEV", "agent-ed25519"]',
        agentName: 'general',
        mode: 'full',
      },
      ACCOUNT_KEY
    );
  });

  it('does not mint a token or log in when the reconnect fails', async () => {
    const { desktopAccess } = createMockBridge(makeSnapshot());
    const message = 'Could not read the Desktop Helper session.';
    vi.mocked(desktopAccess.status).mockResolvedValueOnce({
      ok: false,
      code: 'invalid_status',
      message,
    });

    await expect(
      pairAgentOnThisMac(
        mockMx,
        { agentUserId: '@mindroom_general:example.org', agentName: 'general', mode: 'full' },
        directRunUia
      )
    ).rejects.toThrow(message);
    expect(desktopAccess.status).toHaveBeenCalledExactlyOnceWith('reconnect');
    expect(tokenMock.mintDesktopLoginToken).not.toHaveBeenCalled();
    expect(desktopAccess.login).not.toHaveBeenCalled();
    expect(desktopAccess.pair).not.toHaveBeenCalled();
  });

  it('retries first-time pairing after login timed out starting the helper', async () => {
    const ready = makeSnapshot();
    const idle = { ...ready, helperRunning: false, helperVersion: null, accounts: {} };
    const { desktopAccess, setSnapshot } = createMockBridge(idle);
    const message = 'Desktop helper did not say hello.';
    vi.mocked(desktopAccess.login)
      .mockImplementationOnce(async () => {
        setSnapshot({ ...idle, helperError: message });
        return { ok: false, code: 'startup_timeout', message };
      })
      .mockImplementationOnce(async () => {
        setSnapshot(ready);
        return { ok: true, value: ready };
      });
    const pair = () =>
      pairAgentOnThisMac(
        mockMx,
        { agentUserId: '@mindroom_general:example.org', agentName: 'general', mode: 'full' },
        directRunUia
      );

    await expect(pair()).rejects.toThrow(message);
    expect(desktopAccess.login).toHaveBeenCalledTimes(1);
    expect(desktopAccess.pair).not.toHaveBeenCalled();

    await expect(pair()).resolves.toBe(ready);
    expect(desktopAccess.login).toHaveBeenCalledTimes(2);
    expect(desktopAccess.login).toHaveBeenLastCalledWith(
      expect.objectContaining({ replace: false }),
      ACCOUNT_KEY
    );
    expect(desktopAccess.pair).toHaveBeenCalledTimes(1);
  });

  it('mints an MSC3882 login token silently when helper has no session', async () => {
    const mock = createMockBridge(
      makeSnapshot({ sessionState: 'missing', homeserver: null, userId: null })
    );
    const steps: DesktopPairingStep[] = [];

    await pairAgentOnThisMac(
      mockMx,
      {
        agentUserId: '@mindroom_general:example.org',
        agentName: 'general',
        mode: 'restricted',
        limits: { allowedAppIds: ['com.apple.Safari'], shellEnabled: false },
      },
      directRunUia,
      (step) => steps.push(step)
    );

    expect(steps).toEqual(['requesting_offer', 'signing_in', 'pairing', 'confirming', 'finishing']);
    expect(mock.desktopAccess.login).toHaveBeenCalledWith(
      {
        homeserver: 'https://example.org',
        userId: '@alice:example.org',
        method: 'sso',
        loginToken: 'msc3882-token',
        cloudflareAccess: false,
        replace: false,
      },
      ACCOUNT_KEY
    );
    expect(mock.desktopAccess.finishSetup).toHaveBeenCalledWith(
      {
        controllerKey: '["@mindroom_general:example.org", "AGENT_DEV", "agent-ed25519"]',
        agentName: 'general',
        mode: 'restricted',
        allowedAppIds: ['com.apple.Safari'],
        shellEnabled: false,
      },
      ACCOUNT_KEY
    );
  });

  it('falls back to helper browser SSO with replace=true when MSC3882 is unsupported and its keyed session is invalid', async () => {
    const mock = createMockBridge(makeSnapshot({ sessionState: 'invalid' }));
    tokenMock.mintDesktopLoginToken.mockResolvedValue({ kind: 'unsupported' });

    await pairAgentOnThisMac(
      mockMx,
      {
        agentUserId: '@mindroom_general:example.org',
        agentName: 'general',
        mode: 'full',
      },
      directRunUia
    );

    expect(mock.desktopAccess.login).toHaveBeenCalledWith(
      {
        homeserver: 'https://example.org',
        userId: '@alice:example.org',
        method: 'sso',
        cloudflareAccess: false,
        replace: true,
      },
      ACCOUNT_KEY
    );
  });

  it('creates a fresh account slot without replacing another account’s paired session', async () => {
    const homeserver = 'https://other.example.org';
    const userId = '@other:example.org';
    const otherKey = desktopAccountKey(homeserver, userId);
    const other = makeSnapshot({
      homeserver,
      userId,
      controllers: [
        {
          controller_key: 'ctrl:other',
          user_id: '@mindroom_other:example.org',
          device_id: 'OTHER',
          ed25519: 'test-key',
          allowed_requester_ids: [userId],
          allowed_agent_names: ['other'],
        },
      ],
    });
    const { desktopAccess } = createMockBridge({
      ...other,

      accounts: {
        [otherKey]: {
          accountKey: otherKey,
          homeserver,
          userId,
          status: other.status!,
          consent: {},
        },
      },
    });
    const params = {
      agentUserId: ELIGIBLE_OFFER.controller.user_id,
      agentName: 'general',
      mode: 'full',
    } as const;

    await pairAgentOnThisMac(mockMx, params, directRunUia);
    expect(desktopAccess.beginSetup).toHaveBeenCalledExactlyOnceWith(ACCOUNT_KEY);
    expect(desktopAccess.login).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ replace: false }),
      ACCOUNT_KEY
    );
    expect(desktopAccess.pair).toHaveBeenCalledExactlyOnceWith(expect.any(Object), ACCOUNT_KEY);
    expect(desktopAccess.finishSetup).toHaveBeenCalledExactlyOnceWith(
      expect.any(Object),
      ACCOUNT_KEY
    );

    olmMocks.confirmAgentPairing.mockRejectedValueOnce(new Error('Confirmation failed.'));
    await expect(pairAgentOnThisMac(mockMx, params, directRunUia)).rejects.toThrow(
      'Confirmation failed.'
    );
    expect(desktopAccess.abortSetup).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      ACCOUNT_KEY
    );
  });

  it('aborts cleanly on UIA cancellation and surfaces ineligible offer errors', async () => {
    const mock = createMockBridge(
      makeSnapshot({ sessionState: 'missing', homeserver: null, userId: null })
    );
    tokenMock.mintDesktopLoginToken.mockResolvedValue({ kind: 'cancelled' });

    await expect(
      pairAgentOnThisMac(
        mockMx,
        {
          agentUserId: '@mindroom_general:example.org',
          agentName: 'general',
          mode: 'full',
        },
        directRunUia
      )
    ).rejects.toBeInstanceOf(AuthenticationCancelled);
    expect(mock.desktopAccess.login).not.toHaveBeenCalled();
    expect(mock.desktopAccess.pair).not.toHaveBeenCalled();

    olmMocks.requestAgentSetupOffer.mockResolvedValue({
      offer: {
        v: 1,
        nonce: 'abcdef0123456789abcdef0123456789',
        agent_name: 'general',
        eligible: false,
        homeserver: null,
        user_id: null,
        code: null,
        cloudflare_access: false,
        error: 'Desktop pairing is disabled by server policy.',
      },
      controller: ELIGIBLE_OFFER.controller,
    });

    await expect(
      pairAgentOnThisMac(
        mockMx,
        {
          agentUserId: '@mindroom_general:example.org',
          agentName: 'general',
          mode: 'full',
        },
        directRunUia
      )
    ).rejects.toThrow('Desktop pairing is disabled by server policy.');
  });

  it('uses authoritative offer.agent_name from namespaced agents in pair and finishSetup', async () => {
    const mock = createMockBridge(makeSnapshot({ sessionState: 'ready' }));
    olmMocks.requestAgentSetupOffer.mockResolvedValue({
      offer: {
        ...ELIGIBLE_OFFER.offer,
        agent_name: 'writer',
      },
      controller: {
        user_id: '@mindroom_writer_ab12:example.org',
        device_id: 'WRITER_DEV',
        ed25519: 'writer-ed25519',
      },
    });

    await pairAgentOnThisMac(
      mockMx,
      {
        agentUserId: '@mindroom_writer_ab12:example.org',
        agentName: 'writer_ab12',
        mode: 'full',
      },
      directRunUia
    );

    expect(mock.desktopAccess.pair).toHaveBeenCalledWith(
      expect.objectContaining({
        allowedAgentNames: ['writer'],
      }),
      ACCOUNT_KEY
    );
    expect(mock.desktopAccess.finishSetup).toHaveBeenCalledWith(
      expect.objectContaining({
        agentName: 'writer',
      }),
      ACCOUNT_KEY
    );
  });

  it('calls abortSetup to roll back a newly-paired controller when confirmAgentPairing fails', async () => {
    const mock = createMockBridge(makeSnapshot({ sessionState: 'ready' }));
    olmMocks.confirmAgentPairing.mockRejectedValueOnce(new Error('Confirmation timed out.'));

    await expect(
      pairAgentOnThisMac(
        mockMx,
        {
          agentUserId: '@mindroom_general:example.org',
          agentName: 'general',
          mode: 'full',
        },
        directRunUia
      )
    ).rejects.toThrow('Confirmation timed out.');

    expect(mock.desktopAccess.abortSetup).toHaveBeenCalledWith(
      '["@mindroom_general:example.org", "AGENT_DEV", "agent-ed25519"]',
      ACCOUNT_KEY
    );
    expect(mock.desktopAccess.finishSetup).not.toHaveBeenCalled();

    // Also rolls back when confirmAgentPairing returns ok: false.
    vi.mocked(mock.desktopAccess.abortSetup).mockClear();
    olmMocks.confirmAgentPairing.mockResolvedValueOnce({
      v: 1,
      nonce: '11111111111111111111111111111111',
      agent_name: 'general',
      ok: false,
      error: 'Verification mismatch.',
    });

    await expect(
      pairAgentOnThisMac(
        mockMx,
        {
          agentUserId: '@mindroom_general:example.org',
          agentName: 'general',
          mode: 'full',
        },
        directRunUia
      )
    ).rejects.toThrow('Verification mismatch.');

    expect(mock.desktopAccess.abortSetup).toHaveBeenCalledWith(
      '["@mindroom_general:example.org", "AGENT_DEV", "agent-ed25519"]',
      ACCOUNT_KEY
    );
    expect(mock.desktopAccess.finishSetup).not.toHaveBeenCalled();
  });
});

describe('pairAgentOnThisMac setup authorization and offer pinning', () => {
  const params = {
    agentUserId: '@mindroom_general:example.org',
    agentName: 'general',
    mode: 'full' as const,
  };

  it.each(['unowned', 'outage'])(
    'denies %s provisioning before any setup side effects',
    async (result) => {
      const { desktopAccess } = createMockBridge(makeSnapshot({ sessionState: 'missing' }));
      provision.mockImplementation(async (url) => {
        if (String(url).endsWith('/owned-agents')) return new Response(null, { status: 404 });
        return result === 'outage'
          ? new Response(null, { status: 503 })
          : Response.json({ connections: [{ namespace: 'mine' }] });
      });
      await expect(
        pairAgentOnThisMac(
          mockMx,
          { ...params, agentUserId: '@mindroom_general_other:example.org' },
          directRunUia
        )
      ).rejects.toThrow(result === 'outage' ? /503/ : /does not belong/);
      expect(olmMocks.requestAgentSetupOffer).not.toHaveBeenCalled();
      for (const call of [
        desktopAccess.beginSetup,
        desktopAccess.login,
        desktopAccess.pair,
        desktopAccess.finishSetup,
      ]) {
        expect(call).not.toHaveBeenCalled();
      }
    }
  );

  it('passes the exact-name exempt binding and stops when offer verification rejects', async () => {
    const { desktopAccess } = createMockBridge(makeSnapshot({ sessionState: 'missing' }));
    const agentUserId = '@mindroom_code_helper:example.org';
    provision.mockImplementation(async (url) => {
      if (String(url).endsWith('/owned-agents')) return new Response(null, { status: 404 });
      return String(url).endsWith('/check-agents')
        ? Response.json({ owned_usernames: ['mindroom_code_helper'] })
        : Response.json({ connections: [{ namespace: '' }] });
    });
    olmMocks.requestAgentSetupOffer.mockRejectedValueOnce(
      new Error('The offer does not match the Matrix ID.')
    );
    await expect(
      pairAgentOnThisMac(mockMx, { ...params, agentUserId, agentName: 'code_helper' }, directRunUia)
    ).rejects.toThrow(/Matrix ID/);
    expect(olmMocks.requestAgentSetupOffer).toHaveBeenCalledWith(
      mockMx,
      agentUserId,
      'code_helper',
      { allowAnyNamespaceSuffix: false, expectedNamespace: undefined },
      undefined
    );
    expect(desktopAccess.status).not.toHaveBeenCalled();
    expect(desktopAccess.login).not.toHaveBeenCalled();
    expect(desktopAccess.pair).not.toHaveBeenCalled();
    expect(desktopAccess.finishSetup).not.toHaveBeenCalled();
  });

  it('opens the setup authorization with beginSetup before it waits for the setup offer', async () => {
    const mock = createMockBridge(makeSnapshot({ sessionState: 'ready' }));

    await pairAgentOnThisMac(mockMx, params, directRunUia);

    expect(mock.desktopAccess.beginSetup).toHaveBeenCalledExactlyOnceWith(ACCOUNT_KEY);
    const [began] = vi.mocked(mock.desktopAccess.beginSetup).mock.invocationCallOrder;
    const [offered] = olmMocks.requestAgentSetupOffer.mock.invocationCallOrder;
    expect(began).toBeLessThan(offered ?? 0);
  });

  it('asks the agent for nothing when the click is too old to open the setup authorization', async () => {
    const mock = createMockBridge(makeSnapshot({ sessionState: 'ready' }));
    vi.mocked(mock.desktopAccess.beginSetup).mockResolvedValue({
      ok: false,
      code: 'NO_USER_GESTURE',
    });

    await expect(pairAgentOnThisMac(mockMx, params, directRunUia)).rejects.toThrow(
      'NO_USER_GESTURE'
    );
    expect(olmMocks.requestAgentSetupOffer).not.toHaveBeenCalled();
    expect(mock.desktopAccess.pair).not.toHaveBeenCalled();
  });

  it.each([
    ['another homeserver', { homeserver: 'https://evil.example' }, /homeserver/i],
    ['another account', { user_id: '@mallory:example.org' }, /account/i],
  ])(
    'rejects a setup offer that names %s before it touches the helper session',
    async (_label, forged, message) => {
      // The helper has no session, so an accepted offer would sign it in at the named server.
      const mock = createMockBridge(
        makeSnapshot({ sessionState: 'missing', homeserver: null, userId: null })
      );
      tokenMock.mintDesktopLoginToken.mockResolvedValue({ kind: 'unsupported' });
      olmMocks.requestAgentSetupOffer.mockResolvedValue({
        offer: { ...ELIGIBLE_OFFER.offer, ...forged },
        controller: ELIGIBLE_OFFER.controller,
      });
      const steps: DesktopPairingStep[] = [];

      await expect(
        pairAgentOnThisMac(mockMx, params, directRunUia, (step) => steps.push(step))
      ).rejects.toThrow(message);

      expect(steps).toEqual(['requesting_offer']);
      expect(mock.desktopAccess.status).not.toHaveBeenCalled();
      expect(tokenMock.mintDesktopLoginToken).not.toHaveBeenCalled();
      expect(mock.desktopAccess.login).not.toHaveBeenCalled();
      expect(mock.desktopAccess.pair).not.toHaveBeenCalled();
      expect(mock.desktopAccess.finishSetup).not.toHaveBeenCalled();
    }
  );
});

describe('disconnectAgentFromThisMac', () => {
  it('removes controller locally and sends best-effort Olm disconnect even when agent is unreachable', async () => {
    const mock = createMockBridge(makeSnapshot());
    olmMocks.disconnectAgentPairing.mockRejectedValue(new Error('Agent offline'));

    await disconnectAgentFromThisMac(
      mockMx,
      '["@mindroom_general:example.org", "AGENT_DEV", "agent-ed25519"]',
      '@mindroom_general:example.org',
      'general'
    );

    expect(mock.desktopAccess.removeController).toHaveBeenCalledWith(
      '["@mindroom_general:example.org", "AGENT_DEV", "agent-ed25519"]',
      ACCOUNT_KEY
    );
    expect(olmMocks.disconnectAgentPairing).toHaveBeenCalledWith(
      mockMx,
      '@mindroom_general:example.org',
      'general',
      undefined,
      expect.any(Number)
    );
  });
});

describe('desktop browser control helpers', () => {
  it('forwards setDesktopBrowserConfig, connectDesktopBrowser, and disconnectDesktopBrowser through the bridge', async () => {
    const snapshot = makeSnapshot();
    const mock = createMockBridge(snapshot);

    expect(
      await setDesktopBrowserConfig(
        {
          enabled: true,
          mode: 'cdp',
          cdpUrl: 'http://127.0.0.1:9222',
          allowLoopback: true,
        },
        ACCOUNT_KEY
      )
    ).toBe(snapshot);
    expect(mock.desktopAccess.setBrowserConfig).toHaveBeenCalledWith(
      {
        enabled: true,
        mode: 'cdp',
        cdpUrl: 'http://127.0.0.1:9222',
        allowLoopback: true,
      },
      ACCOUNT_KEY
    );

    expect(await connectDesktopBrowser(ACCOUNT_KEY)).toBe(snapshot);
    expect(mock.desktopAccess.browserConnect).toHaveBeenCalledExactlyOnceWith(ACCOUNT_KEY);

    expect(await disconnectDesktopBrowser(ACCOUNT_KEY)).toBe(snapshot);
    expect(mock.desktopAccess.browserDisconnect).toHaveBeenCalledExactlyOnceWith(ACCOUNT_KEY);

    expect(await openBrowserExtensionDir()).toEqual({
      ok: true,
      extensionDir: '/Users/alice/Library/Application Support/MindRoom/browser-extension',
    });
    expect(mock.desktopAccess.openBrowserExtensionDir).toHaveBeenCalledTimes(1);
  });

  it('throws the helper error message when browser IPC calls fail', async () => {
    const mock = createMockBridge(makeSnapshot());
    vi.mocked(mock.desktopAccess.browserConnect).mockResolvedValueOnce({
      ok: false,
      code: 'browser_unavailable',
      message: 'Browser integration is disabled.',
    });

    await expect(connectDesktopBrowser(ACCOUNT_KEY)).rejects.toThrow(
      'Browser integration is disabled.'
    );
  });
});
