import { scopeDesktopAccessSnapshot, type ScopedDesktopAccess } from '../lib/desktopAccessStatus';
import { withTestAccount } from '../lib/desktopAccessTestFixtures';
// @vitest-environment jsdom
import type { ComponentProps } from 'react';
import type { FocusTrap } from 'focus-trap-react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopAccountKey } from '../lib/desktopAccountKey';
import type {
  DesktopAccessBridge,
  DesktopAccessExtensionPeer,
  DesktopAccessSetBrowserConfigRequest,
  DesktopAccessSnapshot,
  DesktopBridge,
  DesktopShellEvent,
} from '../lib/desktopBridge';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { desktopAccessModalAtom } from '../navigation/desktopAccessModal';
import { clearAgentOwnershipCache, requireOwnedAgent } from './agentOwnership';

const mocks = vi.hoisted(() => ({
  shellListeners: new Set<(event: DesktopShellEvent) => void>(),
  mx: {
    getUserId: () => '@alice:example.org',
    getHomeserverUrl: () => 'https://matrix.example.org',
    getAccessToken: () => 'matrix-token',
    getOpenIdToken: async () => ({ access_token: 'openid-token' }),
  } as unknown as MatrixClient,
  disconnectAgentFromThisMac: vi.fn(),
  copyToClipboard: vi.fn(async () => true),
}));

// jsdom lays nothing out, so disable display checks for focus-trap-react menus.
vi.mock('focus-trap-react', async (original) => {
  const { FocusTrap: RealTrap } = await original<{ FocusTrap: typeof FocusTrap }>();
  return {
    FocusTrap: ({ focusTrapOptions, ...props }: ComponentProps<typeof FocusTrap>) => (
      <RealTrap
        {...props}
        focusTrapOptions={{ ...focusTrapOptions, tabbableOptions: { displayCheck: 'none' } }}
      />
    ),
  };
});

vi.mock('../lib/dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/dom')>();
  return {
    ...actual,
    copyToClipboard: mocks.copyToClipboard,
  };
});

vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => mocks.mx,
}));

vi.mock('./desktopAccessController', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./desktopAccessController')>();
  return {
    ...actual,
    disconnectAgentFromThisMac: mocks.disconnectAgentFromThisMac,
  };
});

import { CHROME_WEB_STORE_URL, ExtensionSetupTile } from './ExtensionSetupTile';
import { ThisMacSettingsPage } from './ThisMacSettingsPage';

const ACCOUNT_KEY = desktopAccountKey('https://matrix.example.org', '@alice:example.org');
const STORE_INSTALL = 'Install from Chrome Web Store';
const MANUAL_INSTALL = 'Manual / developer install (unpacked)';

const makeSnapshot = (overrides?: Partial<ScopedDesktopAccess>): ScopedDesktopAccess =>
  withTestAccount({
    availability: 'available',
    helperRunning: true,
    helperError: null,
    helperVersion: '2.0.1',
    browserExtensionPeer: null,
    status: {
      config: {
        state: 'ready',
        revision: 3,
        enabled: true,
        controllers: [
          {
            controller_key: 'ctrl:code',
            pairing_id: 'pair-code',
            user_id: '@mindroom_code:example.org',
            device_id: 'DEV1',
            ed25519: 'ED1',
            allowed_requester_ids: ['@alice:example.org'],
            allowed_agent_names: ['code'],
          },
          {
            controller_key: 'ctrl:research',
            pairing_id: 'pair-research',
            user_id: '@mindroom_research:example.org',
            device_id: 'DEV2',
            ed25519: 'ED2',
            allowed_requester_ids: ['@alice:example.org'],
            allowed_agent_names: ['research'],
          },
        ],
        allowed_app_ids: ['primary-screen'],
        file_roots: ['/Users/alice/Notes'],
        shell_enabled: true,
      },
      pairing: {
        state: 'ready',
        session_state: 'ready',
        homeserver: 'https://matrix.example.org',
        user_id: '@alice:example.org',
        device_id: 'HELPERDEV',
      },

      bridge: { state: 'control', active_action: null, last_error: 'temporary hiccup' },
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
        handles: [
          {
            handle: 'sh-42',
            command: 'printf \\n\x1b',
            state: 'running',
            started_at_ms: 1700000000000,
          },
        ],
        controllers: {},
      },
      browser: {
        configured: false,
        mode: 'profile',
        cdp_url: null,
        allow_loopback: null,
        executable_path: null,
        user_data_dir: null,
        runtime: 'available',
        extension: 'disabled',
        reconnect_token_configured: false,
        last_error: null,
        stable_targeting: false,
      },
    },
    consent: {
      'ctrl:code': { mode: 'full', grantedAt: 1000, agentName: 'code' },
    },
    permissions: {
      accessibility: 'granted',
      screen_recording: 'missing',
      gui_permissions_ready: false,
    },
    relaunchRequired: false,
    browserExtension: null,
    ...overrides,
  });

const pushStatus = (snapshot: DesktopAccessSnapshot, reply = snapshot) => {
  for (const listener of mocks.shellListeners)
    listener({ type: 'desktop-access-status', snapshot });
  return { ok: true as const, value: reply };
};

const installDesktopAccess = (snapshot: DesktopAccessSnapshot): DesktopAccessBridge => {
  let { status } = scopeDesktopAccessSnapshot(snapshot, ACCOUNT_KEY);
  const access: DesktopAccessBridge = {
    status: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    beginSetup: vi.fn(async () => ({ ok: true as const, value: undefined })),
    login: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    pair: vi.fn(),
    abortSetup: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    finishSetup: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    updateLimits: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    removeController: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    revokeAccount: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    revokeAll: vi.fn(async () =>
      pushStatus(
        withTestAccount({
          ...snapshot,
          consent: {},
          status: status
            ? {
                ...status,
                config: { ...status.config, controllers: [] },
                bridge: { ...status.bridge, state: 'stopped' as const },
                shell: { ...status.shell, handles: [] },
              }
            : null,
        })
      )
    ),
    requestPermission: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    relaunch: vi.fn(async () => ({ ok: true as const, value: undefined })),
    listInstalledApps: vi.fn(async () => ({ ok: true as const, value: [] })),
    pickFolder: vi.fn(async () => ({ ok: true as const, value: null })),
    killShellHandle: vi.fn(async () =>
      pushStatus(
        withTestAccount({
          ...snapshot,
          status: status ? { ...status, shell: { ...status.shell, handles: [] } } : null,
          consent: snapshot.accounts[ACCOUNT_KEY]?.consent ?? {},
        })
      )
    ),
    setBrowserConfig: vi.fn(async (req: DesktopAccessSetBrowserConfigRequest) => {
      const prevBrowser = status?.browser ?? {
        configured: false,
        mode: null,
        cdp_url: null,
        allow_loopback: null,
        executable_path: null,
        user_data_dir: null,
        runtime: 'available' as const,
        extension: 'disabled' as const,
        reconnect_token_configured: false,
        last_error: null,
        stable_targeting: false,
      };
      const nextMode = req.mode !== undefined ? req.mode : prevBrowser.mode;
      status = status
        ? {
            ...status,
            browser: {
              ...prevBrowser,
              configured: req.enabled,
              mode: nextMode,
              cdp_url: req.cdpUrl !== undefined ? req.cdpUrl : prevBrowser.cdp_url,
              allow_loopback:
                req.allowLoopback !== undefined ? req.allowLoopback : prevBrowser.allow_loopback,
              extension: req.enabled ? 'disconnected' : 'disabled',
            },
          }
        : null;
      return pushStatus(
        withTestAccount({
          ...snapshot,
          status,
          consent: snapshot.accounts[ACCOUNT_KEY]?.consent ?? {},
        })
      );
    }),
    browserConnect: vi.fn(async () => {
      status = status?.browser
        ? {
            ...status,
            browser: { ...status.browser, extension: 'connected' },
          }
        : status;
      return pushStatus(
        withTestAccount({
          ...snapshot,
          status,
          consent: snapshot.accounts[ACCOUNT_KEY]?.consent ?? {},
        })
      );
    }),
    browserDisconnect: vi.fn(async () => {
      status = status?.browser
        ? {
            ...status,
            browser: {
              ...status.browser,
              extension: status.browser.configured ? 'disconnected' : 'disabled',
            },
          }
        : status;
      return pushStatus(
        withTestAccount({
          ...snapshot,
          status,
          consent: snapshot.accounts[ACCOUNT_KEY]?.consent ?? {},
        })
      );
    }),
    openBrowserExtensionDir: vi.fn(async () => ({
      ok: true as const,
      value: {
        ok: true,
        extensionDir:
          snapshot.browserExtension?.extensionDir ??
          '/Users/alice/Library/Application Support/MindRoom/browser-extension',
      },
    })),
  };
  vi.stubGlobal('mindroomDesktop', {
    onShellEvent: (listener) => {
      mocks.shellListeners.add(listener);
      return () => mocks.shellListeners.delete(listener);
    },
    startSignIn: vi.fn(),
    openSignIn: vi.fn(),
    showMainWindow: vi.fn(),
    setBadge: vi.fn(),
    isWindowFocused: () => true,
    screenShare: false,
    appUrl: { addListener: vi.fn(), getLaunchUrl: vi.fn() },
    desktopAccess: access,
  } satisfies DesktopBridge);
  return access;
};

