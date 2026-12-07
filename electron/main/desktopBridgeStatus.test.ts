import { describe, expect, it } from 'vitest';
import { desktopAccountKey } from '../../src/app/lib/desktopAccountKey';
import type {
  DesktopAccessDeviceStatus,
  DesktopAccessHelperStatus,
} from '../../src/app/lib/desktopBridge';
import { normalizeBrowserExtensionInstall, normalizeHelperStatus } from './desktopBridgeStatus';
import golden from './fixtures/desktop_native_status_v2.json';

const homeserver = 'https://example.org';
const userId = '@desktop:example.org';
const controllerKey = '["@controller:example.org", "DEVICE", "key"]';
const activeKey = desktopAccountKey(homeserver, userId);
const inactiveKey = desktopAccountKey(homeserver, '@other:example.org');
const device: DesktopAccessDeviceStatus['device'] = {
  helper: { state: 'running', version: '1.2.3' },
  permissions: {
    accessibility: 'granted',
    screen_recording: 'missing',
    gui_permissions_ready: false,
  },
  extensionPeer: {
    state: 'waiting',
    browserName: null,
    extensionVersion: null,
    bundledExtensionVersion: '1.2.3',
    outdated: false,
    paused: false,
    attachedTabCount: 0,
    connectedBrowsers: [],
  },
};
const runningSlot: DesktopAccessHelperStatus = {
  config: {
    state: 'ready',
    revision: 1,
    enabled: true,
    allowed_app_ids: [],
    file_roots: [],
    shell_enabled: true,
    controllers: [
      {
        controller_key: controllerKey,
        pairing_id: 'fixture-pairing',
        user_id: '@controller:example.org',
        device_id: 'DEVICE',
        ed25519: 'key',
        allowed_requester_ids: ['@person:example.org'],
        allowed_agent_names: ['assistant'],
      },
    ],
  },
  pairing: {
    state: 'unpaired',
    session_state: 'ready',
    homeserver,
    user_id: userId,
    device_id: 'LOCAL',
  },
  bridge: { state: 'observe_only', active_action: null, last_error: null },
  authority: {
    control_available: false,
    control_scope: 'saved_apps',
    lease_remaining_seconds: 0,
    controllers: {
      [controllerKey]: {
        control_available: false,
        control_scope: 'saved_apps',
        lease_remaining_seconds: 0,
      },
    },
  },
  browser: {
    configured: false,
    mode: 'extension',
    cdp_url: null,
    allow_loopback: false,
    executable_path: null,
    user_data_dir: null,
    runtime: 'available',
    extension: 'disabled',
    reconnect_token_configured: false,
    last_error: null,
    stable_targeting: true,
  },
  shell: {
    enabled: true,
    ready: true,
    pending: null,
    auto_approve_remaining_seconds: 0,
    auto_approve_until_revoked: false,
    active_request_id: null,
    handles: [],
    controllers: {
      [controllerKey]: { auto_approve_remaining_seconds: 0, auto_approve_until_revoked: false },
    },
  },
};
const stoppedSlot: DesktopAccessHelperStatus = {
  ...runningSlot,
  config: {
    ...runningSlot.config,
    enabled: false,
    shell_enabled: false,
    allowed_app_ids: ['com.example.Editor'],
    controllers: runningSlot.config.controllers.map((controller) => ({
      ...controller,
      pairing_id: null,
    })),
  },
  pairing: {
    state: 'unpaired',
    session_state: 'missing',
    homeserver: null,
    user_id: null,
    device_id: null,
  },
  bridge: { ...runningSlot.bridge, state: 'stopped' },
  shell: { ...runningSlot.shell, enabled: false, ready: false },
};
const expectedAccounts = {
  zero_accounts: {},
  multiple_accounts: { [activeKey]: runningSlot, [inactiveKey]: stoppedSlot },
  pending_shell_approval: {
    [activeKey]: {
      ...runningSlot,
      shell: {
        ...runningSlot.shell,
        pending: {
          approval_id: 'approval:00000000000040008000000000000001',
          command: 'pwd',
          cwd: '/fixture-home/work',
          expires_at_ms: 1060000,
          requester_id: '@person:example.org',
          agent_name: 'assistant',
          controller_key: controllerKey,
        },
      },
    },
    [inactiveKey]: stoppedSlot,
  },
} satisfies Record<keyof typeof golden.scenarios, DesktopAccessDeviceStatus['accounts']>;

