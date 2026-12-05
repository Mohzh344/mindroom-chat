import type { ScopedDesktopAccess } from '../lib/desktopAccessStatus';
import { withTestAccount } from '../lib/desktopAccessTestFixtures';
// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopAccountKey } from '../lib/desktopAccountKey';
import type {
  DesktopAccessBridge,
  DesktopAccessControllerConfig,
  DesktopAccessSnapshot,
  DesktopBridge,
  DesktopShellEvent,
  InstalledMacApp,
} from '../lib/desktopBridge';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { MAC_APP_BREW_COMMAND, MAC_APP_RELEASES_URL } from '../native/macApp';
import { desktopAccessModalAtom } from '../navigation/desktopAccessModal';
import { settingsModalAtom } from '../navigation/settingsModal';
import { notifyLocalMindroomConnectionsChanged } from '../local-mindroom/provisioning';
import { clearAgentOwnershipCache } from './agentOwnership';
import type { MacDeviceEntry } from './desktopPairingProtocol';
import type { RelayPairState } from './browserPairRelay';
import type { IncomingPairInvite } from './macPairInvite';

const mocks = vi.hoisted(() => ({
  bridge: undefined as DesktopBridge | undefined,
  shellListeners: new Set<(event: DesktopShellEvent) => void>(),
  mx: undefined as unknown as MatrixClient,
  pairAgentOnThisMac: vi.fn(),
  disconnectAgentFromThisMac: vi.fn(),
  macDevices: [] as MacDeviceEntry[],
  relayPairToMac: vi.fn(),
  approveIncomingPairInvite: vi.fn(),
  declineIncomingPairInvite: vi.fn(),
  downloadUrl: 'https://github.com/mindroom-ai/mindroom-chat/releases',
  copyToClipboard: vi.fn(async () => true),
}));

vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock('../lib/nativeShell', () => ({
  desktopBridge: () => mocks.bridge,
  isDesktopAccessAvailable: () => Boolean(mocks.bridge?.desktopAccess),
}));

vi.mock('../lib/dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/dom')>();
  return { ...actual, copyToClipboard: mocks.copyToClipboard };
});

vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => mocks.mx,
}));

vi.mock('../native/macApp', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../native/macApp')>();
  return { ...actual, useMacAppDownloadUrl: () => mocks.downloadUrl };
});

vi.mock('./desktopAccessController', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./desktopAccessController')>();
  return {
    ...actual,
    pairAgentOnThisMac: mocks.pairAgentOnThisMac,
    disconnectAgentFromThisMac: mocks.disconnectAgentFromThisMac,
  };
});

vi.mock('./browserPairRelay', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./browserPairRelay')>();
  return {
    ...actual,
    useRegisteredMacDevices: () => mocks.macDevices,
    relayPairToMac: mocks.relayPairToMac,
  };
});

vi.mock('./macPairInvite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./macPairInvite')>();
  return {
    ...actual,
    approveIncomingPairInvite: mocks.approveIncomingPairInvite,
    declineIncomingPairInvite: mocks.declineIncomingPairInvite,
  };
});

import { findPairedController, resolveRoomAgents } from './desktopAccessHelpers';
import { ChooseLimitsForm } from './ChooseLimitsForm';
import { DesktopAccessModalRenderer } from './DesktopAccessModal';
import { DesktopAccessModal } from './DesktopAccessModalDialog';
import { IncomingPairInviteModal } from './IncomingPairInviteModal';
import { incomingPairInviteAtom } from './macPairInvite';
import * as css from './desktopAccess.css';

const ACCOUNT_KEY = desktopAccountKey('https://matrix.example.org', '@alice:example.org');

type SnapshotOverrides = {
  userId?: string;
  accessibility?: 'granted' | 'missing' | 'unknown';
  screenRecording?: 'granted' | 'missing' | 'unknown';
  relaunchRequired?: boolean;
  controllers?: DesktopAccessControllerConfig[];
  consent?: ScopedDesktopAccess['consent'];
  allowedAppIds?: string[];
  fileRoots?: string[];
  shellEnabled?: boolean;
  shellReady?: boolean;
  bridgeState?: 'stopped' | 'observe_only' | 'control' | 'stopping' | 'faulted';
  browserConfigured?: boolean;
};

const makeSnapshot = (overrides: SnapshotOverrides = {}): ScopedDesktopAccess => {
  const accessibility = overrides.accessibility ?? 'missing';
  const screenRecording = overrides.screenRecording ?? 'missing';
  const guiPermissionsReady = accessibility === 'granted' && screenRecording === 'granted';
  const shellEnabled = overrides.shellEnabled ?? true;
  const shellReady = overrides.shellReady ?? shellEnabled;
  return withTestAccount({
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
        controllers: (overrides.controllers ?? []).map((ctrl) => ({
          pairing_id: 'pair-default',
          ...ctrl,
        })),
        allowed_app_ids: overrides.allowedAppIds ?? ['primary-screen'],
        file_roots: overrides.fileRoots ?? [],
        shell_enabled: shellEnabled,
      },
      pairing: {
        state: 'ready',
        session_state: 'ready',
        homeserver: 'https://matrix.example.org',
        user_id: overrides.userId ?? '@alice:example.org',
        device_id: 'HELPERDEV',
      },

      bridge: {
        state: overrides.bridgeState ?? 'control',
        active_action: null,
        last_error: null,
      },
      authority: {
        control_available: (overrides.bridgeState ?? 'control') === 'control',
        lease_remaining_seconds: 0,
        control_scope: 'computer',
        controllers:
          (overrides.bridgeState ?? 'control') === 'control'
            ? Object.fromEntries(
                Object.keys(overrides.consent ?? {}).map((key) => [
                  key,
                  {
                    control_available: true,
                    lease_remaining_seconds: 0,
                    control_scope: 'computer',
                  },
                ])
              )
            : {},
      },
      shell: {
        enabled: shellEnabled,
        ready: shellReady,
        pending: null,
        auto_approve_remaining_seconds: 0,
        auto_approve_until_revoked: false,
        active_request_id: null,
        handles: [],
        controllers: {},
      },
      ...(overrides.browserConfigured === undefined
        ? {}
        : {
            browser: {
              configured: overrides.browserConfigured,
              mode: 'extension',
              cdp_url: null,
              allow_loopback: false,
              executable_path: null,
              user_data_dir: null,
              runtime: 'available',
              extension: overrides.browserConfigured ? 'disconnected' : 'disabled',
              reconnect_token_configured: false,
              last_error: null,
              stable_targeting: false,
            },
          }),
    },
    consent: overrides.consent ?? {},
    permissions: {
      accessibility,
      screen_recording: screenRecording,
      gui_permissions_ready: guiPermissionsReady,
    },
    relaunchRequired: overrides.relaunchRequired ?? false,
    browserExtension: null,
  });
};

const makeDesktopAccessMock = (
  initialSnapshot: DesktopAccessSnapshot,
  installedApps: InstalledMacApp[] = [
    { bundleId: 'com.apple.Safari', name: 'Safari', path: '/Applications/Safari.app' },
    {
      bundleId: 'com.apple.Terminal',
      name: 'Terminal',
      path: '/System/Applications/Utilities/Terminal.app',
    },
  ]
) => {
  const access: DesktopAccessBridge = {
    status: vi.fn(async () => ({ ok: true as const, value: initialSnapshot })),
    beginSetup: vi.fn(async () => ({ ok: true as const, value: undefined })),
    login: vi.fn(async () => ({ ok: true as const, value: initialSnapshot })),
    pair: vi.fn(),
    abortSetup: vi.fn(async () => ({ ok: true as const, value: initialSnapshot })),
    finishSetup: vi.fn(async () => ({ ok: true as const, value: initialSnapshot })),
    updateLimits: vi.fn(async () => ({ ok: true as const, value: initialSnapshot })),
    removeController: vi.fn(async () => ({ ok: true as const, value: initialSnapshot })),
    revokeAccount: vi.fn(async () => ({ ok: true as const, value: initialSnapshot })),
    revokeAll: vi.fn(async () => ({ ok: true as const, value: initialSnapshot })),
    requestPermission: vi.fn(async () => ({ ok: true as const, value: initialSnapshot })),
    relaunch: vi.fn(async () => ({ ok: true as const, value: undefined })),
    listInstalledApps: vi.fn(async () => ({ ok: true as const, value: installedApps })),
    pickFolder: vi.fn(async () => ({ ok: true as const, value: '/Users/alice/Projects' })),
    decideShell: vi.fn(async () => ({ ok: true as const, value: initialSnapshot })),
    killShellHandle: vi.fn(async () => ({ ok: true as const, value: initialSnapshot })),
    setBrowserConfig: vi.fn(async () => ({ ok: true as const, value: initialSnapshot })),
    browserConnect: vi.fn(async () => ({ ok: true as const, value: initialSnapshot })),
    browserDisconnect: vi.fn(async () => ({ ok: true as const, value: initialSnapshot })),
    openBrowserExtensionDir: vi.fn(async () => ({
      ok: true as const,
      value: { ok: true, extensionDir: '/tmp/browser-extension' },
    })),
  };
  mocks.bridge = {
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
  };
  return access;
};

const makeRoomClient = (
  members: Array<{ userId: string; name?: string; rawDisplayName?: string }>,
  options?: { viewerUserId?: string; roomId?: string }
): MatrixClient => {
  const viewerUserId = options?.viewerUserId ?? '@alice:example.org';
  const targetRoomId = options?.roomId ?? '!room:example.org';
  return {
    getUserId: () => viewerUserId,
    getAccessToken: () => 'matrix-token',
    getOpenIdToken: async () => ({ access_token: 'openid' }),
    getHomeserverUrl: () => 'https://matrix.example.org',
    getRoom: (roomId: string) =>
      roomId === targetRoomId
        ? {
            getJoinedMembers: () =>
              members.map((m) => ({
                userId: m.userId,
                name: m.name ?? m.userId,
                ...(m.rawDisplayName !== undefined ? { rawDisplayName: m.rawDisplayName } : {}),
                membership: 'join',
              })),
          }
        : null,
  } as unknown as MatrixClient;
};

const renderWithStore = (node: React.ReactNode, store = createStore()) =>
  render(
    <Provider store={store}>
      <ScreenSizeProvider value={ScreenSize.Desktop}>{node}</ScreenSizeProvider>
    </Provider>
  );

