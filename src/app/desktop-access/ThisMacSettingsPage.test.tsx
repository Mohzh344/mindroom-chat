// @vitest-environment jsdom
import type { ComponentProps } from 'react';
import type { FocusTrap } from 'focus-trap-react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DesktopAccessBridge,
  DesktopAccessSetBrowserConfigRequest,
  DesktopAccessSnapshot,
  DesktopBridge,
  DesktopShellEvent,
} from '../lib/desktopBridge';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { desktopAccessModalAtom } from '../navigation/desktopAccessModal';

const mocks = vi.hoisted(() => ({
  bridge: undefined as DesktopBridge | undefined,
  shellListeners: new Set<(event: DesktopShellEvent) => void>(),
  mx: {
    getUserId: () => '@alice:example.org',
    getHomeserverUrl: () => 'https://matrix.example.org',
  } as unknown as MatrixClient,
  disconnectAgentFromThisMac: vi.fn(),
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

vi.mock('../lib/nativeShell', () => ({
  desktopBridge: () => mocks.bridge,
  isDesktopAccessAvailable: () => Boolean(mocks.bridge?.desktopAccess),
}));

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

import { ThisMacSettingsPage } from './ThisMacSettingsPage';

const makeSnapshot = (overrides?: Partial<DesktopAccessSnapshot>): DesktopAccessSnapshot => ({
  availability: 'available',
  helperRunning: true,
  helperError: null,
  status: {
    config: {
      state: 'ready',
      revision: 3,
      enabled: true,
      controllers: [
        {
          controller_key: 'ctrl:code',
          user_id: '@mindroom_code:example.org',
          device_id: 'DEV1',
          ed25519: 'ED1',
          allowed_requester_ids: ['@alice:example.org'],
          allowed_agent_names: ['code'],
        },
        {
          controller_key: 'ctrl:research',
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
    helper: { state: 'running', version: '2.0.1' },
    bridge: { state: 'control', active_action: null, last_error: 'temporary hiccup' },
    authority: {
      control_available: true,
      lease_remaining_seconds: 0,
      control_scope: 'computer',
      controllers: {},
    },
    permissions: {
      accessibility: 'granted',
      screen_recording: 'missing',
      gui_permissions_ready: false,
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
          command: 'npm run dev',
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
      executable_path: null,
      user_data_dir: null,
      runtime: 'available',
      extension: 'disabled',
      reconnect_token_configured: false,
      last_error: null,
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
  ...overrides,
});

const installDesktopAccess = (snapshot: DesktopAccessSnapshot): DesktopAccessBridge => {
  const access: DesktopAccessBridge = {
    status: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    beginSetup: vi.fn(async () => ({ ok: true as const, value: undefined })),
    login: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    pair: vi.fn(),
    abortSetup: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    finishSetup: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    updateLimits: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    removeController: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    revokeAll: vi.fn(async () => ({
      ok: true as const,
      value: {
        ...snapshot,
        consent: {},
        status: snapshot.status
          ? {
              ...snapshot.status,
              config: { ...snapshot.status.config, controllers: [] },
              bridge: { ...snapshot.status.bridge, state: 'stopped' as const },
              shell: { ...snapshot.status.shell, handles: [] },
            }
          : null,
      },
    })),
    requestPermission: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    relaunch: vi.fn(async () => ({ ok: true as const, value: undefined })),
    listInstalledApps: vi.fn(async () => ({ ok: true as const, value: [] })),
    pickFolder: vi.fn(async () => ({ ok: true as const, value: null })),
    decideShell: vi.fn(async () => ({ ok: true as const, value: snapshot })),
    killShellHandle: vi.fn(async () => ({
      ok: true as const,
      value: {
        ...snapshot,
        status: snapshot.status
          ? { ...snapshot.status, shell: { ...snapshot.status.shell, handles: [] } }
          : null,
      },
    })),
    setBrowserConfig: vi.fn(async (req: DesktopAccessSetBrowserConfigRequest) => {
      const prevBrowser = snapshot.status?.browser ?? {
        configured: false,
        mode: null,
        cdp_url: null,
        executable_path: null,
        user_data_dir: null,
        runtime: 'available' as const,
        extension: 'disabled' as const,
        reconnect_token_configured: false,
        last_error: null,
      };
      const nextMode = req.mode !== undefined ? req.mode : prevBrowser.mode;
      snapshot = {
        ...snapshot,
        status: snapshot.status
          ? {
              ...snapshot.status,
              browser: {
                ...prevBrowser,
                configured: req.enabled,
                mode: nextMode,
                cdp_url: req.cdpUrl !== undefined ? req.cdpUrl : prevBrowser.cdp_url,
                extension: req.enabled ? 'disconnected' : 'disabled',
              },
            }
          : null,
      };
      return { ok: true as const, value: snapshot };
    }),
    browserConnect: vi.fn(async () => {
      snapshot = {
        ...snapshot,
        status: snapshot.status?.browser
          ? {
              ...snapshot.status,
              browser: { ...snapshot.status.browser, extension: 'connected' },
            }
          : snapshot.status,
      };
      return { ok: true as const, value: snapshot };
    }),
    browserDisconnect: vi.fn(async () => {
      snapshot = {
        ...snapshot,
        status: snapshot.status?.browser
          ? {
              ...snapshot.status,
              browser: {
                ...snapshot.status.browser,
                extension: snapshot.status.browser.configured ? 'disconnected' : 'disabled',
              },
            }
          : snapshot.status,
      };
      return { ok: true as const, value: snapshot };
    }),
  };
  mocks.bridge = {
    onShellEvent: (listener) => {
      mocks.shellListeners.add(listener);
      return () => mocks.shellListeners.delete(listener);
    },
    setMediaSession: vi.fn(() => ({ ok: true as const, value: undefined })),
    startSignIn: vi.fn(),
    openSignIn: vi.fn(),
    showMainWindow: vi.fn(),
    setBadge: vi.fn(),
    isWindowFocused: () => true,
    screenShare: false,
    appUrl: { addListener: vi.fn(), getLaunchUrl: vi.fn() },
    desktopAccess: access,
  };
  return access;
};

beforeEach(() => {
  mocks.bridge = undefined;
  mocks.shellListeners.clear();
  mocks.disconnectAgentFromThisMac.mockReset();
});

afterEach(() => {
  cleanup();
});

describe('ThisMacSettingsPage', () => {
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

    expect(screen.getByText('npm run dev')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() => {
      expect(access.killShellHandle).toHaveBeenCalledWith('sh-42');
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

    fireEvent.click(screen.getByRole('button', { name: 'Revoke All Access' }));
    await waitFor(() => {
      expect(access.revokeAll).toHaveBeenCalledTimes(1);
    });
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
    const revokeBtn = screen.getByRole('button', { name: 'Revoke All Access' });
    expect((revokeBtn as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows Not available on this Mac when desktop access is unavailable', async () => {
    mocks.bridge = undefined;
    const store = createStore();

    render(
      <Provider store={store}>
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <ThisMacSettingsPage requestClose={vi.fn()} />
        </ScreenSizeProvider>
      </Provider>
    );

    expect(await screen.findByText('Not available on this Mac')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Revoke All Access' })).toBeNull();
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
      expect(access.setBrowserConfig).toHaveBeenCalledWith({
        enabled: true,
        mode: 'profile',
        cdpUrl: null,
      });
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
      expect(access.setBrowserConfig).toHaveBeenCalledWith({
        enabled: true,
        mode: 'cdp',
        cdpUrl: 'http://127.0.0.1:9222',
      });
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Connect' }).disabled).toBe(
        false
      );
    });

    // Connect and Disconnect update live browser connection state.
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await waitFor(() => {
      expect(access.browserConnect).toHaveBeenCalledTimes(1);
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
      expect(access.browserDisconnect).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByText('Disconnected')).toBeTruthy();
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
            executable_path: null,
            user_data_dir: null,
            runtime: 'available',
            extension: 'disabled',
            reconnect_token_configured: false,
            last_error: null,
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
      expect(access.setBrowserConfig).toHaveBeenCalledWith({ enabled: true });
    });
  });

  it('disables Connect and surfaces helper status when browser runtime is missing', async () => {
    const base = makeSnapshot();
    installDesktopAccess(
      makeSnapshot({
        status: {
          ...base.status!,
          browser: {
            configured: true,
            mode: 'profile',
            cdp_url: null,
            executable_path: null,
            user_data_dir: null,
            runtime: 'missing',
            extension: 'disconnected',
            reconnect_token_configured: false,
            last_error: 'npx executable not found',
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
    expect(screen.getByText('npx executable not found')).toBeTruthy();
    const connectButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Connect' });
    expect(connectButton.disabled).toBe(true);
  });
});
