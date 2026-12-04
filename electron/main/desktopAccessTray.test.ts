import { afterEach, describe, expect, it, vi } from 'vitest';
import { desktopAccountKey } from '../../src/app/lib/desktopAccountKey';
import type {
  DesktopAccessAccountSnapshot,
  DesktopAccessHelperStatus,
  DesktopAccessSnapshot,
} from '../../src/app/lib/desktopBridge';

const electron = vi.hoisted(() => {
  const tray = {
    setToolTip: vi.fn(),
    setContextMenu: vi.fn(),
    isDestroyed: vi.fn(() => false),
    destroy: vi.fn(),
  };
  return {
    tray,
    Tray: vi.fn(function () {
      return tray;
    }),
    Menu: { buildFromTemplate: vi.fn() },
    nativeImage: { createFromBuffer: vi.fn(() => ({ setTemplateImage: vi.fn() })) },
  };
});
vi.mock('electron', () => electron);

import { createDesktopAccessTray, formatTrayStatusLabel } from './desktopAccessTray';

const permissions = {
  accessibility: 'granted',
  screen_recording: 'granted',
  gui_permissions_ready: true,
} as const;

const makeAccount = (
  name: string,
  state: DesktopAccessHelperStatus['bridge']['state'],
  mode?: 'full' | 'restricted',
  agentName?: string
): DesktopAccessAccountSnapshot => {
  const homeserver = 'https://matrix.example.org';
  const userId = `@${name}:example.org`;
  const controlScope = mode === 'full' ? 'computer' : 'saved_apps';
  const controlAvailable = mode !== undefined && state === 'control';
  return {
    accountKey: desktopAccountKey(homeserver, userId),
    homeserver,
    userId,
    consent:
      mode === 'full'
        ? { controller: { mode, grantedAt: 1, ...(agentName ? { agentName } : {}) } }
        : {},
    status: {
      config: {
        state: 'ready',
        revision: 1,
        enabled: true,
        controllers: [
          {
            controller_key: 'controller',
            user_id: '@agent:example.org',
            device_id: 'AGENT',
            ed25519: 'demo-key',
            allowed_requester_ids: [userId],
            allowed_agent_names: ['Planner', 'Calendar'],
          },
        ],
        allowed_app_ids: ['primary-screen'],
        file_roots: [],
        shell_enabled: mode === 'full',
      },
      pairing: {
        state: 'paired',
        session_state: 'ready',
        homeserver,
        user_id: userId,
        device_id: 'HELPER',
      },

      bridge: { state, active_action: null, last_error: null },
      authority: {
        control_available: controlAvailable,
        lease_remaining_seconds: 0,
        control_scope: controlScope,
        controllers: {
          controller: {
            control_available: controlAvailable,
            lease_remaining_seconds: 0,
            control_scope: controlScope,
          },
        },
      },
      shell: {
        enabled: mode === 'full',
        ready: false,
        pending: null,
        auto_approve_remaining_seconds: 0,
        auto_approve_until_revoked: false,
        active_request_id: null,
        handles: [],
        controllers: {},
      },
    },
  };
};

const makeSnapshot = (...accounts: DesktopAccessAccountSnapshot[]): DesktopAccessSnapshot => ({
  accounts: Object.fromEntries(accounts.map((account) => [account.accountKey, account] as const)),
  availability: 'available',
  helperRunning: true,
  helperError: null,
  helperVersion: null,
  browserExtensionPeer: null,

  permissions,
  relaunchRequired: false,
  browserExtension: null,
});

afterEach(() => vi.clearAllMocks());

describe('desktop access tray', () => {
  it('combines active Full Access names across accounts without mixing their consent or grants', () => {
    const paused = makeAccount('paused', 'observe_only', 'full', 'Paused');
    const first = makeAccount('alice', 'control', 'full', ' Planner ');
    const second = makeAccount('bob', 'control', 'full');
    const stopping = makeAccount('carol', 'stopping', 'full');
    expect(formatTrayStatusLabel(makeSnapshot(paused, first, second, stopping))).toBe(
      'MindRoom · Full Access (Planner, Calendar)'
    );
  });

  it('does not report paused or stopping while another account has live authority', () => {
    const paused = makeAccount('alice', 'observe_only', 'full');
    const restricted = makeAccount('bob', 'control', 'restricted');
    const stopping = makeAccount('carol', 'stopping');
    expect(formatTrayStatusLabel(makeSnapshot(paused, restricted, stopping))).toBe(
      'MindRoom · Active'
    );
    expect(formatTrayStatusLabel(makeSnapshot(paused))).toBe('MindRoom · Control paused');
    expect(formatTrayStatusLabel(makeSnapshot(stopping))).toBe('MindRoom · Stopping');
  });

  it('keeps device-wide revoke reachable while an account still has consent', () => {
    const callbacks = { onRevokeAll: vi.fn(), onOpenMainWindow: vi.fn(), onOpenSettings: vi.fn() };
    const tray = createDesktopAccessTray(callbacks, { enabled: true });
    tray.sync(makeSnapshot(makeAccount('alice', 'stopped', 'full')));
    expect(electron.Tray).toHaveBeenCalledTimes(1);
    expect(electron.tray.setToolTip).toHaveBeenCalledWith('MindRoom · Stopped');
    expect(electron.Menu.buildFromTemplate).toHaveBeenCalledWith(
      expect.arrayContaining([{ label: 'Revoke All Access', click: callbacks.onRevokeAll }])
    );

    tray.sync(makeSnapshot());
    expect(electron.tray.destroy).toHaveBeenCalledTimes(1);
  });
});