const provision = vi.fn<typeof fetch>();

beforeEach(() => {
  clearAgentOwnershipCache();
  provision.mockReset().mockImplementation(async () => new Response(null, { status: 404 }));
  vi.stubGlobal('fetch', provision);
  mocks.shellListeners.clear();
  mocks.disconnectAgentFromThisMac.mockReset();
  mocks.copyToClipboard.mockReset();
  mocks.copyToClipboard.mockResolvedValue(true);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ThisMacSettingsPage', () => {
  it('shows other slot state without exposing its controls, and revokes only the chosen account', async () => {
    const mine = makeSnapshot();
    const myStatus = mine.status!;
    myStatus.bridge.state = 'stopped';
    const otherHomeserver = 'https://other.example.org';
    const otherUserId = '@bob:example.org';
    const otherKey = desktopAccountKey(otherHomeserver, otherUserId);
    const other = makeSnapshot();
    const otherStatus = other.status!;
    otherStatus.pairing = {
      ...otherStatus.pairing,
      homeserver: otherHomeserver,
      user_id: otherUserId,
    };
    otherStatus.config.controllers = [
      { ...otherStatus.config.controllers[0]!, allowed_agent_names: ['Other agent'] },
    ];
    otherStatus.browser = {
      ...otherStatus.browser!,
      configured: true,
      mode: 'extension',
      extension: 'connected',
    };
    otherStatus.shell.handles[0]!.command = 'other-slot-command';
    const sessionOnlyUserId = '@casey:example.org';
    const sessionOnlyKey = desktopAccountKey(otherHomeserver, sessionOnlyUserId);
    const sessionOnly = {
      ...otherStatus,
      pairing: { ...otherStatus.pairing, user_id: sessionOnlyUserId },
      config: { ...otherStatus.config, controllers: [] },
      bridge: { ...otherStatus.bridge, state: 'stopped' as const },
      browser: { ...otherStatus.browser, configured: false, extension: 'disabled' as const },
    };
    const ignoreUserId = '@idle:example.org';
    const ignoreKey = desktopAccountKey(otherHomeserver, ignoreUserId);
    const accounts: DesktopAccessSnapshot['accounts'] = {
      [ACCOUNT_KEY]: {
        accountKey: ACCOUNT_KEY,
        homeserver: mocks.mx.getHomeserverUrl(),
        userId: mocks.mx.getUserId()!,
        status: myStatus,
        consent: mine.consent,
      },
      [otherKey]: {
        accountKey: otherKey,
        homeserver: otherHomeserver,
        userId: otherUserId,
        status: otherStatus,
        consent: other.consent,
      },
      [sessionOnlyKey]: {
        accountKey: sessionOnlyKey,
        homeserver: otherHomeserver,
        userId: sessionOnlyUserId,
        status: sessionOnly,
        consent: {},
      },
      [ignoreKey]: {
        accountKey: ignoreKey,
        homeserver: otherHomeserver,
        userId: ignoreUserId,
        status: {
          ...sessionOnly,
          pairing: { ...sessionOnly.pairing, user_id: ignoreUserId, session_state: 'missing' },
        },
        consent: {},
      },
    };
    const deviceSnapshot: DesktopAccessSnapshot = {
      ...other,
      accounts,

      browserExtension: {
        extensionId: 'test-extension',
        extensionDir: '/tmp/test-browser-extension',
        installed: true,
        installedManifestBrowsers: ['Chrome'],
        syncError: null,
      },
    };
    const access = installDesktopAccess(deviceSnapshot);
    const remaining = { ...accounts };
    delete remaining[otherKey];
    vi.mocked(access.revokeAccount).mockImplementationOnce(async () =>
      pushStatus({ ...deviceSnapshot, accounts: remaining })
    );
    // A stale mutation reply must not restore accounts cleared by the live push.
    vi.mocked(access.revokeAll).mockImplementationOnce(async () =>
      pushStatus({ ...deviceSnapshot, accounts: {} }, { ...deviceSnapshot, accounts: remaining })
    );

    render(
      <Provider store={createStore()}>
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <ThisMacSettingsPage requestClose={vi.fn()} />
        </ScreenSizeProvider>
      </Provider>
    );

    expect(await screen.findByText('Other accounts on this Mac')).toBeTruthy();
    expect(screen.getByText(otherUserId)).toBeTruthy();
    expect(screen.getByText(sessionOnlyUserId)).toBeTruthy();
    expect(screen.getByText('Paired agents: Other agent')).toBeTruthy();
    expect(screen.getByText(/Browser connected/)).toBeTruthy();
    expect(screen.queryByText(ignoreUserId)).toBeNull();
    expect(screen.queryByText('other-slot-command')).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Manage' })).toHaveLength(2);
    expect(
      screen
        .getByRole('switch', { name: 'Allow desktop browser control' })
        .getAttribute('aria-checked')
    ).toBe('false');
    expect(screen.getByText('Device-wide macOS Permissions')).toBeTruthy();
    expect(screen.getByText('Browser extension on this Mac')).toBeTruthy();
    fireEvent.click(screen.getByText(MANUAL_INSTALL));
    fireEvent.click(screen.getByRole('button', { name: 'Open Extension Folder' }));
    await waitFor(() => expect(access.openBrowserExtensionDir).toHaveBeenCalledExactlyOnceWith());

    fireEvent.click(
      screen.getByRole('button', { name: `Revoke access for ${otherUserId} (${otherHomeserver})` })
    );
    await waitFor(() => expect(screen.queryByText(otherUserId)).toBeNull());
    expect(access.revokeAccount).toHaveBeenCalledExactlyOnceWith(otherKey);
    expect(access.revokeAll).not.toHaveBeenCalled();
    expect(screen.getAllByRole('button', { name: 'Manage' })).toHaveLength(2);
    expect(screen.getByText(sessionOnlyUserId)).toBeTruthy();
    expect(screen.queryByText('Browser extension on this Mac')).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Revoke Access for All Accounts' }));
    });
    expect(access.revokeAll).toHaveBeenCalledExactlyOnceWith();
    expect(screen.queryByText('Other accounts on this Mac')).toBeNull();
  });

  it.each(['observe_only', 'control'] as const)(
    'reports paused Full Access in %s and resumes the selected agent without pairing',
    async (state) => {
      const paused = makeSnapshot({
        permissions: {
          accessibility: 'granted',
          screen_recording: 'granted',
          gui_permissions_ready: true,
        },
      });
      const status = paused.status!;
      status.bridge.state = state;
      status.authority.control_available = state === 'control';
      if (state === 'control') {
        status.authority.controllers['ctrl:research'] = {
          control_available: true,
          lease_remaining_seconds: 900,
          control_scope: 'saved_apps',
        };
      }
      if (state === 'observe_only') {
        paused.consent['ctrl:research'] = { mode: 'full', grantedAt: 1000 };
      }
      const access = installDesktopAccess(paused);
      const active = structuredClone(paused);
      active.status!.bridge.state = 'control';
      active.status!.authority.controllers['ctrl:code'] = {
        control_available: true,
        lease_remaining_seconds: 0,
        control_scope: 'computer',
      };
      vi.mocked(access.updateLimits).mockImplementationOnce(async () => pushStatus(active));

      render(
        <Provider store={createStore()}>
          <ScreenSizeProvider value={ScreenSize.Desktop}>
            <ThisMacSettingsPage requestClose={vi.fn()} />
          </ScreenSizeProvider>
        </Provider>
      );

      const alsoPaused = state === 'observe_only';
      expect(await screen.findAllByText('Control paused')).toHaveLength(alsoPaused ? 3 : 1);
      if (!alsoPaused) expect(screen.getByText('Active')).toBeTruthy();
      expect(screen.queryByText('Full Access active')).toBeNull();
      if (alsoPaused)
        expect(screen.getByRole('button', { name: 'Resume Control for research' })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Resume Control for code' }));
      await waitFor(() =>
        expect(access.updateLimits).toHaveBeenCalledExactlyOnceWith(
          {
            controllerKey: 'ctrl:code',
            mode: 'full',
            resumeOnly: true,
          },
          ACCOUNT_KEY
        )
      );
      expect(access.pair).not.toHaveBeenCalled();
      expect(await screen.findByText('Full Access active')).toBeTruthy();
      expect(screen.queryAllByText('Control paused')).toHaveLength(alsoPaused ? 1 : 0);
    }
  );

  it.each(['unlinked installation', 'wrong requester'] as const)(
    'blocks Resume without issuing a grant: %s',
    async (problem) => {
      const paused = makeSnapshot({
        permissions: {
          accessibility: 'granted',
          screen_recording: 'granted',
          gui_permissions_ready: true,
        },
      });
      paused.status!.bridge.state = 'observe_only';
      const [target, other] = paused.status!.config.controllers;
      if (problem === 'unlinked installation') {
        target!.user_id = '@mindroom_code_ab12cd34:example.org';
        provision.mockResolvedValueOnce(
          Response.json({ connections: [{ namespace: 'ab12cd34' }] })
        );
        await expect(requireOwnedAgent(mocks.mx, target!.user_id)).resolves.toMatchObject({
          owned: true,
        });
        provision.mockResolvedValueOnce(Response.json({ connections: [] }));
      } else {
        target!.allowed_requester_ids = ['@other:example.org'];
        // The same agent has a different pairing that does allow the signed-in requester.
        other!.user_id = target!.user_id;
      }
      const access = installDesktopAccess(paused);
      const store = createStore();
      render(
        <Provider store={store}>
          <ScreenSizeProvider value={ScreenSize.Desktop}>
            <ThisMacSettingsPage requestClose={vi.fn()} />
          </ScreenSizeProvider>
        </Provider>
      );

      fireEvent.click(await screen.findByRole('button', { name: 'Resume Control for code' }));
      const message = problem === 'unlinked installation' ? /does not belong/ : /signed-in account/;
      await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(message));
      expect(provision).toHaveBeenCalledTimes(problem === 'unlinked installation' ? 4 : 0);
      expect(access.updateLimits).not.toHaveBeenCalled();
      expect(store.get(desktopAccessModalAtom)).toBeNull();
    }
  );

  it.each(['screen off', 'shell off', 'stale status'] as const)(
    'opens review instead of changing shared capabilities when resuming with %s',
    async (state) => {
      const paused = makeSnapshot({
        permissions: {
          accessibility: 'granted',
          screen_recording: 'granted',
          gui_permissions_ready: true,
        },
      });
      paused.status!.bridge.state = 'observe_only';
      if (state === 'screen off') paused.status!.config.allowed_app_ids = [];
      if (state === 'shell off') paused.status!.config.shell_enabled = false;
      const access = installDesktopAccess(paused);
      if (state === 'stale status') {
        vi.mocked(access.updateLimits).mockResolvedValueOnce({
          ok: false,
          code: 'FULL_ACCESS_REVIEW_REQUIRED',
        });
      }
      const store = createStore();
      render(
        <Provider store={store}>
          <ScreenSizeProvider value={ScreenSize.Desktop}>
            <ThisMacSettingsPage requestClose={vi.fn()} />
          </ScreenSizeProvider>
        </Provider>
      );

      fireEvent.click(await screen.findByRole('button', { name: 'Resume Control for code' }));
      await waitFor(() =>
        expect(store.get(desktopAccessModalAtom)).toEqual({
          agentUserId: '@mindroom_code:example.org',
          agentName: 'code',
          resumeControllerKey: 'ctrl:code',
        })
      );
      expect(access.updateLimits).toHaveBeenCalledTimes(state === 'stale status' ? 1 : 0);
    }
  );

  it('renders paired agents with Full Access and Restricted badges, permissions row, running shell handles with Stop, and Revoke All Access', async () => {
    const snapshot = makeSnapshot();
    const access = installDesktopAccess(snapshot);
    mocks.disconnectAgentFromThisMac.mockResolvedValueOnce(snapshot);
    const store = createStore();

    render(
      <Provider store={store}>
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <ThisMacSettingsPage requestClose={vi.fn()} />
        </ScreenSizeProvider>
      </Provider>
    );

    expect(await screen.findByText('code')).toBeTruthy();
    expect(screen.getByText('research')).toBeTruthy();
    expect(screen.getByText('Full Access')).toBeTruthy();
    expect(screen.getByText('Restricted')).toBeTruthy();

    expect(screen.getByText('Accessibility')).toBeTruthy();
    expect(screen.getByText('Screen Recording')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Allow Screen Recording' })).toBeTruthy();

    const escape = screen.getByText(String.raw`\x1b`);
    expect(escape.getAttribute('data-shell-escape')).toBe('true');
    expect(escape.parentElement?.textContent).toBe(String.raw`printf \n\x1b`);
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() => {
      expect(access.killShellHandle).toHaveBeenCalledWith('sh-42', ACCOUNT_KEY);
    });

    const manageButtons = screen.getAllByRole('button', { name: 'Manage' });
    fireEvent.click(manageButtons[0]!);
    expect(store.get(desktopAccessModalAtom)).toEqual({
      agentUserId: '@mindroom_code:example.org',
      agentName: 'code',
    });

    const disconnectButtons = screen.getAllByRole('button', { name: 'Disconnect' });
    fireEvent.click(disconnectButtons[0]!);
    await waitFor(() => {
      expect(mocks.disconnectAgentFromThisMac).toHaveBeenCalledWith(
        mocks.mx,
        'ctrl:code',
        '@mindroom_code:example.org',
        'code'
      );
    });

    fireEvent.click(screen.getByRole('button', { name: /Advanced/i }));
    expect(await screen.findByText('2.0.1')).toBeTruthy();
    expect(screen.getByText('HELPERDEV')).toBeTruthy();
    expect(screen.getByText('temporary hiccup')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Revoke Access for All Accounts' }));
    await waitFor(() => {
      expect(access.revokeAll).toHaveBeenCalledTimes(1);
    });
  });

  it('checks Screen Recording on reopen even if Chat regained focus before This Mac opened', async () => {
    const initial = makeSnapshot();
    let current = initial;
    const access = installDesktopAccess(initial);
    vi.mocked(access.status).mockImplementation(async () => ({ ok: true, value: current }));
    const page = (
      <Provider store={createStore()}>
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <ThisMacSettingsPage requestClose={vi.fn()} />
        </ScreenSizeProvider>
      </Provider>
    );
    const first = render(page);
    expect(await screen.findByRole('button', { name: 'Allow Screen Recording' })).toBeTruthy();
    expect(access.status).toHaveBeenCalledTimes(1);
    first.unmount();

    // macOS accepts the grant, but the running helper still needs a relaunch to use it.
    current = { ...initial, relaunchRequired: true };
    window.dispatchEvent(new Event('focus'));
    expect(access.status).toHaveBeenCalledTimes(1);

    render(page);
    expect(
      await screen.findByRole('button', { name: 'Relaunch to activate screen control' })
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Allow Screen Recording' })).toBeNull();
    expect(access.status).toHaveBeenCalledTimes(2);
  });

  it('checks for revoked Accessibility on reopen with both permissions previously allowed', async () => {
    const initial: DesktopAccessSnapshot = {
      ...makeSnapshot(),
      accounts: {},
      helperRunning: false,
      permissions: {
        accessibility: 'granted',
        screen_recording: 'granted',
        gui_permissions_ready: true,
      },
    };
    const access = installDesktopAccess(initial);
    const page = (
      <Provider store={createStore()}>
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <ThisMacSettingsPage requestClose={vi.fn()} />
        </ScreenSizeProvider>
      </Provider>
    );
    const first = render(page);
    expect(await screen.findAllByText('Allowed')).toHaveLength(2);
    first.unmount();
    vi.mocked(access.status).mockResolvedValueOnce({
      ok: true,
      value: {
        ...initial,
        permissions: {
          ...initial.permissions,
          accessibility: 'missing',
          gui_permissions_ready: false,
        },
      },
    });

    render(page);
    expect(await screen.findByRole('button', { name: 'Allow Accessibility' })).toBeTruthy();
    expect(screen.getAllByText('Allowed')).toHaveLength(1);
    expect(access.status).toHaveBeenCalledTimes(2);
  });

  it('keeps newer shell status when the disconnect notice finishes', async () => {
    const initial = makeSnapshot();
    const access = installDesktopAccess(initial);
    const status = initial.status!;
    const disconnected = makeSnapshot({
      consent: {},
      status: {
        ...status,
        config: { ...status.config, controllers: status.config.controllers.slice(1) },
      },
    });
    let finishNotice!: () => void;
    mocks.disconnectAgentFromThisMac.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishNotice = resolve;
      })
    );
    render(
      <Provider store={createStore()}>
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <ThisMacSettingsPage requestClose={vi.fn()} />
        </ScreenSizeProvider>
      </Provider>
    );
    fireEvent.click((await screen.findAllByRole('button', { name: 'Disconnect' }))[0]!);
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy();

    const latest = withTestAccount({
      ...disconnected,
      status: { ...disconnected.status!, shell: { ...status.shell, handles: [] } },
    });
    act(() => {
      pushStatus(latest);
    });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull());

    finishNotice();
    await waitFor(() =>
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Disconnect' }).disabled).toBe(
        false
      )
    );
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
    expect(access.status).toHaveBeenCalledTimes(1);
  });

  it('shows the reconnect hint only for a legacy paired agent', async () => {
    const snapshot = makeSnapshot({ consent: {} });
    snapshot.status!.config.controllers[1]!.pairing_id = null;
    installDesktopAccess(snapshot);
    render(
      <Provider store={createStore()}>
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <ThisMacSettingsPage requestClose={vi.fn()} />
        </ScreenSizeProvider>
      </Provider>
    );

    expect(
      await screen.findByText(
        '@mindroom_research:example.org · Reconnect in Manage to enable Full Access'
      )
    ).toBeTruthy();
    expect(screen.getByText('@mindroom_code:example.org')).toBeTruthy();
  });

  it('renders the focusId="thisMacRevokeAll" tile with a disabled button before any agent is paired', async () => {
    installDesktopAccess(
      makeSnapshot({
        consent: {},
        status: {
          ...makeSnapshot().status!,
          config: { ...makeSnapshot().status!.config, enabled: false, controllers: [] },
          bridge: { state: 'stopped', active_action: null, last_error: null },
          shell: { ...makeSnapshot().status!.shell, ready: false, handles: [] },
        },
      })
    );
    const store = createStore();

    render(
      <Provider store={store}>
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <ThisMacSettingsPage requestClose={vi.fn()} />
        </ScreenSizeProvider>
      </Provider>
    );

    expect(await screen.findByText('No agents paired yet')).toBeTruthy();
    const tile = document.querySelector('[data-setting-id="thisMacRevokeAll"]');
    expect(tile).not.toBeNull();
    const revokeBtn = screen.getByRole('button', { name: 'Revoke Access for All Accounts' });
    expect((revokeBtn as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows Not available on this Mac when desktop access is unavailable', async () => {
    const store = createStore();

    render(
      <Provider store={store}>
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <ThisMacSettingsPage requestClose={vi.fn()} />
        </ScreenSizeProvider>
      </Provider>
    );

    expect(await screen.findByText('Not available on this Mac')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Revoke Access for All Accounts' })).toBeNull();
  });

  it('supports enabling browser control, switching to Local CDP with loopback validation, and Connect/Disconnect controls', async () => {
    const snapshot = makeSnapshot();
    const access = installDesktopAccess(snapshot);
    const store = createStore();

    render(
      <Provider store={store}>
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <ThisMacSettingsPage requestClose={vi.fn()} />
        </ScreenSizeProvider>
      </Provider>
    );

    const browserSwitch = await screen.findByRole('switch', {
      name: 'Allow desktop browser control',
    });
    expect(document.querySelector('[data-setting-id="thisMacBrowserControl"]')).not.toBeNull();
    expect(browserSwitch.getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByRole('textbox', { name: 'Local CDP URL' })).toBeNull();

    // Toggle browser control on (defaults to Dedicated profile).
    fireEvent.click(browserSwitch);
    await waitFor(() => {
      expect(access.setBrowserConfig).toHaveBeenCalledWith(
        {
          enabled: true,
          mode: 'profile',
          cdpUrl: null,
        },
        ACCOUNT_KEY
      );
      expect(browserSwitch.getAttribute('aria-checked')).toBe('true');
      expect(
        screen.getByRole<HTMLButtonElement>('button', { name: 'Dedicated profile' }).disabled
      ).toBe(false);
    });

    // Picking Local CDP reveals the URL field immediately without sending a failing cdp_url: null call.
    fireEvent.click(screen.getByRole('button', { name: 'Dedicated profile' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Local CDP' }));
    const cdpInput = await screen.findByRole<HTMLInputElement>('textbox', {
      name: 'Local CDP URL',
    });
    expect(access.setBrowserConfig).toHaveBeenCalledTimes(1);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Connect' }).disabled).toBe(true);

    // Submitting blank, non-loopback, or unsupported protocols surfaces alerts without calling IPC.
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/Enter a local loopback CDP URL/i)).toBeTruthy();
    expect(access.setBrowserConfig).toHaveBeenCalledTimes(1);

    fireEvent.change(cdpInput, { target: { value: 'http://example.com:9222' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(
      await screen.findByText(/valid loopback http:\/\/, https:\/\/, ws:\/\/, or wss:\/\/ URL/i)
    ).toBeTruthy();
    expect(access.setBrowserConfig).toHaveBeenCalledTimes(1);

    fireEvent.change(cdpInput, { target: { value: 'ftp://127.0.0.1:9222' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(
      await screen.findByText(/valid loopback http:\/\/, https:\/\/, ws:\/\/, or wss:\/\/ URL/i)
    ).toBeTruthy();
    expect(access.setBrowserConfig).toHaveBeenCalledTimes(1);

    // Valid loopback CDP URL saves mode and cdpUrl together.
    fireEvent.change(cdpInput, { target: { value: 'http://127.0.0.1:9222' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(access.setBrowserConfig).toHaveBeenCalledWith(
        {
          enabled: true,
          mode: 'cdp',
          cdpUrl: 'http://127.0.0.1:9222',
        },
        ACCOUNT_KEY
      );
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Connect' }).disabled).toBe(
        false
      );
    });

    // Connect and Disconnect update live browser connection state.
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await waitFor(() => {
      expect(access.browserConnect).toHaveBeenCalledExactlyOnceWith(ACCOUNT_KEY);
    });
    expect(await screen.findByText('Connected')).toBeTruthy();

    await waitFor(() => {
      const disconnectButtons = screen.getAllByRole<HTMLButtonElement>('button', {
        name: 'Disconnect',
      });
      expect(disconnectButtons[disconnectButtons.length - 1]?.disabled).toBe(false);
    });
    const disconnectButtons = screen.getAllByRole<HTMLButtonElement>('button', {
      name: 'Disconnect',
    });
    fireEvent.click(disconnectButtons[disconnectButtons.length - 1]!);
    await waitFor(() => {
      expect(access.browserDisconnect).toHaveBeenCalledExactlyOnceWith(ACCOUNT_KEY);
    });
    expect(await screen.findByText('Disconnected')).toBeTruthy();
  });

  it('shows the shared extension hub separately from a disconnected account browser', async () => {
    const snapshot = makeSnapshot();
    const active = snapshot.status!;
    const hub: DesktopAccessExtensionPeer = {
      state: 'connected',
      browserName: 'Firefox',
      extensionVersion: '1.0.0',
      paused: false,
      attachedTabCount: 2,
      connectedBrowsers: ['Firefox'],
    };
    active.bridge.state = 'observe_only';
    active.browser = {
      ...active.browser!,
      configured: true,
      mode: 'extension',
      extension: 'disconnected',
    };
    const access = installDesktopAccess({
      ...snapshot,

      accounts: {
        [ACCOUNT_KEY]: {
          accountKey: ACCOUNT_KEY,
          homeserver: 'https://matrix.example.org',
          userId: '@alice:example.org',
          status: active,
          consent: {},
        },
      },
      browserExtensionPeer: hub,
    });

    render(
      <Provider store={createStore()}>
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <ThisMacSettingsPage requestClose={vi.fn()} />
        </ScreenSizeProvider>
      </Provider>
    );

    const account = (await screen.findByText('Browser Control for this account')).parentElement!;
    const device = screen.getByText('Browser extension on this Mac').parentElement!;
    expect(within(account).getByText('Disconnected')).toBeTruthy();
    expect(within(account).queryByText(/tabs attached/)).toBeNull();
    expect(within(device).getByRole('status').textContent).toBe(
      'Extension connected (Firefox) · 2 tabs attached'
    );
    fireEvent.click(within(account).getByRole('button', { name: 'Connect' }));
    await waitFor(() => expect(access.browserConnect).toHaveBeenCalledExactlyOnceWith(ACCOUNT_KEY));
  });

  it('requires a valid loopback CDP URL before enabling pending Local CDP mode and cancels cleanly back to saved mode', async () => {
    const snapshot = makeSnapshot();
    const access = installDesktopAccess(snapshot);
    const store = createStore();

    render(
      <Provider store={store}>
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <ThisMacSettingsPage requestClose={vi.fn()} />
        </ScreenSizeProvider>
      </Provider>
    );

    const browserSwitch = await screen.findByRole('switch', {
      name: 'Allow desktop browser control',
    });
    fireEvent.click(screen.getByRole('button', { name: 'Dedicated profile' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Local CDP' }));
    await screen.findByRole<HTMLInputElement>('textbox', { name: 'Local CDP URL' });

    // Turning browser control ON with empty CDP URL blocks IPC and shows a clear prompt.
    fireEvent.click(browserSwitch);
    expect(await screen.findByText(/Enter a local loopback CDP URL/i)).toBeTruthy();
    expect(access.setBrowserConfig).not.toHaveBeenCalled();

    // Switching back to the already-saved Dedicated profile cancels pending mode with no IPC call.
    fireEvent.click(screen.getByRole('button', { name: 'Local CDP' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Dedicated profile' }));
    expect(screen.queryByRole('textbox', { name: 'Local CDP URL' })).toBeNull();
    expect(access.setBrowserConfig).not.toHaveBeenCalled();
  });

  it('gracefully degrades to basic enabled toggle when helper does not advertise browser mode', async () => {
    const base = makeSnapshot();
    const access = installDesktopAccess(
      makeSnapshot({
        status: {
          ...base.status!,
          browser: {
            configured: false,
            mode: null,
            cdp_url: null,
            allow_loopback: null,
            executable_path: null,
            user_data_dir: null,
            runtime: 'available',
            extension: 'disabled',
            reconnect_token_configured: false,
            last_error: null,
            stable_targeting: false,
          },
        },
      })
    );
    const store = createStore();

    render(
      <Provider store={store}>
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <ThisMacSettingsPage requestClose={vi.fn()} />
        </ScreenSizeProvider>
      </Provider>
    );

    expect(await screen.findByText(/supports basic browser control only/i)).toBeTruthy();
    expect(screen.queryByText('Browser mode')).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Local CDP URL' })).toBeNull();

    fireEvent.click(screen.getByRole('switch', { name: 'Allow desktop browser control' }));
    await waitFor(() => {
      expect(access.setBrowserConfig).toHaveBeenCalledWith({ enabled: true }, ACCOUNT_KEY);
    });
  });

  it('shows mode-aware runtimeMissing explanations for extension, profile, and cdp without mentioning Node.js or npx', async () => {
    const cases: Array<{ mode: 'extension' | 'profile' | 'cdp'; expectedText: RegExp }> = [
      {
        mode: 'extension',
        expectedText:
          /bundled desktop helper Playwright runtime is unavailable\. Reinstalling MindRoom Chat restores it/i,
      },
      {
        mode: 'profile',
        expectedText:
          /Playwright or Chromium is unavailable for the dedicated MindRoom browser profile/i,
      },
      {
        mode: 'cdp',
        expectedText:
          /bundled Playwright runtime is unavailable to attach to the remote-debugging endpoint/i,
      },
    ];

    for (const testCase of cases) {
      cleanup();
      const base = makeSnapshot();
      installDesktopAccess(
        makeSnapshot({
          status: {
            ...base.status!,
            browser: {
              configured: true,
              mode: testCase.mode,
              cdp_url: testCase.mode === 'cdp' ? 'http://127.0.0.1:9222' : null,
              allow_loopback: null,
              executable_path: null,
              user_data_dir: null,
              runtime: 'missing',
              extension: 'disconnected',
              reconnect_token_configured: false,
              last_error: 'Bundled Playwright runtime unavailable',
              stable_targeting: false,
            },
          },
        })
      );
      const store = createStore();

      render(
        <Provider store={store}>
          <ScreenSizeProvider value={ScreenSize.Desktop}>
            <ThisMacSettingsPage requestClose={vi.fn()} />
          </ScreenSizeProvider>
        </Provider>
      );

      expect(await screen.findByText('Runtime missing')).toBeTruthy();
      expect(screen.getByText(testCase.expectedText)).toBeTruthy();
      expect(screen.getByText('Bundled Playwright runtime unavailable')).toBeTruthy();
      expect(document.body.textContent ?? '').not.toMatch(/Node\.js|npx/i);
      const connectButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Connect' });
      expect(connectButton.disabled).toBe(true);
    }
  });

  it('opens the Chrome Web Store in a new tab outside Electron', () => {
    const open = vi.fn();
    vi.stubGlobal('open', open);
    render(
      <ExtensionSetupTile
        browserExtension={{
          extensionId: 'test-extension',
          extensionDir: '/tmp/test-browser-extension',
          installed: true,
          installedManifestBrowsers: [],
          syncError: null,
        }}
      />
    );

    const install = screen.getByRole('button', { name: STORE_INSTALL });
    expect(install.hasAttribute('data-open-external')).toBe(false);
    fireEvent.click(install);
    expect(open).toHaveBeenCalledExactlyOnceWith(
      CHROME_WEB_STORE_URL,
      '_blank',
      'noopener,noreferrer'
    );
  });

  it('offers the Store while waiting and keeps unpacked setup and its action errors in a collapsed guide', async () => {
    const extensionDir = '/Users/alice/Library/Application Support/MindRoom/browser-extension';
    const base = makeSnapshot();
    const access = installDesktopAccess(
      makeSnapshot({
        status: {
          ...base.status!,
          browser: {
            configured: true,
            mode: 'extension',
            cdp_url: null,
            allow_loopback: null,
            executable_path: null,
            user_data_dir: null,
            runtime: 'available',
            extension: 'disconnected',
            reconnect_token_configured: false,
            last_error: null,
            stable_targeting: true,
          },
        },
        browserExtensionPeer: {
          state: 'waiting',
          browserName: null,
          extensionVersion: null,
          paused: false,
          attachedTabCount: 0,
          connectedBrowsers: [],
        },
        browserExtension: {
          extensionId: 'jihdpbhkelcipolllkdcioljjlipmjfo',
          extensionDir,
          installed: true,
          installedManifestBrowsers: ['Brave'],
          syncError: 'Chrome: EACCES permission denied',
        },
      })
    );

    const store = createStore();
    render(
      <Provider store={store}>
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <ThisMacSettingsPage requestClose={vi.fn()} />
        </ScreenSizeProvider>
      </Provider>
    );

    const statusBadge = await within(
      await screen
        .findByText('Browser extension on this Mac')
        .then((heading) => heading.parentElement!)
    ).findByRole('status');
    expect(statusBadge.textContent).toBe('Waiting for extension');
    expect(screen.getByText('Chrome: EACCES permission denied').closest('details')).toBeNull();
    const install = screen.getByRole('button', { name: STORE_INSTALL });
    expect(install.getAttribute('data-open-external')).toBe(CHROME_WEB_STORE_URL);
    expect(install.closest('details')).toBeNull();

    const summary = screen.getByText(MANUAL_INSTALL);
    const details = summary.closest('details')!;
    expect(details.open).toBe(false);
    fireEvent.click(summary);
    expect(details.open).toBe(true);
    const guide = within(details);
    expect(guide.getAllByRole('listitem')).toHaveLength(3);
    expect(guide.getByText('brave://extensions')).toBeTruthy();
    expect(guide.getByText('chrome://extensions')).toBeTruthy();
    expect(guide.getByText('Developer mode')).toBeTruthy();
    expect(guide.getByText('Load unpacked')).toBeTruthy();
    expect(guide.getByText('Cmd+Shift+G')).toBeTruthy();

    // Open Extension Folder triggers IPC and surfaces inline error when openPath fails.
    fireEvent.click(guide.getByRole('button', { name: 'Open Extension Folder' }));
    await waitFor(() => {
      expect(access.openBrowserExtensionDir).toHaveBeenCalledTimes(1);
    });

    vi.mocked(access.openBrowserExtensionDir).mockResolvedValueOnce({
      ok: true,
      value: { ok: false, extensionDir, error: 'Finder failed to open folder' },
    });
    fireEvent.click(guide.getByRole('button', { name: 'Open Extension Folder' }));
    expect(await guide.findByText('Finder failed to open folder')).toBeTruthy();

    // Copy Path delegates to shared copyToClipboard helper and surfaces error when it returns false.
    mocks.copyToClipboard.mockResolvedValueOnce(false);
    fireEvent.click(guide.getByRole('button', { name: 'Copy Path' }));
    expect(await guide.findByText('Could not copy the extension folder path.')).toBeTruthy();

    mocks.copyToClipboard.mockResolvedValueOnce(true);
    fireEvent.click(guide.getByRole('button', { name: 'Copy Path' }));
    await waitFor(() => {
      expect(mocks.copyToClipboard).toHaveBeenCalledWith(extensionDir);
    });
    expect(await guide.findByRole('button', { name: 'Copied' })).toBeTruthy();
  });

  it('shows connected (plural and singular tabs) and paused extension peer states with collapsed install guide', async () => {
    const extensionDir = '/Users/alice/Library/Application Support/MindRoom/browser-extension';
    const base = makeSnapshot();
    installDesktopAccess(
      makeSnapshot({
        status: {
          ...base.status!,
          browser: {
            configured: true,
            mode: 'extension',
            cdp_url: null,
            allow_loopback: null,
            executable_path: null,
            user_data_dir: null,
            runtime: 'available',
            extension: 'connected',
            reconnect_token_configured: true,
            last_error: null,
            stable_targeting: true,
          },
        },
        browserExtensionPeer: {
          state: 'connected',
          browserName: 'Brave',
          extensionVersion: '0.1.0',
          paused: false,
          attachedTabCount: 2,
          connectedBrowsers: ['Brave'],
        },
        browserExtension: {
          extensionId: 'jihdpbhkelcipolllkdcioljjlipmjfo',
          extensionDir,
          installed: true,
          installedManifestBrowsers: ['Brave'],
          syncError: null,
        },
      })
    );

    render(
      <Provider store={createStore()}>
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <ThisMacSettingsPage requestClose={vi.fn()} />
        </ScreenSizeProvider>
      </Provider>
    );

    expect(
      (
        await within(
          await screen
            .findByText('Browser extension on this Mac')
            .then((heading) => heading.parentElement!)
        ).findByRole('status')
      ).textContent
    ).toBe('Extension connected (Brave) · 2 tabs attached');
    expect(document.querySelector('details')?.open).toBe(false);

    // Singular tab count uses the _one plural form.
    cleanup();
    installDesktopAccess(
      makeSnapshot({
        status: {
          ...base.status!,
          browser: {
            configured: true,
            mode: 'extension',
            cdp_url: null,
            allow_loopback: null,
            executable_path: null,
            user_data_dir: null,
            runtime: 'available',
            extension: 'connected',
            reconnect_token_configured: true,
            last_error: null,
            stable_targeting: true,
          },
        },
        browserExtensionPeer: {
          state: 'connected',
          browserName: 'Brave',
          extensionVersion: '0.1.0',
          paused: false,
          attachedTabCount: 1,
          connectedBrowsers: ['Brave'],
        },
        browserExtension: {
          extensionId: 'jihdpbhkelcipolllkdcioljjlipmjfo',
          extensionDir,
          installed: true,
          installedManifestBrowsers: ['Brave'],
          syncError: null,
        },
      })
    );

    render(
      <Provider store={createStore()}>
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <ThisMacSettingsPage requestClose={vi.fn()} />
        </ScreenSizeProvider>
      </Provider>
    );

    expect(
      (
        await within(
          await screen
            .findByText('Browser extension on this Mac')
            .then((heading) => heading.parentElement!)
        ).findByRole('status')
      ).textContent
    ).toBe('Extension connected (Brave) · 1 tab attached');

    // Paused extension shows amber paused status and keeps guide collapsed.
    cleanup();
    installDesktopAccess(
      makeSnapshot({
        status: {
          ...base.status!,
          browser: {
            configured: true,
            mode: 'extension',
            cdp_url: null,
            allow_loopback: null,
            executable_path: null,
            user_data_dir: null,
            runtime: 'available',
            extension: 'connected',
            reconnect_token_configured: true,
            last_error: null,
            stable_targeting: true,
          },
        },
        browserExtensionPeer: {
          state: 'connected',
          browserName: 'Brave',
          extensionVersion: '0.1.0',
          paused: true,
          attachedTabCount: 1,
          connectedBrowsers: ['Brave'],
        },
        browserExtension: {
          extensionId: 'jihdpbhkelcipolllkdcioljjlipmjfo',
          extensionDir,
          installed: true,
          installedManifestBrowsers: ['Brave'],
          syncError: null,
        },
      })
    );

    render(
      <Provider store={createStore()}>
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <ThisMacSettingsPage requestClose={vi.fn()} />
        </ScreenSizeProvider>
      </Provider>
    );

    expect(
      (
        await within(
          await screen
            .findByText('Browser extension on this Mac')
            .then((heading) => heading.parentElement!)
        ).findByRole('status')
      ).textContent
    ).toBe('Extension paused (Brave)');
    expect(document.querySelector('details')?.open).toBe(false);
  });

  it.each<{
    scenario: string;
    peer?: Partial<DesktopAccessExtensionPeer>;
    bundledVersion?: string;
    installed?: boolean;
    syncError?: string;
    expected?: string;
  }>([
    {
      scenario: 'prefers the bundled version reported by the helper',
      peer: { bundledExtensionVersion: '1.11', outdated: true },
      bundledVersion: '1.10',
      expected: 'Extension out of date (v1.9 running, v1.11 available).',
    },
    {
      scenario: 'honors the helper’s outdated flag but omits identical versions from the warning',
      peer: { bundledExtensionVersion: '1.9', outdated: true },
      bundledVersion: '1.10',
      expected: 'Extension out of date.',
    },
    {
      scenario: 'compares numeric segments against the installed bundle for older helpers',
      bundledVersion: '1.10',
      expected: 'Extension out of date (v1.9 running, v1.10 available).',
    },
    {
      scenario: 'shows only the copy error when the newer bundle could not be copied',
      bundledVersion: '1.10',
      installed: false,
      syncError: 'EACCES: cannot write browser-extension directory',
    },
    {
      scenario: 'shows the reload warning alongside a partial native manifest error',
      bundledVersion: '1.10',
      syncError: 'Chrome: EACCES permission denied',
      expected: 'Extension out of date (v1.9 running, v1.10 available).',
    },
    {
      scenario: 'shows a versionless warning when the connected extension reports no version',
      peer: { extensionVersion: null },
      bundledVersion: '1.10',
      expected: 'Extension out of date.',
    },
    { scenario: 'does not warn when versions match after zero padding', bundledVersion: '1.9.0' },
    { scenario: 'does not warn when the running version is newer', bundledVersion: '1.8.9' },
    {
      scenario: 'does not warn without a bundled version or an outdated flag',
      peer: { outdated: false },
    },
    { scenario: 'does not warn when the bundled version is invalid', bundledVersion: '1.10-beta' },
  ])('$scenario', async (testCase) => {
    const { peer, bundledVersion, installed = true, syncError = null, expected } = testCase;
    const { status } = makeSnapshot();
    if (!status?.browser) throw new Error('Expected browser status in the test fixture');
    installDesktopAccess(
      makeSnapshot({
        status: {
          ...status,
          browser: {
            ...status.browser,
            configured: true,
            mode: 'extension',
            extension: 'connected',
          },
        },
        browserExtensionPeer: {
          state: 'connected',
          browserName: 'Brave',
          extensionVersion: '1.9',
          paused: false,
          attachedTabCount: 0,
          connectedBrowsers: ['Brave'],
          ...peer,
        },
        browserExtension: {
          extensionId: 'jihdpbhkelcipolllkdcioljjlipmjfo',
          extensionDir: '/Users/alice/Library/Application Support/MindRoom/browser-extension',
          installed,
          installedManifestBrowsers: installed ? ['Brave'] : [],
          syncError,
          bundledVersion,
        },
      })
    );

    render(
      <Provider store={createStore()}>
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <ThisMacSettingsPage requestClose={vi.fn()} />
        </ScreenSizeProvider>
      </Provider>
    );

    expect(
      (
        await within(
          await screen
            .findByText('Browser extension on this Mac')
            .then((heading) => heading.parentElement!)
        ).findByRole('status')
      ).textContent
    ).toBe('Extension connected (Brave)');
    if (!installed) {
      expect(screen.getAllByRole('alert').map((alert) => alert.textContent)).toEqual([syncError]);
      return;
    }
    if (syncError) expect(screen.getByRole('note').textContent).toBe(syncError);
    if (!expected) {
      expect(screen.queryByRole('alert')).toBeNull();
      return;
    }

    const alert = screen.getByRole('alert');
    expect(alert.textContent).toBe(
      `${expected} Reload MindRoom Browser Control in brave://extensions or chrome://extensions, or restart your browser.`
    );
    expect(Array.from(alert.querySelectorAll('code'), (code) => code.textContent)).toEqual([
      'brave://extensions',
      'chrome://extensions',
    ]);
    expect(screen.getByText(MANUAL_INSTALL).closest('details')?.open).toBe(false);
    expect(alert.closest('details')).toBeNull();
  });

  it('shows Extension unavailable and update note when unbundled, and surfaces syncError when install fails', async () => {
    const base = makeSnapshot();
    installDesktopAccess(
      makeSnapshot({
        status: {
          ...base.status!,
          browser: {
            configured: true,
            mode: 'extension',
            cdp_url: null,
            allow_loopback: null,
            executable_path: null,
            user_data_dir: null,
            runtime: 'available',
            extension: 'disconnected',
            reconnect_token_configured: false,
            last_error: null,
            stable_targeting: false,
          },
        },
        browserExtension: {
          extensionId: 'jihdpbhkelcipolllkdcioljjlipmjfo',
          extensionDir: '/Users/alice/Library/Application Support/MindRoom/browser-extension',
          installed: false,
          installedManifestBrowsers: [],
          syncError: null,
        },
      })
    );

    render(
      <Provider store={createStore()}>
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <ThisMacSettingsPage requestClose={vi.fn()} />
        </ScreenSizeProvider>
      </Provider>
    );

    expect(
      (
        await within(
          await screen
            .findByText('Browser extension on this Mac')
            .then((heading) => heading.parentElement!)
        ).findByRole('status')
      ).textContent
    ).toBe('Extension unavailable');
    expect(screen.getByText('Update MindRoom to get the browser extension.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Open Extension Folder' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Copy Path' })).toBeNull();
    expect(document.querySelector('details')).toBeNull();

    // When install fails with a syncError, surface the error instead of the update-MindRoom note.
    cleanup();
    installDesktopAccess(
      makeSnapshot({
        status: {
          ...base.status!,
          browser: {
            configured: true,
            mode: 'extension',
            cdp_url: null,
            allow_loopback: null,
            executable_path: null,
            user_data_dir: null,
            runtime: 'available',
            extension: 'disconnected',
            reconnect_token_configured: false,
            last_error: null,
            stable_targeting: false,
          },
        },
        browserExtension: {
          extensionId: 'jihdpbhkelcipolllkdcioljjlipmjfo',
          extensionDir: '/Users/alice/Library/Application Support/MindRoom/browser-extension',
          installed: false,
          installedManifestBrowsers: [],
          syncError: 'EACCES: cannot write browser-extension directory',
        },
      })
    );

    render(
      <Provider store={createStore()}>
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <ThisMacSettingsPage requestClose={vi.fn()} />
        </ScreenSizeProvider>
      </Provider>
    );

    expect(
      (
        await within(
          await screen
            .findByText('Browser extension on this Mac')
            .then((heading) => heading.parentElement!)
        ).findByRole('status')
      ).textContent
    ).toBe('Extension unavailable');
    expect(screen.getByText('EACCES: cannot write browser-extension directory')).toBeTruthy();
    expect(screen.queryByText('Update MindRoom to get the browser extension.')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open Extension Folder' })).toBeNull();
  });

  it('hides the extension setup tile while Browser Control is disabled in extension mode and shows it once enabled', async () => {
    const base = makeSnapshot();
    const access = installDesktopAccess(
      makeSnapshot({
        status: {
          ...base.status!,
          browser: {
            configured: false,
            mode: 'extension',
            cdp_url: null,
            allow_loopback: null,
            executable_path: null,
            user_data_dir: null,
            runtime: 'available',
            extension: 'disabled',
            reconnect_token_configured: false,
            last_error: null,
            stable_targeting: true,
          },
        },
        browserExtension: {
          extensionId: 'jihdpbhkelcipolllkdcioljjlipmjfo',
          extensionDir: '/Users/alice/Library/Application Support/MindRoom/browser-extension',
          installed: true,
          installedManifestBrowsers: [],
          syncError: null,
        },
      })
    );

    render(
      <Provider store={createStore()}>
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <ThisMacSettingsPage requestClose={vi.fn()} />
        </ScreenSizeProvider>
      </Provider>
    );

    const browserSwitch = await screen.findByRole('switch', {
      name: 'Allow desktop browser control',
    });
    expect(browserSwitch.getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByText('MindRoom browser extension')).toBeNull();
    expect(screen.queryByRole('button', { name: STORE_INSTALL })).toBeNull();

    // Turning Browser Control on reveals the extension setup tile.
    fireEvent.click(browserSwitch);
    await waitFor(() => {
      expect(access.setBrowserConfig).toHaveBeenCalledWith(
        {
          enabled: true,
          mode: 'extension',
          cdpUrl: null,
        },
        ACCOUNT_KEY
      );
    });
    expect(await screen.findByText('MindRoom browser extension')).toBeTruthy();
    expect(screen.getByRole('button', { name: STORE_INSTALL })).toBeTruthy();
    expect(screen.getByText(MANUAL_INSTALL).closest('details')?.open).toBe(false);
  });

  it('shows the localhost/loopback toggle only when browser control is enabled and supported, and toggles allowLoopback', async () => {
    const base = makeSnapshot();
    const access = installDesktopAccess(
      makeSnapshot({
        status: {
          ...base.status!,
          browser: {
            ...base.status!.browser!,
            configured: false,
            mode: 'cdp',
            cdp_url: 'http://127.0.0.1:9222',
            allow_loopback: false,
          },
        },
      })
    );

    render(
      <Provider store={createStore()}>
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <ThisMacSettingsPage requestClose={vi.fn()} />
        </ScreenSizeProvider>
      </Provider>
    );

    const browserSwitch = await screen.findByRole('switch', {
      name: 'Allow desktop browser control',
    });
    expect(screen.queryByRole('switch', { name: 'Allow localhost and loopback sites' })).toBeNull();

    // Enabling browser control reveals the loopback switch.
    fireEvent.click(browserSwitch);
    const loopbackSwitch = await screen.findByRole('switch', {
      name: 'Allow localhost and loopback sites',
    });
    expect(loopbackSwitch.getAttribute('aria-checked')).toBe('false');

    // Toggling loopback sends enabled: true + allowLoopback: true and updates state.
    fireEvent.click(loopbackSwitch);
    await waitFor(() => {
      expect(access.setBrowserConfig).toHaveBeenLastCalledWith(
        { enabled: true, allowLoopback: true },
        ACCOUNT_KEY
      );
      expect(loopbackSwitch.getAttribute('aria-checked')).toBe('true');
    });

    // Toggling off sends allowLoopback: false.
    fireEvent.click(loopbackSwitch);
    await waitFor(() => {
      expect(access.setBrowserConfig).toHaveBeenLastCalledWith(
        { enabled: true, allowLoopback: false },
        ACCOUNT_KEY
      );
      expect(loopbackSwitch.getAttribute('aria-checked')).toBe('false');
    });

    // Surface error cleanly if toggling loopback fails.
    vi.mocked(access.setBrowserConfig).mockResolvedValueOnce({
      ok: false,
      code: 'helper_error',
      message: 'Could not update loopback policy.',
    });
    fireEvent.click(loopbackSwitch);
    expect(await screen.findByText('Could not update loopback policy.')).toBeTruthy();
  });

  it('hides the localhost/loopback toggle when the helper does not advertise allow_loopback', async () => {
    const base = makeSnapshot();
    installDesktopAccess(
      makeSnapshot({
        status: {
          ...base.status!,
          browser: {
            ...base.status!.browser!,
            configured: true,
            mode: 'profile',
            allow_loopback: null,
          },
        },
      })
    );

    render(
      <Provider store={createStore()}>
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <ThisMacSettingsPage requestClose={vi.fn()} />
        </ScreenSizeProvider>
      </Provider>
    );

    const browserSwitch = await screen.findByRole('switch', {
      name: 'Allow desktop browser control',
    });
    expect(browserSwitch.getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByRole('switch', { name: 'Allow localhost and loopback sites' })).toBeNull();
  });
});