const provision = vi.fn<typeof fetch>();
let listing: () => Response | Promise<Response>;

beforeEach(() => {
  clearAgentOwnershipCache();
  listing = () => new Response(null, { status: 404 });
  provision
    .mockReset()
    .mockImplementation(async (url) =>
      String(url).endsWith('/owned-agents') ? new Response(null, { status: 404 }) : listing()
    );
  vi.stubGlobal('fetch', provision);
  mocks.bridge = undefined;
  mocks.shellListeners.clear();
  mocks.pairAgentOnThisMac.mockReset();
  mocks.disconnectAgentFromThisMac.mockReset();
  mocks.macDevices = [];
  mocks.relayPairToMac.mockReset();
  mocks.approveIncomingPairInvite.mockReset();
  mocks.declineIncomingPairInvite.mockReset();
  mocks.downloadUrl = MAC_APP_RELEASES_URL;
  mocks.copyToClipboard.mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('DesktopAccessModal', () => {
  it('opens directly on the Full Access consent sheet for a single-agent room', async () => {
    makeDesktopAccessMock(makeSnapshot());
    mocks.mx = makeRoomClient([
      { userId: '@alice:example.org', name: 'Alice' },
      { userId: '@mindroom_router:example.org', name: 'Router' },
      { userId: '@mindroom_code:example.org', name: 'Code' },
      { userId: '@mindroom_foreign:other.org', name: 'Foreign' },
    ]);

    const store = createStore();
    store.set(desktopAccessModalAtom, { roomId: '!room:example.org' });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    expect(
      await screen.findByText('Allow Code full access to this Mac?', {}, { timeout: 5_000 })
    ).toBeTruthy();
    const id = screen.getByTestId('desktop-access-agent-id');
    expect(id.textContent).toBe('@mindroom_code:example.org');
    expect(id.getAttribute('dir')).toBe('ltr');
    expect(
      screen.getByText(
        'Code can see your screen, control every app, and run shell commands as your macOS user without asking, including after restart. Stop anytime from the menu bar.'
      )
    ).toBeTruthy();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Allow Full Access' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Choose limits...' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
  });

  it('shows the multi-agent picker first for multi-agent rooms and advances on click', async () => {
    makeDesktopAccessMock(
      makeSnapshot({
        controllers: [
          {
            controller_key: 'ctrl:1',
            user_id: '@mindroom_code:example.org',
            device_id: 'DEV1',
            ed25519: 'KEY1',
            allowed_requester_ids: ['@alice:example.org'],
            allowed_agent_names: ['code'],
          },
        ],
        consent: { 'ctrl:1': { mode: 'full', grantedAt: 1000, agentName: 'code' } },
        accessibility: 'granted',
        screenRecording: 'granted',
      })
    );
    mocks.mx = makeRoomClient([
      { userId: '@alice:example.org', name: 'Alice' },
      { userId: '@mindroom_code:example.org', name: 'Code' },
      { userId: '@mindroom_code_ab12:example.org', name: 'Code' },
    ]);

    const store = createStore();
    store.set(desktopAccessModalAtom, { roomId: '!room:example.org' });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    const codeButton = await screen.findByRole('button', { name: /@mindroom_code:example.org/ });
    const researchButton = screen.getByRole('button', { name: /@mindroom_code_ab12:example.org/ });
    expect(codeButton.textContent).toContain('Full Access active');
    const pickerId = within(researchButton).getByText('@mindroom_code_ab12:example.org');
    expect(pickerId.classList.contains(css.MonospaceText)).toBe(true);
    expect(pickerId.getAttribute('dir')).toBe('ltr');

    fireEvent.click(researchButton);

    expect(await screen.findByText('Allow Code full access to this Mac?')).toBeTruthy();
    expect(screen.getByTestId('desktop-access-agent-id').textContent).toBe(
      '@mindroom_code_ab12:example.org'
    );
    fireEvent.click(screen.getByRole('button', { name: 'Choose limits...' }));
    const perAgent = screen.getByTestId('limits-per-agent-section');
    expect(within(perAgent).getByText('@mindroom_code_ab12:example.org').getAttribute('dir')).toBe(
      'ltr'
    );
  });

  it('shows paused control in the picker and Manage and locks shared switches even in Full Access mode', async () => {
    const agents = [
      { userId: '@mindroom_code:example.org', name: 'Code' },
      { userId: '@mindroom_research:example.org', name: 'Research' },
    ];
    makeDesktopAccessMock(
      makeSnapshot({
        controllers: agents.map(({ userId, name }) => ({
          controller_key: name,
          user_id: userId,
          device_id: name,
          ed25519: 'test-key',
          allowed_requester_ids: ['@alice:example.org'],
          allowed_agent_names: [name.toLowerCase()],
        })),
        consent: {
          Code: { mode: 'full', grantedAt: 1000 },
          Research: { mode: 'full', grantedAt: 1000 },
        },
        accessibility: 'granted',
        screenRecording: 'granted',
        bridgeState: 'observe_only',
      })
    );
    mocks.mx = makeRoomClient(agents);
    const store = createStore();
    store.set(desktopAccessModalAtom, { roomId: '!room:example.org' });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    expect(await screen.findAllByText('Control paused')).toHaveLength(2);
    expect(screen.queryByText('Full Access active')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /@mindroom_code:example.org/ }));
    expect(await screen.findByText('Control paused')).toBeTruthy();
    expect(screen.queryByText('Full Access active')).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Edit limits...' }));
    });
    const full = screen.getByRole('radio', { name: 'Full Access until revoked' });
    const shell = screen.getByRole('switch', { name: 'Allow shell commands on this Mac' });
    const screenSwitch = screen.getByRole('switch', { name: 'Full screen (primary-screen)' });
    expect(shell).toHaveProperty('disabled', true);
    expect(screenSwitch).toHaveProperty('disabled', true);
    expect(full.getAttribute('aria-checked')).toBe('true');
    const timed = screen.getByRole('radio', { name: 'Allow control for 1 hour' });
    fireEvent.click(timed);
    expect(timed.getAttribute('aria-checked')).toBe('true');
  });

  it('opens Edit limits for the requested Resume controller and discloses the shared changes before Save', async () => {
    const agentUserId = '@mindroom_code:example.org';
    const access = makeDesktopAccessMock(
      makeSnapshot({
        controllers: ['first', 'second'].map((key) => ({
          controller_key: key,
          user_id: agentUserId,
          device_id: key,
          ed25519: 'test-key',
          allowed_requester_ids: ['@alice:example.org'],
          allowed_agent_names: ['code'],
        })),
        consent: {
          first: { mode: 'full', grantedAt: 1000 },
          second: { mode: 'full', grantedAt: 1000 },
        },
        accessibility: 'granted',
        screenRecording: 'granted',
        bridgeState: 'observe_only',
        allowedAppIds: [],
        shellEnabled: false,
      })
    );
    mocks.mx = makeRoomClient([{ userId: agentUserId, name: 'Code' }]);
    const store = createStore();
    store.set(desktopAccessModalAtom, {
      agentUserId,
      agentName: 'code',
      resumeControllerKey: 'second',
    });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    const fullChoice = await screen.findByRole('radio', { name: 'Full Access until revoked' });
    const shell = screen.getByRole('switch', { name: 'Allow shell commands on this Mac' });
    const fullScreen = screen.getByRole('switch', { name: 'Full screen (primary-screen)' });
    expect(fullChoice.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('radio', { name: 'Observe only' }));
    expect(shell.getAttribute('aria-checked')).toBe('false');
    expect(fullScreen.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(fullChoice);
    expect(shell.getAttribute('aria-checked')).toBe('true');
    expect(fullScreen.getAttribute('aria-checked')).toBe('true');
    expect(
      screen.getByText(/Saving Full Access turns on.*for all paired agents for this account/)
    ).toBeTruthy();
    expect(screen.queryByText(/settings stay unchanged/)).toBeNull();
    expect(access.updateLimits).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Save limits' }));
    await waitFor(() =>
      expect(access.updateLimits).toHaveBeenCalledExactlyOnceWith(
        {
          controllerKey: 'second',
          agentName: 'code',
          mode: 'full',
          allowedAppIds: ['primary-screen'],
          fileRoots: [],
          shellEnabled: true,
          shellAutoApproveUntilRevoked: true,
        },
        ACCOUNT_KEY
      )
    );
  });

  it('runs pairAgentOnThisMac on Allow Full Access and shows Shell-ready banner, live Accessibility row, and Screen Recording relaunch button', async () => {
    const initial = makeSnapshot({ accessibility: 'missing', screenRecording: 'missing' });
    const paired = makeSnapshot({
      accessibility: 'missing',
      screenRecording: 'missing',
      relaunchRequired: true,
      controllers: [
        {
          controller_key: 'ctrl:code',
          user_id: '@mindroom_code:example.org',
          device_id: 'DEV1',
          ed25519: 'KEY1',
          allowed_requester_ids: ['@alice:example.org'],
          allowed_agent_names: ['code'],
        },
      ],
      consent: { 'ctrl:code': { mode: 'full', grantedAt: 1000, agentName: 'code' } },
    });
    const pairedWithAx = makeSnapshot({
      accessibility: 'granted',
      screenRecording: 'missing',
      relaunchRequired: true,
      controllers: paired.status!.config.controllers,
      consent: paired.consent,
    });
    const access = makeDesktopAccessMock(initial);
    vi.mocked(access.requestPermission).mockResolvedValueOnce({ ok: true, value: pairedWithAx });
    mocks.pairAgentOnThisMac.mockResolvedValueOnce(paired);
    mocks.mx = makeRoomClient([{ userId: '@mindroom_code:example.org', name: 'Code' }]);

    const store = createStore();
    store.set(desktopAccessModalAtom, { roomId: '!room:example.org' });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    const allowBtn = await screen.findByRole('button', { name: 'Allow Full Access' });
    fireEvent.click(allowBtn);

    await waitFor(() => {
      expect(mocks.pairAgentOnThisMac).toHaveBeenCalledWith(
        mocks.mx,
        { agentUserId: '@mindroom_code:example.org', agentName: 'code', mode: 'full' },
        expect.any(Function),
        expect.any(Function),
        expect.any(AbortSignal)
      );
    });

    expect(
      await screen.findByText('Shell ready - Waiting for macOS screen & input permissions')
    ).toBeTruthy();

    const axBtn = screen.getByRole('button', { name: 'Allow Accessibility' });
    fireEvent.click(axBtn);
    await waitFor(() => {
      expect(access.requestPermission).toHaveBeenCalledWith('accessibility');
    });
    expect(await screen.findByText('Allowed')).toBeTruthy();

    const relaunchBtn = screen.getByRole('button', {
      name: 'Relaunch to activate screen control',
    });
    fireEvent.click(relaunchBtn);
    await waitFor(() => {
      expect(access.relaunch).toHaveBeenCalledTimes(1);
    });

    expect(screen.queryByRole('button', { name: /check again/i })).toBeNull();
    expect(screen.getByRole('button', { name: 'Done' })).toBeTruthy();
  });

  it.each(['local', 'hosted'] as const)(
    'does not manage a %s pairing from another homeserver with the same requester and agent IDs',
    async (kind) => {
      const userId = '@alice:example.org';
      const agentUserId =
        kind === 'local' ? '@mindroom_code:example.org' : '@code.agent:example.org';
      if (kind === 'hosted') {
        provision.mockImplementation(async (url) =>
          String(url).endsWith('/owned-agents')
            ? Response.json({ owned_agents: [{ user_id: agentUserId, agent_name: 'code' }] })
            : listing()
        );
      }
      const controller = {
        controller_key: 'ctrl:code',
        user_id: agentUserId,
        device_id: 'DEV1',
        ed25519: 'test-key',
        allowed_requester_ids: [userId],
        allowed_agent_names: ['code'],
      };
      const activePairing = makeSnapshot({ controllers: [controller] });
      const foreignHomeserver = 'https://other.example.org';
      const foreignKey = desktopAccountKey(foreignHomeserver, userId);
      const foreign = makeSnapshot({ controllers: [controller] });
      foreign.status!.pairing.homeserver = foreignHomeserver;
      const initial: DesktopAccessSnapshot = {
        ...foreign,

        accounts: {
          [foreignKey]: {
            accountKey: foreignKey,
            homeserver: foreignHomeserver,
            userId,
            status: foreign.status!,
            consent: { 'ctrl:code': { mode: 'full', grantedAt: 1 } },
          },
        },
      };
      makeDesktopAccessMock(initial);
      mocks.pairAgentOnThisMac.mockResolvedValueOnce({
        ...initial,
        accounts: {
          ...initial.accounts,
          [ACCOUNT_KEY]: {
            accountKey: ACCOUNT_KEY,
            homeserver: 'https://matrix.example.org',
            userId,
            status: activePairing.status!,
            consent: {},
          },
        },
      });
      mocks.mx = makeRoomClient([{ userId: agentUserId, name: 'Code' }]);
      const store = createStore();
      store.set(desktopAccessModalAtom, { roomId: '!room:example.org' });
      renderWithStore(<DesktopAccessModalRenderer />, store);

      const allow = await screen.findByRole('button', { name: 'Allow Full Access' });
      expect(screen.queryByRole('button', { name: 'Disconnect' })).toBeNull();
      fireEvent.click(allow);
      expect(await screen.findByText('Code on this Mac')).toBeTruthy();
      expect(screen.getByText('Restricted')).toBeTruthy();
    }
  );

  it('refreshes Screen Recording permission on window focus: stays retryable if dismissed and flips to Relaunch when granted on disk', async () => {
    const controllers = [
      {
        controller_key: 'ctrl:code',
        user_id: '@mindroom_code:example.org',
        device_id: 'DEV1',
        ed25519: 'KEY1',
        allowed_requester_ids: ['@alice:example.org'],
        allowed_agent_names: ['code'],
      },
    ];
    const consent = { 'ctrl:code': { mode: 'full' as const, grantedAt: 1000, agentName: 'code' } };
    const dismissedSnapshot = makeSnapshot({
      accessibility: 'granted',
      screenRecording: 'missing',
      relaunchRequired: false,
      controllers,
      consent,
    });
    const grantedOnDiskSnapshot = makeSnapshot({
      accessibility: 'granted',
      screenRecording: 'missing',
      relaunchRequired: true,
      controllers,
      consent,
    });
    let current = dismissedSnapshot;
    const access = makeDesktopAccessMock(dismissedSnapshot);
    vi.mocked(access.status).mockImplementation(async () => ({ ok: true, value: current }));
    mocks.mx = makeRoomClient([{ userId: '@mindroom_code:example.org', name: 'Code' }]);

    const store = createStore();
    store.set(desktopAccessModalAtom, { roomId: '!room:example.org' });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    expect(await screen.findByRole('button', { name: 'Allow Screen Recording' })).toBeTruthy();
    expect(access.status).toHaveBeenCalledTimes(1);

    // The button can appear before the effect registers the window focus listener.
    await act(async () => {});

    // Dismissing System Settings without granting keeps Allow Screen Recording retryable.
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    expect(access.status).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: 'Allow Screen Recording' })).toBeTruthy();
    expect(
      screen.queryByRole('button', { name: 'Relaunch to activate screen control' })
    ).toBeNull();

    // Toggling Screen Recording ON on disk + clicking Later flips to Relaunch on focus even with helper status constant.
    current = grantedOnDiskSnapshot;
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    expect(access.status).toHaveBeenCalledTimes(3);
    expect(
      screen.getByRole('button', { name: 'Relaunch to activate screen control' })
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Allow Screen Recording' })).toBeNull();

    // Once both permissions are granted, focus stops polling status.
    current = makeSnapshot({
      accessibility: 'granted',
      screenRecording: 'granted',
      relaunchRequired: false,
      controllers,
      consent,
    });
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    expect(access.status).toHaveBeenCalledTimes(4);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    expect(access.status).toHaveBeenCalledTimes(4);
  });

  it('locks shared shell and screen settings when another agent has Full Access, but lets Restricted limits be edited', async () => {
    const initial = makeSnapshot({
      allowedAppIds: ['primary-screen'],
      fileRoots: [],
      shellEnabled: true,
      consent: { 'ctrl:other': { mode: 'full', grantedAt: 1000, agentName: 'other' } },
    });
    const access = makeDesktopAccessMock(initial);
    mocks.pairAgentOnThisMac.mockResolvedValueOnce(
      makeSnapshot({
        controllers: [
          {
            controller_key: 'ctrl:code',
            user_id: '@mindroom_code:example.org',
            device_id: 'DEV1',
            ed25519: 'KEY1',
            allowed_requester_ids: ['@alice:example.org'],
            allowed_agent_names: ['code'],
          },
        ],
        accessibility: 'granted',
        screenRecording: 'granted',
      })
    );
    mocks.mx = makeRoomClient([{ userId: '@mindroom_code:example.org', name: 'Code' }]);

    const store = createStore();
    store.set(desktopAccessModalAtom, { roomId: '!room:example.org' });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    fireEvent.click(await screen.findByRole('button', { name: 'Choose limits...' }));

    const perAgentSection = await screen.findByTestId('limits-per-agent-section');
    const sharedSection = screen.getByTestId('limits-shared-section');

    expect(
      within(perAgentSection).getByText('Control & shell approval for Code (per-agent)')
    ).toBeTruthy();
    expect(within(perAgentSection).queryByRole('radio', { name: 'Off' })).toBeNull();
    expect(
      within(perAgentSection).queryByRole('switch', { name: 'Allow shell commands on this Mac' })
    ).toBeNull();

    expect(
      within(sharedSection).getByText(
        'Shared apps, folders & shell (applies to all paired agents for this account)'
      )
    ).toBeTruthy();
    expect(
      within(sharedSection).getByText(/shell and full-screen settings stay unchanged/i)
    ).toBeTruthy();
    const shellToggle = within(sharedSection).getByRole('switch', {
      name: 'Allow shell commands on this Mac',
    });
    expect(shellToggle).toHaveProperty('disabled', true);
    expect(
      within(sharedSection).getByRole('switch', { name: 'Full screen (primary-screen)' })
    ).toHaveProperty('disabled', true);

    expect(await within(sharedSection).findByText('Safari')).toBeTruthy();
    fireEvent.click(within(sharedSection).getByLabelText('Safari'));

    fireEvent.click(
      within(perAgentSection).getByRole('radio', { name: 'Allow control for 15 min' })
    );
    fireEvent.click(
      within(perAgentSection).getByRole('radio', { name: 'Auto-approve for 15 min' })
    );

    fireEvent.click(within(sharedSection).getByRole('button', { name: 'Add folder...' }));
    expect(await within(sharedSection).findByText('/Users/alice/Projects')).toBeTruthy();
    expect(access.pickFolder).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Allow with limits' }));

    await waitFor(() => {
      expect(mocks.pairAgentOnThisMac).toHaveBeenCalledWith(
        mocks.mx,
        {
          agentUserId: '@mindroom_code:example.org',
          agentName: 'code',
          mode: 'restricted',
          limits: {
            allowedAppIds: ['primary-screen', 'com.apple.Safari'],
            fileRoots: ['/Users/alice/Projects'],
            shellEnabled: true,
            controlDurationSeconds: 900,
            shellAutoApproveSeconds: 900,
          },
        },
        expect.any(Function),
        expect.any(Function),
        expect.any(AbortSignal)
      );
    });
  });

  it('disables per-agent shell approval radios and omits shellAutoApproveSeconds when Mac-wide shell toggle is turned off', async () => {
    const initial = makeSnapshot({ allowedAppIds: ['primary-screen'], shellEnabled: true });
    makeDesktopAccessMock(initial);
    mocks.pairAgentOnThisMac.mockResolvedValueOnce(
      makeSnapshot({ accessibility: 'granted', screenRecording: 'granted', shellEnabled: false })
    );
    mocks.mx = makeRoomClient([{ userId: '@mindroom_code:example.org', name: 'Code' }]);

    const store = createStore();
    store.set(desktopAccessModalAtom, { roomId: '!room:example.org' });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    fireEvent.click(await screen.findByRole('button', { name: 'Choose limits...' }));
    const perAgentSection = await screen.findByTestId('limits-per-agent-section');
    const sharedSection = screen.getByTestId('limits-shared-section');

    fireEvent.click(
      within(perAgentSection).getByRole('radio', { name: 'Auto-approve for 15 min' })
    );
    fireEvent.click(
      within(sharedSection).getByRole('switch', { name: 'Allow shell commands on this Mac' })
    );

    const askRadio = within(perAgentSection).getByRole<HTMLButtonElement>('radio', {
      name: 'Ask before each command',
    });
    expect(askRadio.disabled).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Allow with limits' }));
    await waitFor(() => {
      expect(mocks.pairAgentOnThisMac).toHaveBeenCalledWith(
        mocks.mx,
        {
          agentUserId: '@mindroom_code:example.org',
          agentName: 'code',
          mode: 'restricted',
          limits: {
            allowedAppIds: ['primary-screen'],
            fileRoots: [],
            shellEnabled: false,
          },
        },
        expect.any(Function),
        expect.any(Function),
        expect.any(AbortSignal)
      );
    });
  });

  it('shows waiting-for-permissions banner without Shell ready when shell is disabled, and shows Full Access disclosure before Switch to Full Access', async () => {
    const restricted = makeSnapshot({
      accessibility: 'missing',
      screenRecording: 'missing',
      shellEnabled: false,
      shellReady: false,
      controllers: [
        {
          controller_key: 'ctrl:code',
          user_id: '@mindroom_code:example.org',
          device_id: 'DEV1',
          ed25519: 'KEY1',
          allowed_requester_ids: ['@alice:example.org'],
          allowed_agent_names: ['code'],
        },
      ],
      consent: {},
    });
    const full = makeSnapshot({
      accessibility: 'granted',
      screenRecording: 'granted',
      controllers: restricted.status!.config.controllers,
      consent: { 'ctrl:code': { mode: 'full', grantedAt: 2000, agentName: 'code' } },
    });
    const access = makeDesktopAccessMock(restricted);
    vi.mocked(access.updateLimits).mockResolvedValueOnce({ ok: true, value: full });
    mocks.disconnectAgentFromThisMac.mockResolvedValueOnce(makeSnapshot());
    mocks.mx = makeRoomClient([]);

    const store = createStore();
    store.set(desktopAccessModalAtom, {
      agentUserId: '@mindroom_code:example.org',
      agentName: 'code',
    });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    expect(await screen.findByText('Restricted')).toBeTruthy();
    expect(screen.getByText('Waiting for macOS screen & input permissions')).toBeTruthy();
    expect(
      screen.queryByText('Shell ready - Waiting for macOS screen & input permissions')
    ).toBeNull();
    expect(
      screen.getByText(
        'code can see your screen, control every app, and run shell commands as your macOS user without asking, including after restart. Stop anytime from the menu bar.'
      )
    ).toBeTruthy();

    fireEvent.click(await screen.findByRole('button', { name: 'Switch to Full Access' }));
    await waitFor(() => {
      expect(access.updateLimits).toHaveBeenCalledWith(
        {
          controllerKey: 'ctrl:code',
          agentName: 'code',
          mode: 'full',
        },
        ACCOUNT_KEY
      );
    });

    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => {
      expect(mocks.disconnectAgentFromThisMac).toHaveBeenCalledWith(
        mocks.mx,
        'ctrl:code',
        '@mindroom_code:example.org',
        'code'
      );
    });
  });

  it.each(['Manage', 'Edit limits'])(
    'reconnects a legacy pairing for Full Access from %s',
    async (view) => {
      const controller = {
        controller_key: 'ctrl:code',
        user_id: '@mindroom_code:example.org',
        device_id: 'DEV1',
        ed25519: 'KEY1',
        allowed_requester_ids: ['@alice:example.org'],
        allowed_agent_names: ['code'],
      };
      const access = makeDesktopAccessMock(
        makeSnapshot({
          controllers: [{ ...controller, pairing_id: null }],
          fileRoots: ['/Users/alice/Notes'],
        })
      );
      let completePairing!: (snapshot: DesktopAccessSnapshot) => void;
      mocks.pairAgentOnThisMac.mockReturnValueOnce(
        new Promise<DesktopAccessSnapshot>((resolve) => {
          completePairing = resolve;
        })
      );
      mocks.mx = makeRoomClient([]);
      const store = createStore();
      store.set(desktopAccessModalAtom, { agentUserId: controller.user_id, agentName: 'code' });
      renderWithStore(<DesktopAccessModalRenderer />, store);

      if (view === 'Edit limits') {
        fireEvent.click(await screen.findByRole('button', { name: 'Edit limits...' }));
        fireEvent.click(await screen.findByRole('checkbox', { name: 'Safari' }));
        fireEvent.click(screen.getByRole('radio', { name: 'Full Access until revoked' }));
        expect(
          screen.getByText(/needs a one-time reconnect before enabling persistent Full Access/)
        ).toBeTruthy();
      } else {
        expect(await screen.findByText('Reconnect required for Full Access')).toBeTruthy();
        expect(
          screen.getByText(/Reconnect code once to re-enable persistent Full Access/)
        ).toBeTruthy();
        expect(
          screen.getByText(/code can see your screen, control every app, and run shell commands/)
        ).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Switch to Full Access' })).toBeNull();
      }

      fireEvent.click(screen.getByRole('button', { name: 'Reconnect for Full Access' }));
      const progress = screen.getByText('Contacting code...');
      expect(
        progress.closest(`.${view === 'Edit limits' ? css.ModalStatusBar : css.ModalBody}`)
      ).not.toBeNull();
      expect(access.updateLimits).not.toHaveBeenCalled();
      expect(mocks.pairAgentOnThisMac).toHaveBeenCalledExactlyOnceWith(
        mocks.mx,
        {
          agentUserId: controller.user_id,
          agentName: 'code',
          mode: 'full',
          ...(view === 'Edit limits'
            ? {
                limits: {
                  allowedAppIds: ['primary-screen', 'com.apple.Safari'],
                  fileRoots: ['/Users/alice/Notes'],
                  shellEnabled: true,
                  shellAutoApproveUntilRevoked: true,
                },
              }
            : {}),
        },
        expect.any(Function),
        expect.any(Function),
        expect.any(AbortSignal)
      );

      if (view === 'Manage') {
        // The helper can publish the new pairing ID before Full Access is granted.
        vi.mocked(access.status).mockResolvedValueOnce({
          ok: true,
          value: makeSnapshot({
            controllers: [controller],
            accessibility: 'granted',
            screenRecording: 'granted',
          }),
        });
        await act(async () => {
          mocks.shellListeners.forEach((listener) => listener({ type: 'desktop-access-status' }));
        });
        expect(screen.getByText('Restricted access active on this Mac.')).toBeTruthy();
        expect(
          screen.getByRole<HTMLButtonElement>('button', { name: 'Reconnect for Full Access' })
            .disabled
        ).toBe(true);
      }

      completePairing(
        makeSnapshot({
          controllers: [controller],
          accessibility: 'granted',
          screenRecording: 'granted',
          consent: { 'ctrl:code': { mode: 'full', grantedAt: 2000 } },
        })
      );
      expect(await screen.findByText('Full Access active')).toBeTruthy();
      expect(screen.queryByText('Contacting code...')).toBeNull();
    }
  );

  it('in browser mode with a registered Mac sends relay and shows the 6-digit SAS code', async () => {
    mocks.bridge = undefined;
    mocks.macDevices = [{ device_id: 'MAC1', label: "Bas's MacBook Pro", updated_at: 1000 }];
    mocks.mx = makeRoomClient([{ userId: '@mindroom_code:example.org', name: 'Code' }]);

    let finishRelay!: () => void;
    mocks.relayPairToMac.mockImplementation(
      async (
        _mx: MatrixClient,
        _mac: MacDeviceEntry,
        _agentUserId: string,
        _agentName: string,
        onState?: (state: RelayPairState) => void
      ) => {
        onState?.({ phase: 'awaiting_mac', sasCode: '482913' });
        await new Promise<void>((resolve) => {
          finishRelay = resolve;
        });
        onState?.({ phase: 'paired' });
        return { deviceId: 'HELPER1', deviceEd25519: 'ED1' };
      }
    );

    const store = createStore();
    store.set(desktopAccessModalAtom, { roomId: '!room:example.org' });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    const sendBtn = await screen.findByRole('button', { name: "Send to Bas's MacBook Pro" });
    fireEvent.click(sendBtn);

    expect(await screen.findByText('482913')).toBeTruthy();
    expect(screen.getByTestId('desktop-access-agent-id').textContent).toBe(
      '@mindroom_code:example.org'
    );
    expect(
      screen.getByText("Confirm this code on Bas's MacBook Pro to approve access.")
    ).toBeTruthy();

    await act(async () => {
      finishRelay();
    });

    expect(await screen.findByText("Code is now paired with Bas's MacBook Pro.")).toBeTruthy();
  });

  it('in browser mode with no registered Mac renders Download MindRoom Chat for Mac and Homebrew command', async () => {
    mocks.bridge = undefined;
    mocks.macDevices = [];
    mocks.downloadUrl =
      'https://github.com/mindroom-ai/mindroom-chat/releases/download/v1/MindRoom-Chat.dmg';
    mocks.mx = makeRoomClient([{ userId: '@mindroom_code:example.org', name: 'Code' }]);

    const store = createStore();
    store.set(desktopAccessModalAtom, { roomId: '!room:example.org' });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    const downloadLink = await screen.findByRole('link', {
      name: 'Download MindRoom Chat for Mac',
    });
    expect(downloadLink.getAttribute('href')).toBe(mocks.downloadUrl);
    expect(downloadLink.style.textDecoration).toBe('none');
    expect(screen.getByText(MAC_APP_BREW_COMMAND)).toBeTruthy();
  });

  it('matches paired controllers strictly on exact Matrix user ID and requester ID without falling back to agent name', () => {
    const snapshot = makeSnapshot({
      controllers: [
        {
          controller_key: 'ctrl:server-a',
          user_id: '@mindroom_assistant:server-a.test',
          device_id: 'DEV_A',
          ed25519: 'KEY_A',
          allowed_requester_ids: ['@alice:server-a.test'],
          allowed_agent_names: ['assistant'],
        },
      ],
    });

    // Different homeserver sharing the same agent name "assistant" must NOT match.
    expect(
      findPairedController(snapshot, '@mindroom_assistant:server-b.test', '@alice:server-a.test')
    ).toBeUndefined();

    // Same agent user ID but different requester must NOT match.
    expect(
      findPairedController(snapshot, '@mindroom_assistant:server-a.test', '@bob:server-a.test')
    ).toBeUndefined();

    // Exact agent user ID + allowed requester ID matches cleanly.
    expect(
      findPairedController(snapshot, '@mindroom_assistant:server-a.test', '@alice:server-a.test')
        ?.controller_key
    ).toBe('ctrl:server-a');
  });

  it('prefers Full Access, then a modern pairing, over an older pairing for the same agent and requester', () => {
    const legacy = {
      controller_key: 'ctrl:legacy',
      pairing_id: null,
      user_id: '@mindroom_code:example.org',
      device_id: 'DEV1',
      ed25519: 'KEY1',
      allowed_requester_ids: ['@alice:example.org'],
      allowed_agent_names: ['code'],
    };
    const modern = {
      ...legacy,
      controller_key: 'ctrl:modern',
      pairing_id: 'pair-2',
      device_id: 'DEV2',
    };
    const full = {
      ...modern,
      controller_key: 'ctrl:full',
      pairing_id: 'pair-3',
      device_id: 'DEV3',
    };
    const match = (snapshot: ScopedDesktopAccess) =>
      findPairedController(snapshot, legacy.user_id, '@alice:example.org')?.controller_key;
    const controllers = [legacy, modern, full];
    expect(match(makeSnapshot({ controllers: [legacy] }))).toBe(legacy.controller_key);
    expect(match(makeSnapshot({ controllers }))).toBe(modern.controller_key);
    expect(
      match(
        makeSnapshot({
          controllers,
          consent: { [full.controller_key]: { mode: 'full', grantedAt: 2000 } },
        })
      )
    ).toBe(full.controller_key);
  });

  it('keeps Full screen off when reopening a shell-only config and drops GUI control to Observe only when turning Full screen off with no apps', async () => {
    const shellOnly = makeSnapshot({
      allowedAppIds: [],
      fileRoots: [],
      shellEnabled: true,
      controllers: [
        {
          controller_key: 'ctrl:code',
          user_id: '@mindroom_code:example.org',
          device_id: 'DEV1',
          ed25519: 'KEY1',
          allowed_requester_ids: ['@alice:example.org'],
          allowed_agent_names: ['code'],
        },
      ],
    });
    const access = makeDesktopAccessMock(shellOnly);
    vi.mocked(access.updateLimits).mockResolvedValueOnce({ ok: true, value: shellOnly });
    mocks.mx = makeRoomClient([]);

    const store = createStore();
    store.set(desktopAccessModalAtom, {
      agentUserId: '@mindroom_code:example.org',
      agentName: 'code',
    });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    fireEvent.click(await screen.findByRole('button', { name: 'Edit limits...' }));
    const perAgentSection = await screen.findByTestId('limits-per-agent-section');
    const sharedSection = screen.getByTestId('limits-shared-section');

    const fullScreenSwitch = within(sharedSection).getByRole('switch', {
      name: 'Full screen (primary-screen)',
    });
    expect(fullScreenSwitch.getAttribute('aria-checked')).toBe('false');

    // Selecting Full Access turns Full screen on; turning Full screen back off with no apps drops GUI control to Observe only.
    fireEvent.click(
      within(perAgentSection).getByRole('radio', { name: 'Full Access until revoked' })
    );
    expect(fullScreenSwitch.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(fullScreenSwitch);
    expect(fullScreenSwitch.getAttribute('aria-checked')).toBe('false');
    expect(
      within(perAgentSection)
        .getByRole('radio', { name: 'Observe only' })
        .getAttribute('aria-checked')
    ).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Save limits' }));
    await waitFor(() => {
      expect(access.updateLimits).toHaveBeenCalledWith(
        {
          controllerKey: 'ctrl:code',
          agentName: 'code',
          mode: 'restricted',
          allowedAppIds: [],
          fileRoots: [],
          shellEnabled: true,
          shellAutoApproveUntilRevoked: true,
        },
        ACCOUNT_KEY
      );
    });
  });

  it('keeps shell-only initial GUI choice as Observe only even when controller has Full Access consent and preserves allowedAppIds=[] on immediate save', async () => {
    const shellOnlyWithFullConsent = makeSnapshot({
      allowedAppIds: [],
      fileRoots: [],
      shellEnabled: true,
      controllers: [
        {
          controller_key: 'ctrl:code',
          user_id: '@mindroom_code:example.org',
          device_id: 'DEV1',
          ed25519: 'KEY1',
          allowed_requester_ids: ['@alice:example.org'],
          allowed_agent_names: ['code'],
        },
      ],
      consent: { 'ctrl:code': { mode: 'full', grantedAt: 1000, agentName: 'code' } },
    });
    const access = makeDesktopAccessMock(shellOnlyWithFullConsent);
    vi.mocked(access.updateLimits).mockResolvedValueOnce({
      ok: true,
      value: shellOnlyWithFullConsent,
    });
    mocks.mx = makeRoomClient([]);

    const store = createStore();
    store.set(desktopAccessModalAtom, {
      agentUserId: '@mindroom_code:example.org',
      agentName: 'code',
    });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    fireEvent.click(await screen.findByRole('button', { name: 'Edit limits...' }));
    const perAgentSection = await screen.findByTestId('limits-per-agent-section');
    const sharedSection = screen.getByTestId('limits-shared-section');

    expect(
      within(perAgentSection)
        .getByRole('radio', { name: 'Observe only' })
        .getAttribute('aria-checked')
    ).toBe('true');
    expect(
      within(sharedSection)
        .getByRole('switch', { name: 'Full screen (primary-screen)' })
        .getAttribute('aria-checked')
    ).toBe('false');

    fireEvent.click(screen.getByRole('button', { name: 'Save limits' }));
    await waitFor(() => {
      expect(access.updateLimits).toHaveBeenCalledWith(
        {
          controllerKey: 'ctrl:code',
          agentName: 'code',
          mode: 'restricted',
          allowedAppIds: [],
          fileRoots: [],
          shellEnabled: true,
          shellAutoApproveUntilRevoked: true,
        },
        ACCOUNT_KEY
      );
    });
  });

  it('passes stored controller allowed_agent_names[0] when disconnecting a namespaced agent', async () => {
    const paired = makeSnapshot({
      controllers: [
        {
          controller_key: 'ctrl:writer',
          user_id: '@mindroom_writer_ab12:example.org',
          device_id: 'DEV1',
          ed25519: 'KEY1',
          allowed_requester_ids: ['@alice:example.org'],
          allowed_agent_names: ['writer'],
        },
      ],
    });
    makeDesktopAccessMock(paired);
    mocks.disconnectAgentFromThisMac.mockResolvedValueOnce(makeSnapshot());
    mocks.mx = makeRoomClient([]);

    const store = createStore();
    store.set(desktopAccessModalAtom, {
      agentUserId: '@mindroom_writer_ab12:example.org',
      agentName: 'writer_ab12',
    });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }));
    await waitFor(() => {
      expect(mocks.disconnectAgentFromThisMac).toHaveBeenCalledWith(
        mocks.mx,
        'ctrl:writer',
        '@mindroom_writer_ab12:example.org',
        'writer'
      );
    });
  });

  it('excludes a namespaced router with a sibling agent and opens directly on the clean rawDisplayName', async () => {
    const initial = makeSnapshot({
      accessibility: 'granted',
      screenRecording: 'granted',
      userId: '@alice:matrix.localhost',
    });
    const paired = makeSnapshot({
      userId: '@alice:matrix.localhost',
      accessibility: 'granted',
      screenRecording: 'granted',
      controllers: [
        {
          controller_key: 'ctrl:helper',
          user_id: '@mindroom_helper_t528831bc:matrix.localhost',
          device_id: 'DEV1',
          ed25519: 'KEY1',
          allowed_requester_ids: ['@alice:matrix.localhost'],
          allowed_agent_names: ['helper_t528831bc'],
        },
      ],
      consent: {
        'ctrl:helper': { mode: 'full', grantedAt: 1000, agentName: 'helper_t528831bc' },
      },
    });
    makeDesktopAccessMock(initial);
    mocks.pairAgentOnThisMac.mockResolvedValueOnce(paired);
    mocks.mx = makeRoomClient(
      [
        { userId: '@alice:matrix.localhost', name: 'Alice', rawDisplayName: 'Alice' },
        {
          userId: '@mindroom_helper_t528831bc:matrix.localhost',
          name: 'Helper (@mindroom_helper_t528831bc:matrix.localhost)',
          rawDisplayName: 'Helper',
        },
        {
          userId: '@mindroom_router_t528831bc:matrix.localhost',
          name: 'Router',
          rawDisplayName: 'Router',
        },
      ],
      { viewerUserId: '@alice:matrix.localhost', roomId: '!room:matrix.localhost' }
    );

    const store = createStore();
    store.set(desktopAccessModalAtom, { roomId: '!room:matrix.localhost' });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    expect(await screen.findByText('Allow Helper full access to this Mac?')).toBeTruthy();
    expect(screen.queryByText(/router/i)).toBeNull();
    expect(
      screen.getByText(
        'Helper can see your screen, control every app, and run shell commands as your macOS user without asking, including after restart. Stop anytime from the menu bar.'
      )
    ).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Allow Full Access' }));

    await waitFor(() => {
      expect(mocks.pairAgentOnThisMac).toHaveBeenCalledWith(
        mocks.mx,
        {
          agentUserId: '@mindroom_helper_t528831bc:matrix.localhost',
          agentName: 'helper_t528831bc',
          mode: 'full',
        },
        expect.any(Function),
        expect.any(Function),
        expect.any(AbortSignal)
      );
    });

    // Post-pair view with gui_permissions_ready renders a single Full Access active banner (no duplicate pill).
    expect(await screen.findByText('Helper on this Mac')).toBeTruthy();
    expect(screen.getAllByText('Full Access active')).toHaveLength(1);
  });

  it('resolves clean displayName from room members when opened with preselected agentUserId and roomId', async () => {
    makeDesktopAccessMock(makeSnapshot());
    mocks.mx = makeRoomClient(
      [
        {
          userId: '@mindroom_helper_t528831bc:matrix.localhost',
          name: 'Helper (@mindroom_helper_t528831bc:matrix.localhost)',
          rawDisplayName: 'Helper',
        },
        {
          userId: '@mindroom_router_t528831bc:matrix.localhost',
          name: 'Router',
          rawDisplayName: 'Router',
        },
      ],
      { viewerUserId: '@alice:matrix.localhost', roomId: '!room:matrix.localhost' }
    );

    const store = createStore();
    store.set(desktopAccessModalAtom, {
      roomId: '!room:matrix.localhost',
      agentUserId: '@mindroom_helper_t528831bc:matrix.localhost',
      agentName: 'helper_t528831bc',
    });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    expect(await screen.findByText('Allow Helper full access to this Mac?')).toBeTruthy();
  });

  it('keeps a standalone mindroom_router_<ns> agent and falls back to agentName when display names equal userId', () => {
    const resolved = resolveRoomAgents(
      [
        {
          userId: '@mindroom_router_foo1:example.org',
          name: '@mindroom_router_foo1:example.org',
          rawDisplayName: '@mindroom_router_foo1:example.org',
          membership: 'join',
        },
        {
          userId: '@mindroom_code:example.org',
          name: 'Code',
          rawDisplayName: '   ',
          membership: 'join',
        },
      ],
      '@alice:example.org'
    );

    expect(resolved).toEqual([
      { userId: '@mindroom_code:example.org', agentName: 'code', displayName: 'Code' },
      {
        userId: '@mindroom_router_foo1:example.org',
        agentName: 'router_foo1',
        displayName: 'router_foo1',
      },
    ]);
  });

  it('hides app checkboxes in Full Access and restores the selection for timed control', async () => {
    makeDesktopAccessMock(makeSnapshot());
    renderWithStore(
      <ChooseLimitsForm
        agentName="Helper"
        agentUserId="@mindroom_helper:example.org"
        snapshot={null}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />
    );

    const apps = within(screen.getByTestId('limits-shared-section'));
    fireEvent.click(await apps.findByRole('checkbox', { name: 'Safari' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Full Access until revoked' }));

    const note =
      'Full Access includes every app on this Mac, except MindRoom and protected macOS apps such as Passwords and Keychain Access.';
    expect(apps.getByText('Allowed Mac apps')).toBeTruthy();
    expect(apps.getByText(note)).toBeTruthy();
    expect(apps.queryAllByRole('checkbox')).toHaveLength(0);

    fireEvent.click(screen.getByRole('radio', { name: 'Allow control for 1 hour' }));
    expect(apps.queryByText(note)).toBeNull();
    expect(apps.getByRole('checkbox', { name: 'Safari' })).toHaveProperty('checked', true);
  });

  it('renders Edit limits with a separate scrollable body, pinned footer, plain label app rows, and status bar errors', async () => {
    const paired = makeSnapshot({
      controllers: [
        {
          controller_key: 'ctrl:code',
          user_id: '@mindroom_code:example.org',
          device_id: 'DEV1',
          ed25519: 'KEY1',
          allowed_requester_ids: ['@alice:example.org'],
          allowed_agent_names: ['code'],
        },
      ],
    });
    const access = makeDesktopAccessMock(paired);
    vi.mocked(access.updateLimits).mockResolvedValueOnce({
      ok: false,
      code: 'helper_error',
      message: 'Helper rejected limits',
    });
    mocks.mx = makeRoomClient([]);

    const store = createStore();
    store.set(desktopAccessModalAtom, {
      agentUserId: '@mindroom_code:example.org',
      agentName: 'code',
    });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    fireEvent.click(await screen.findByRole('button', { name: 'Edit limits...' }));
    const perAgentSection = await screen.findByTestId('limits-per-agent-section');
    const sharedSection = screen.getByTestId('limits-shared-section');
    const safariCheckbox = await within(sharedSection).findByRole<HTMLInputElement>('checkbox', {
      name: 'Safari',
    });

    const dialog = screen.getByRole('dialog');
    expect(dialog.classList.contains(css.ModalDialogLimits)).toBe(true);

    const bodies = Array.from(dialog.getElementsByClassName(css.ModalBody));
    const footers = Array.from(dialog.getElementsByClassName(css.ModalFooter));
    expect(bodies).toHaveLength(1);
    expect(footers).toHaveLength(1);

    const body = bodies[0] as HTMLElement;
    const footer = footers[0] as HTMLElement;
    expect(body.contains(perAgentSection)).toBe(true);
    expect(body.contains(sharedSection)).toBe(true);
    expect(body.contains(footer)).toBe(false);
    expect(within(body).queryByRole('button', { name: 'Cancel' })).toBeNull();
    expect(within(body).queryByRole('button', { name: 'Save limits' })).toBeNull();
    expect(within(footer).getByRole('button', { name: 'Cancel' })).toBeTruthy();
    expect(within(footer).getByRole('button', { name: 'Save limits' })).toBeTruthy();

    const appRows = Array.from(sharedSection.querySelectorAll('label'));
    expect(appRows.length).toBeGreaterThanOrEqual(2);
    for (const row of appRows) {
      expect(row.classList.contains(css.ChecklistRow)).toBe(true);
    }

    expect(safariCheckbox.checked).toBe(false);
    fireEvent.click(within(sharedSection).getByText('Safari'));
    expect(safariCheckbox.checked).toBe(true);
    fireEvent.click(within(sharedSection).getByText('com.apple.Safari'));
    expect(safariCheckbox.checked).toBe(false);

    fireEvent.click(within(footer).getByRole('button', { name: 'Save limits' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('Helper rejected limits');
    expect(alert.classList.contains(css.StatusBanner)).toBe(true);
    expect(alert.classList.contains(css.StatusBannerTone.critical)).toBe(true);
    const statusBars = Array.from(dialog.getElementsByClassName(css.ModalStatusBar));
    expect(statusBars).toHaveLength(1);
    expect(statusBars[0]?.contains(alert)).toBe(true);
    expect(body.contains(alert)).toBe(false);
  });

  it('shows the account browser setting in Edit limits and opens its settings without saving', async () => {
    const controller: DesktopAccessControllerConfig = {
      controller_key: 'ctrl:code',
      user_id: '@mindroom_code:example.org',
      device_id: 'DEV1',
      ed25519: 'KEY1',
      allowed_requester_ids: ['@alice:example.org'],
      allowed_agent_names: ['code'],
    };
    const access = makeDesktopAccessMock(
      makeSnapshot({ controllers: [controller], browserConfigured: false })
    );
    mocks.mx = makeRoomClient([]);
    const store = createStore();
    store.set(desktopAccessModalAtom, { agentUserId: controller.user_id, agentName: 'code' });
    renderWithStore(<DesktopAccessModalRenderer />, store);

    fireEvent.click(await screen.findByRole('button', { name: 'Edit limits...' }));
    expect(screen.getByText('Browser Control')).toBeTruthy();
    expect(screen.getByText('Off for this account')).toBeTruthy();

    vi.mocked(access.status).mockResolvedValue({
      ok: true,
      value: makeSnapshot({ controllers: [controller], browserConfigured: true }),
    });
    act(() => {
      mocks.shellListeners.forEach((listener) => listener({ type: 'desktop-access-status' }));
    });
    expect(await screen.findByText('On for this account')).toBeTruthy();

    const openSettings = screen.getByRole('button', {
      name: 'Open Settings',
      description: 'Opening Settings closes this dialog without saving limits.',
    });
    fireEvent.click(screen.getByRole('radio', { name: 'Allow control for 15 min' }));
    fireEvent.click(openSettings);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(store.get(settingsModalAtom)).toMatchObject({
      initialPage: 'thisMac',
      initialSetting: 'thisMacBrowserControl',
    });
    expect(access.updateLimits).not.toHaveBeenCalled();
    expect(access.setBrowserConfig).not.toHaveBeenCalled();
  });
});

describe('DesktopAccessModal ownership', () => {
  const agentUserId = '@mindroom_code_ab12cd34:mindroom.chat';
  const viewerUserId = '@alice:mindroom.chat';
  const room = { roomId: '!room:example.org' };
  const open = (members = [{ userId: agentUserId, name: 'Code' }]) => {
    mocks.mx = makeRoomClient(members, { viewerUserId });
    const store = createStore();
    store.set(desktopAccessModalAtom, room);
    renderWithStore(<DesktopAccessModalRenderer />, store);
    return store;
  };

  const hostedMembers = [
    { userId: '@studio.agent:example.org', name: 'Studio', membership: 'join' },
    { userId: '@search.agent:example.org', name: 'Search', membership: 'join' },
  ] as const;
  const [studio, search] = hostedMembers;
  const ownedHosted = (...members: (typeof hostedMembers)[number][]) =>
    Response.json({
      owned_agents: members.map(({ userId, name }) => ({
        user_id: userId,
        agent_name: name.toLowerCase(),
      })),
    });
  const openHosted = (respond: () => Response | Promise<Response>) => {
    provision.mockImplementation(async (url) =>
      String(url).endsWith('/owned-agents') ? respond() : new Response(null, { status: 404 })
    );
    const mx = makeRoomClient([...hostedMembers], { viewerUserId: '@viewer:example.org' });
    renderWithStore(
      <DesktopAccessModal mx={mx} members={hostedMembers} runUia={vi.fn()} onClose={vi.fn()} />
    );
  };

  const refreshCases = [
    ['limits editor', 'unchanged'],
    ['browser pairing', 'second owned agent'],
    ['browser pairing', 'HTTP 503'],
  ] as const;

  it.each(refreshCases)(
    'keeps the %s mounted through an ownership refresh (%s)',
    async (flow, refreshResult) => {
      vi.useFakeTimers();
      let hostedListing = () => Promise.resolve(ownedHosted(studio));
      let relaySignal: AbortSignal | undefined;
      let finishRelay!: () => void;
      if (flow === 'limits editor') {
        makeDesktopAccessMock(makeSnapshot());
      } else {
        mocks.macDevices = [{ device_id: 'MAC1', label: 'Test Mac', updated_at: 1000 }];
        mocks.relayPairToMac.mockImplementation(
          async (
            _mx: MatrixClient,
            _mac: MacDeviceEntry,
            _id: string,
            _name: string,
            onState: (state: RelayPairState) => void,
            signal: AbortSignal
          ) => {
            relaySignal = signal;
            onState({ phase: 'awaiting_mac', sasCode: '123456' });
            await new Promise<void>((resolve) => {
              finishRelay = resolve;
              signal.addEventListener('abort', () => resolve(), { once: true });
            });
            if (!signal.aborted) onState({ phase: 'paired' });
          }
        );
      }
      openHosted(() => hostedListing());
      await act(() => vi.advanceTimersByTimeAsync(0));

      let assertActive: () => void;
      if (flow === 'limits editor') {
        fireEvent.click(screen.getByRole('button', { name: 'Choose limits...' }));
        const draft = screen.getByRole('radio', { name: 'Allow control for 15 min' });
        fireEvent.click(draft);
        assertActive = () => {
          expect(draft.isConnected).toBe(true);
          expect(draft.getAttribute('aria-checked')).toBe('true');
        };
      } else {
        fireEvent.click(screen.getByRole('button', { name: 'Send to Test Mac' }));
        const code = screen.getByText('123456');
        assertActive = () => {
          expect(code.isConnected).toBe(true);
          expect(relaySignal?.aborted).toBe(false);
        };
      }

      let finishRefresh!: (response: Response) => void;
      const refresh = new Promise<Response>((resolve) => {
        finishRefresh = resolve;
      });
      hostedListing = () => refresh;
      await act(() => vi.advanceTimersByTimeAsync(300_000));
      expect(provision).toHaveBeenCalledTimes(4);
      assertActive();
      await act(async () => {
        finishRefresh(
          refreshResult === 'HTTP 503'
            ? new Response(null, { status: 503 })
            : refreshResult === 'second owned agent'
              ? ownedHosted(studio, search)
              : ownedHosted(studio)
        );
      });
      assertActive();
      if (flow === 'browser pairing') {
        expect(screen.getByTestId('desktop-access-agent-id').textContent).toBe(studio.userId);
        await act(async () => finishRelay());
        expect(screen.getByText('Studio is now paired with Test Mac.')).toBeTruthy();
      }
    }
  );

  it('keeps a hosted limits draft but blocks saving until ownership recovers from a 503', async () => {
    vi.useFakeTimers();
    makeDesktopAccessMock(makeSnapshot());
    mocks.pairAgentOnThisMac.mockResolvedValue(makeSnapshot());
    let hostedListing = () => ownedHosted(studio);
    openHosted(() => hostedListing());
    await act(() => vi.advanceTimersByTimeAsync(0));
    fireEvent.click(screen.getByRole('button', { name: 'Choose limits...' }));
    const draft = screen.getByRole('radio', { name: 'Allow control for 15 min' });
    const save = screen.getByRole('button', { name: 'Allow with limits' });
    fireEvent.click(draft);

    hostedListing = () => new Response(null, { status: 503 });
    await act(() => vi.advanceTimersByTimeAsync(300_000));
    expect(screen.getByRole('alert').textContent).toBe('Could not verify agent ownership.');
    expect(draft.isConnected).toBe(true);
    expect(draft.getAttribute('aria-checked')).toBe('true');
    expect(save).toHaveProperty('disabled', true);
    fireEvent.click(save);
    expect(mocks.pairAgentOnThisMac).not.toHaveBeenCalled();

    hostedListing = () => ownedHosted(studio);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(save).toHaveProperty('disabled', true);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(draft.isConnected).toBe(true);
    expect(draft.getAttribute('aria-checked')).toBe('true');
    expect(save).toHaveProperty('disabled', false);

    await act(async () => fireEvent.click(save));
    expect(mocks.pairAgentOnThisMac).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({
        agentUserId: studio.userId,
        mode: 'restricted',
        limits: expect.objectContaining({ controlDurationSeconds: 900 }),
      }),
      expect.any(Function),
      expect.any(Function),
      expect.any(AbortSignal)
    );
  });

  it('discards an ineligible agent’s limits draft instead of applying it to the remaining agent', async () => {
    vi.useFakeTimers();
    makeDesktopAccessMock(makeSnapshot());
    let hostedListing = () => ownedHosted(studio, search);
    openHosted(() => hostedListing());
    await act(() => vi.advanceTimersByTimeAsync(0));

    fireEvent.click(screen.getByRole('button', { name: /Studio/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Choose limits...' }));
    const control = () => screen.getByRole('radio', { name: 'Allow control for 15 min' });
    fireEvent.click(control());
    expect(control().getAttribute('aria-checked')).toBe('true');

    hostedListing = () => ownedHosted(search);
    await act(() => vi.advanceTimersByTimeAsync(300_000));
    expect(screen.queryByRole('button', { name: 'Allow with limits' })).toBeNull();
    expect(mocks.pairAgentOnThisMac).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Search/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Choose limits...' }));
    expect(screen.getByTestId('desktop-access-agent-id').textContent).toBe(search.userId);
    expect(control().getAttribute('aria-checked')).toBe('false');
  });

  it('opens consent directly for the only owned agent in a mixed room', async () => {
    makeDesktopAccessMock(makeSnapshot());
    listing = () => Response.json({ connections: [{ namespace: 'ab12cd34' }] });
    const other = '@mindroom_code_ef12cd34:mindroom.chat';
    open([
      { userId: other, name: 'Code' },
      { userId: agentUserId, name: 'Code' },
    ]);
    expect(await screen.findByText('Allow Code full access to this Mac?')).toBeTruthy();
    expect(screen.getByTestId('desktop-access-agent-id').textContent).toBe(agentUserId);
    expect(screen.queryByText(other)).toBeNull();
    expect(
      screen.queryByText('Choose which agent in this room should connect to this Mac.')
    ).toBeNull();
  });

  it('shows a verified custom-localpart agent in the picker and pairs with its authoritative name', async () => {
    makeDesktopAccessMock(makeSnapshot());
    mocks.pairAgentOnThisMac.mockResolvedValue(makeSnapshot());
    const custom = '@z.alice.studio:example.org';
    mocks.mx = makeRoomClient([
      { userId: custom, name: 'Studio' },
      { userId: '@mindroom_code_ab12cd34:example.org', name: 'Code' },
      { userId: '@unowned:example.org', name: 'Unowned' },
    ]);
    listing = () => Response.json({ connections: [{ namespace: 'ab12cd34' }] });
    provision.mockImplementation(async (url) =>
      String(url).endsWith('/owned-agents')
        ? Response.json({ owned_agents: [{ user_id: custom, agent_name: 'studio' }] })
        : listing()
    );
    const store = createStore();
    store.set(desktopAccessModalAtom, room);
    renderWithStore(<DesktopAccessModalRenderer />, store);

    fireEvent.click(await screen.findByRole('button', { name: /Studio/ }));
    expect(screen.queryByText('Unowned')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Allow Full Access' }));
    await waitFor(() =>
      expect(mocks.pairAgentOnThisMac).toHaveBeenCalledWith(
        mocks.mx,
        expect.objectContaining({ agentUserId: custom, agentName: 'studio' }),
        expect.any(Function),
        expect.any(Function),
        expect.any(AbortSignal)
      )
    );
  });

  it('offers Retry when the hosted probe is temporarily unavailable in a custom-localpart room', async () => {
    const custom = '@z.alice.studio:example.org';
    mocks.mx = makeRoomClient([{ userId: custom, name: 'Studio' }]);
    let hostedResponse = () => new Response(null, { status: 503 });
    provision.mockImplementation(async (url) =>
      String(url).endsWith('/owned-agents') ? hostedResponse() : listing()
    );
    const store = createStore();
    store.set(desktopAccessModalAtom, room);
    renderWithStore(<DesktopAccessModalRenderer />, store);

    const retry = await screen.findByRole('button', { name: 'Try again' });
    hostedResponse = () =>
      Response.json({ owned_agents: [{ user_id: custom, agent_name: 'studio' }] });
    fireEvent.click(retry);
    expect(await screen.findByText('Give Studio access to your Mac')).toBeTruthy();
  });

  it('reopens from the five-minute cache without loading, but refreshes on Allow', async () => {
    const start = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    const access = makeDesktopAccessMock(makeSnapshot());
    const { pairAgentOnThisMac } = await vi.importActual<
      typeof import('./desktopAccessController')
    >('./desktopAccessController');
    mocks.pairAgentOnThisMac.mockImplementationOnce(pairAgentOnThisMac);
    listing = () => Response.json({ connections: [{ namespace: 'ab12cd34' }] });
    const store = open();
    await screen.findByRole('button', { name: 'Allow Full Access' });
    expect(provision).toHaveBeenCalledTimes(1);
    act(() => store.set(desktopAccessModalAtom, null));

    now.mockReturnValue(start + 60_000);
    listing = () => Response.json({ connections: [] });
    act(() => store.set(desktopAccessModalAtom, room));
    const allow = screen.getByRole('button', { name: 'Allow Full Access' });
    expect(screen.queryByText('Verifying agent ownership...')).toBeNull();
    expect(provision).toHaveBeenCalledTimes(1);

    fireEvent.click(allow);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(provision).toHaveBeenCalledTimes(2);
    expect(provision.mock.calls.map(([url]) => String(url))).toEqual(
      Array<string>(2).fill('https://matrix.example.org/v1/local-mindroom/connections')
    );
    expect(access.beginSetup).not.toHaveBeenCalled();
  });

  it('blocks an unowned agent, fails closed during outages, and can retry', async () => {
    makeDesktopAccessMock(makeSnapshot());
    listing = () => new Response(null, { status: 503 });
    open();
    expect(screen.getByText('Verifying agent ownership...')).toBeTruthy();
    expect(await screen.findByText('Could not verify agent ownership.')).toBeTruthy();
    listing = () => Response.json({ connections: [{ namespace: 'other' }] });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(
      await screen.findByText(
        'This agent does not belong to your account or a linked Local MindRoom installation.'
      )
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Allow Full Access' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Choose limits...' })).toBeNull();
  });

  it('offers a retry above the paired-only list when verification fails', async () => {
    makeDesktopAccessMock(
      makeSnapshot({
        userId: viewerUserId,
        controllers: [
          {
            controller_key: 'ctrl:code',
            user_id: agentUserId,
            device_id: 'DEV1',
            ed25519: 'KEY1',
            allowed_requester_ids: [viewerUserId],
            allowed_agent_names: ['code'],
          },
        ],
      })
    );
    listing = () => new Response(null, { status: 503 });
    const other = '@mindroom_code_ef12cd34:mindroom.chat';
    mocks.mx = makeRoomClient(
      [
        { userId: agentUserId, name: 'Code' },
        { userId: other, name: 'Code' },
      ],
      { viewerUserId }
    );
    const store = createStore();
    store.set(desktopAccessModalAtom, { roomId: '!room:example.org' });
    renderWithStore(<DesktopAccessModalRenderer />, store);
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Could not verify agent ownership.'
    );
    const paired = screen.getByRole('button', { name: new RegExp(agentUserId) });
    const retry = screen.getByRole('button', { name: 'Try again' });
    expect(retry.compareDocumentPosition(paired) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText(other)).toBeNull();
    listing = () =>
      Response.json({ connections: [{ namespace: 'ab12cd34' }, { namespace: 'ef12cd34' }] });
    fireEvent.click(retry);
    expect(await screen.findByText(other)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each(['revoked', 'outage', 'unavailable helper'])(
    'preserves Disconnect but blocks changes after %s',
    async (problem) => {
      const controller = {
        controller_key: 'ctrl:code',
        pairing_id: problem === 'outage' ? null : 'pair-code',
        user_id: agentUserId,
        device_id: 'DEV1',
        ed25519: 'KEY1',
        allowed_requester_ids: [viewerUserId],
        allowed_agent_names: ['code'],
      };
      const snapshot = makeSnapshot({ controllers: [controller], userId: viewerUserId });
      const access = makeDesktopAccessMock(snapshot);
      mocks.disconnectAgentFromThisMac.mockResolvedValueOnce(makeSnapshot());
      listing = () =>
        Response.json({ connections: [{ namespace: 'ab12cd34', client_name: 'Studio Mac' }] });
      open();
      expect(await screen.findByText('Local MindRoom: Studio Mac')).toBeTruthy();
      expect(screen.getByTestId('desktop-access-agent-id').textContent).toBe(agentUserId);
      const fullAccessAction =
        problem === 'outage' ? 'Reconnect for Full Access' : 'Switch to Full Access';
      expect(screen.getByRole('button', { name: fullAccessAction })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Edit limits...' }));
      expect(screen.getByRole('button', { name: 'Save limits' })).toBeTruthy();
      let warning: string;
      if (problem === 'unavailable helper') {
        warning = 'The helper is unavailable.';
        vi.mocked(access.status).mockResolvedValue({
          ok: true,
          value: { ...snapshot, availability: 'helper_missing', helperError: warning },
        });
        act(() =>
          mocks.shellListeners.forEach((listener) => listener({ type: 'desktop-access-status' }))
        );
      } else {
        warning =
          problem === 'outage'
            ? 'Could not verify agent ownership.'
            : 'This agent does not belong to your account or a linked Local MindRoom installation.';
        listing = () =>
          problem === 'outage'
            ? new Response(null, { status: 503 })
            : Response.json({ connections: [{ namespace: 'ab12cd34', revoked_at: '2026-11-01' }] });
        act(() => notifyLocalMindroomConnectionsChanged(viewerUserId));
      }
      expect(await screen.findByText(warning)).toBeTruthy();
      if (problem === 'outage') {
        const retry = screen.getByRole('button', { name: 'Try again' });
        const requestsBeforeRetry = provision.mock.calls.length;
        fireEvent.click(retry);
        await waitFor(() =>
          expect(provision.mock.calls.length).toBeGreaterThan(requestsBeforeRetry)
        );
        expect(await screen.findByText(warning)).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Save limits' })).toHaveProperty(
          'disabled',
          true
        );
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      }
      expect(screen.queryByRole('button', { name: 'Save limits' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Edit limits...' })).toBeNull();
      expect(screen.queryByRole('button', { name: fullAccessAction })).toBeNull();
      expect(screen.getByRole('button', { name: 'Done' })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
      await waitFor(() =>
        expect(mocks.disconnectAgentFromThisMac).toHaveBeenCalledWith(
          mocks.mx,
          controller.controller_key,
          agentUserId,
          'code'
        )
      );
      expect(access.updateLimits).not.toHaveBeenCalled();
    }
  );
});

describe('IncomingPairInviteModal', () => {
  const sampleIncoming: IncomingPairInvite = {
    invite: {
      v: 1,
      nonce: 'n-1',
      agent_name: 'code',
      agent_user_id: '@mindroom_code:example.org',
      controller: {
        user_id: '@mindroom_code:example.org',
        device_id: 'AGENTDEV',
        ed25519: 'AGENTKEY',
      },
      homeserver: 'https://matrix.example.org',
      user_id: '@alice:example.org',
      code: 'SECRET-CODE',
      cloudflare_access: false,
      requester_label: 'Chrome on Mac',
      sas_code: '654321',
    },
    senderDeviceId: 'BROWSER1',
    senderEd25519: 'BROWSERKEY',
    receivedAt: 1000,
    installName: 'Studio Mac',
  };
  const expectIdentity = () => {
    expect(screen.getByTestId('desktop-access-agent-id').textContent).toBe(
      sampleIncoming.invite.agent_user_id
    );
    expect(screen.getByText('Device: AGENTDEV')).toBeTruthy();
    expect(screen.getByText('Local MindRoom: Studio Mac')).toBeTruthy();
  };

  it('does not show an invite for the same Matrix ID at another homeserver', () => {
    const access = makeDesktopAccessMock(makeSnapshot());
    mocks.mx = makeRoomClient([]);
    const store = createStore();
    store.set(incomingPairInviteAtom, {
      ...sampleIncoming,
      invite: { ...sampleIncoming.invite, homeserver: 'https://other.example.org' },
    });
    renderWithStore(<IncomingPairInviteModal />, store);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(access.status).not.toHaveBeenCalled();
  });

  it('renders requester, 6-digit SAS code, Full Access disclosure, and handles decline', async () => {
    makeDesktopAccessMock(makeSnapshot());
    mocks.mx = makeRoomClient([]);

    const store = createStore();
    store.set(incomingPairInviteAtom, sampleIncoming);
    renderWithStore(<IncomingPairInviteModal />, store);

    expect(await screen.findByText('Pair code from Chrome on Mac?')).toBeTruthy();
    expect(screen.getByText('654321')).toBeTruthy();
    expectIdentity();
    expect(
      screen.getByText(
        'code can see your screen, control every app, and run shell commands as your macOS user without asking, including after restart. Stop anytime from the menu bar.'
      )
    ).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    await waitFor(() => {
      expect(mocks.declineIncomingPairInvite).toHaveBeenCalledWith(mocks.mx, sampleIncoming);
    });
  });

  it('approves Full Access and renders post-pair permissions row', async () => {
    makeDesktopAccessMock(makeSnapshot());
    mocks.mx = makeRoomClient([]);
    mocks.approveIncomingPairInvite.mockResolvedValueOnce(
      makeSnapshot({ accessibility: 'missing', screenRecording: 'missing' })
    );

    const store = createStore();
    store.set(incomingPairInviteAtom, sampleIncoming);
    renderWithStore(<IncomingPairInviteModal />, store);

    fireEvent.click(await screen.findByRole('button', { name: 'Allow Full Access' }));
    await waitFor(() => {
      expect(mocks.approveIncomingPairInvite).toHaveBeenCalledWith(
        mocks.mx,
        sampleIncoming,
        expect.any(Function),
        'full',
        undefined
      );
    });
    expect(
      await screen.findByText('Shell ready - Waiting for macOS screen & input permissions')
    ).toBeTruthy();
    expectIdentity();
  });

  it('discloses the identity when approval fails', async () => {
    makeDesktopAccessMock(makeSnapshot());
    mocks.mx = makeRoomClient([]);
    mocks.approveIncomingPairInvite.mockRejectedValueOnce(
      new Error('Ownership could not be verified.')
    );
    const store = createStore();
    store.set(incomingPairInviteAtom, sampleIncoming);
    renderWithStore(<IncomingPairInviteModal />, store);
    fireEvent.click(await screen.findByRole('button', { name: 'Allow Full Access' }));
    expect(await screen.findByText('Could not pair code')).toBeTruthy();
    expectIdentity();
  });

  it('renders Choose limits with a separate scrollable body, pinned footer, and plain label app rows', async () => {
    makeDesktopAccessMock(makeSnapshot());
    mocks.mx = makeRoomClient([]);

    const store = createStore();
    store.set(incomingPairInviteAtom, sampleIncoming);
    renderWithStore(<IncomingPairInviteModal />, store);

    fireEvent.click(await screen.findByRole('button', { name: 'Choose limits...' }));
    const perAgentSection = await screen.findByTestId('limits-per-agent-section');
    const sharedSection = screen.getByTestId('limits-shared-section');
    await within(sharedSection).findByRole('checkbox', { name: 'Safari' });
    expectIdentity();
    expect(within(perAgentSection).getByText(sampleIncoming.invite.agent_user_id)).toBeTruthy();

    const dialog = screen.getByRole('dialog');
    expect(dialog.classList.contains(css.ModalDialogLimits)).toBe(true);
    expect(
      within(dialog).getByText('After pairing, manage browser control in Settings → This Mac.')
    ).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Open Settings' })).toBeNull();

    const bodies = Array.from(dialog.getElementsByClassName(css.ModalBody));
    const footers = Array.from(dialog.getElementsByClassName(css.ModalFooter));
    expect(bodies).toHaveLength(1);
    expect(footers).toHaveLength(1);

    const body = bodies[0] as HTMLElement;
    const footer = footers[0] as HTMLElement;
    expect(body.contains(perAgentSection)).toBe(true);
    expect(body.contains(sharedSection)).toBe(true);
    expect(body.contains(footer)).toBe(false);
    expect(within(body).queryByRole('button', { name: 'Cancel' })).toBeNull();
    expect(within(body).queryByRole('button', { name: 'Allow with limits' })).toBeNull();
    expect(within(footer).getByRole('button', { name: 'Cancel' })).toBeTruthy();
    expect(within(footer).getByRole('button', { name: 'Allow with limits' })).toBeTruthy();

    const appRows = Array.from(sharedSection.querySelectorAll('label'));
    expect(appRows.length).toBeGreaterThanOrEqual(2);
    for (const row of appRows) {
      expect(row.classList.contains(css.ChecklistRow)).toBe(true);
    }
  });
});