describe('normalizeHelperStatus', () => {
  it.each(Object.keys(expectedAccounts) as (keyof typeof expectedAccounts)[])(
    'normalizes the golden %s scenario',
    (scenario) => {
      expect(golden.protocol_version).toBe(2);
      expect(normalizeHelperStatus(golden.scenarios[scenario])).toStrictEqual({
        device,
        accounts: expectedAccounts[scenario],
      });
    }
  );

  it.each([
    [{ user_data_dir: '/fixture-home/custom-profile' }, '/fixture-home/custom-profile'],
    [{}, null],
    [{ user_data_dir: null }, null],
  ])('keeps user_data_dir separate from profile_dir with legacy fields %j', (legacy, expected) => {
    const browser = {
      mode: 'profile',
      configured: true,
      profile_dir: '/fixture-home/managed-profile',
      ...legacy,
    };
    expect(
      normalizeHelperStatus({
        device: {},
        accounts: { [activeKey]: { account_key: activeKey, browser } },
      })?.accounts[activeKey]?.browser
    ).toMatchObject({
      mode: 'profile',
      configured: true,
      user_data_dir: expected,
    });
  });
});

describe('normalizeBrowserExtensionInstall', () => {
  const extensionId = 'a'.repeat(32);
  const installation = {
    extension_dir: '/fixture-home/browser-extension',
    extension_id: extensionId,
    installed_extension_id: extensionId,
    id_matches: true,
    installed_version: '1.0.0',
    bundled_version: '1.2.3',
    update_available: true,
    extension_error: null,
    browsers: [
      { browser_name: 'Brave', state: 'ready', error: null },
      { browser_name: 'Chrome', state: 'write_failed', error: { message: 'Permission denied.' } },
      { browser_name: 'Chromium', state: 'unverified', error: null },
      { browser_name: 'Edge', state: 'invalid', error: { message: 'Invalid host.' } },
    ],
  };

  it('reports the usable copy, only verified browser registrations, and partial failures', () => {
    expect(normalizeBrowserExtensionInstall({ installation }, 'install_browser_extension')).toEqual(
      {
        extensionId,
        extensionDir: '/fixture-home/browser-extension',
        bundledVersion: '1.2.3',
        installed: true,
        installedManifestBrowsers: ['Brave'],
        syncError: 'Chrome: Permission denied.; Edge: Invalid host.',
      }
    );
  });

  it('does not treat a mismatched ID or an unusable path as installed', () => {
    expect(
      normalizeBrowserExtensionInstall(
        {
          installation: {
            ...installation,
            id_matches: false,
            installed_extension_id: 'b'.repeat(32),
            extension_error: { code: 'extension_id_mismatch', message: 'Wrong key.' },
            browsers: [],
          },
        },
        'install_browser_extension'
      )
    ).toMatchObject({ installed: false, syncError: 'Wrong key.' });
    expect(
      normalizeBrowserExtensionInstall(
        {
          installation: {
            ...installation,
            extension_dir: 'relative/extension',
          },
        },
        'install_browser_extension'
      )
    ).toBeNull();
    expect(normalizeBrowserExtensionInstall({}, 'inspect_browser_extension')).toBeNull();
  });

  it('keeps the setup affordance before first install but never opens a missing copy', () => {
    const absent = {
      installation: {
        ...installation,
        installed_extension_id: null,
        id_matches: false,
        installed_version: null,
        extension_error: { code: 'extension_missing', message: 'Missing copy.' },
        browsers: [
          { browser_name: 'Chrome', state: 'missing', error: { message: 'Missing manifest.' } },
        ],
      },
    };
    expect(normalizeBrowserExtensionInstall(absent, 'inspect_browser_extension')).toMatchObject({
      installed: true,
      installedManifestBrowsers: [],
      syncError: null,
    });
    expect(normalizeBrowserExtensionInstall(absent, 'install_browser_extension')).toMatchObject({
      installed: false,
      installedManifestBrowsers: [],
      syncError: 'Missing copy.; Chrome: Missing manifest.',
    });
  });
});
