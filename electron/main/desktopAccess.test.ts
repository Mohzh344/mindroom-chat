import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DesktopAccessActiveAction,
  DesktopAccessHelperStatus,
} from '../../src/app/lib/desktopBridge';

const electronMocks = vi.hoisted(() => {
  const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
  return {
    ipcHandlers,
    app: {
      relaunch: vi.fn(),
      exit: vi.fn(),
      getLoginItemSettings: vi.fn(() => ({ openAtLogin: false })),
      setLoginItemSettings: vi.fn(),
    },
    BrowserWindow: vi.fn(),
    dialog: {
      showOpenDialog: vi.fn(async () => ({ canceled: false, filePaths: ['/Users/test/Projects'] })),
    },
    ipcMain: {
      on: vi.fn(),
      removeListener: vi.fn(),
      handle: vi.fn(
        (channel: string, listener: (event: unknown, ...args: unknown[]) => Promise<unknown>) => {
          ipcHandlers.set(channel, listener);
        }
      ),
    },
    Menu: {
      buildFromTemplate: vi.fn((template: unknown) => ({ template })),
    },
    nativeImage: {
      createFromBuffer: vi.fn(() => ({ setTemplateImage: vi.fn() })),
    },
    screen: {
      getCursorScreenPoint: () => ({ x: -1, y: -1 }),
      getPrimaryDisplay: vi.fn(() => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } })),
      getDisplayMatching: vi.fn(() => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } })),
    },
    shell: {
      openExternal: vi.fn(async () => undefined),
      openPath: vi.fn(async () => ''),
    },
    systemPreferences: {
      isTrustedAccessibilityClient: vi.fn(() => false),
      getMediaAccessStatus: vi.fn(() => 'not-determined'),
    },
    Tray: vi.fn(),
  };
});

vi.mock('electron', () => electronMocks);

import {
  MINDROOM_BROWSER_EXTENSION_ID,
  NATIVE_MESSAGING_HOST_NAME,
  deriveExtensionIdFromManifestKey,
  ensureBrowserExtensionInstalled,
  inspectBrowserExtensionAvailability,
  type BrowserExtensionInstallStatus,
} from './browserExtensionInstall';
import { APP_ORIGIN } from './bundleProtocol';
import {
  MINDROOM_APP_IDS,
  createDesktopAccess,
  registerDesktopAccessHandlers,
  type DesktopBridgeClient,
} from './desktopAccess';
import {
  bindingFromStatus,
  consentFilePath,
  emptyConsent,
  loadConsent,
  setControllerFullAccess,
} from './desktopAccessConsent';
import { parseBrowserConfigRequest, parseDecideShellRequest } from './desktopAccessIpc';
import { DesktopHelperError } from './desktopBridgeProcess';
import {
  HUD_DEFAULT_LINGER_MS,
  HUD_STOP_URL,
  createDesktopControlHud,
  type DesktopControlHudTimer,
} from './desktopControlHud';
import { isShellApprovalUrl } from './security';

const tempDirs: string[] = [];
const makeTempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mindroom-desktop-access-'));
  tempDirs.push(dir);
  return dir;
};

type CallRecord = { action: string; parameters: Record<string, unknown> };

const makeBaseStatus = (
  overrides?: Partial<DesktopAccessHelperStatus>
): DesktopAccessHelperStatus => ({
  config: {
    state: 'ready',
    revision: 1,
    enabled: false,
    controllers: [],
    allowed_app_ids: [],
    file_roots: [],
    shell_enabled: false,
    ...overrides?.config,
  },
  pairing: {
    state: 'unpaired',
    session_state: 'ready',
    homeserver: 'https://mindroom.chat',
    user_id: '@bas:mindroom.chat',
    device_id: 'HELPERDEV1',
    ...overrides?.pairing,
  },
  helper: {
    state: 'running',
    version: '2026.11.568',
    ...overrides?.helper,
  },
  bridge: {
    state: 'stopped',
    active_action: null,
    last_error: null,
    ...overrides?.bridge,
  },
  authority: {
    control_available: false,
    lease_remaining_seconds: 0,
    control_scope: 'saved_apps',
    controllers: {},
    ...overrides?.authority,
  },
  permissions: {
    accessibility: 'missing',
    screen_recording: 'missing',
    gui_permissions_ready: false,
    ...overrides?.permissions,
  },
  shell: {
    enabled: Boolean(overrides?.config?.shell_enabled),
    ready: false,
    pending: null,
    auto_approve_remaining_seconds: 0,
    auto_approve_until_revoked: false,
    active_request_id: null,
    handles: [],
    controllers: {},
    ...overrides?.shell,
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
    extensionPeer: null,
    ...overrides?.browser,
  },
});

const seedFullConsent = (
  userDataDir: string,
  status: DesktopAccessHelperStatus,
  controllerKey: string,
  agentName: string
): void => {
  const binding = bindingFromStatus(status, controllerKey);
  if (!binding) throw new Error(`Test status does not have a binding for ${controllerKey}.`);
  setControllerFullAccess(userDataDir, controllerKey, { binding, agentName });
};

const createFakeBridgeClient = (initialStatus: DesktopAccessHelperStatus) => {
  let running = false;
  let status = structuredClone(initialStatus);
  let onStatusCb: ((next: DesktopAccessHelperStatus) => void) | undefined;
  const calls: CallRecord[] = [];

  const emitStatus = (): void => {
    onStatusCb?.(structuredClone(status));
  };

  const client: DesktopBridgeClient = {
    start: vi.fn(async () => {
      running = true;
      emitStatus();
    }),
    stop: vi.fn(async () => {
      running = false;
    }),
    isRunning: () => running,
    lastStatus: () => (running ? structuredClone(status) : null),
    request: vi.fn(async (action: string, parameters: Record<string, unknown> = {}) => {
      calls.push({ action, parameters: structuredClone(parameters) });
      if (action === 'status') {
        return { status: structuredClone(status) };
      }
      if (action === 'upsert_controller') {
        const ctrl = parameters.controller as {
          user_id: string;
          device_id: string;
          ed25519: string;
        };
        const controllerKey = `${ctrl.user_id}:${ctrl.device_id}`;
        status.config.revision += 1;
        status.config.controllers = [
          ...status.config.controllers.filter((c) => c.controller_key !== controllerKey),
          {
            controller_key: controllerKey,
            pairing_id: randomUUID(),
            user_id: ctrl.user_id,
            device_id: ctrl.device_id,
            ed25519: ctrl.ed25519,
            allowed_requester_ids: parameters.allowed_requester_ids as string[],
            allowed_agent_names: parameters.allowed_agent_names as string[],
          },
        ];
        emitStatus();
        return { status: structuredClone(status) };
      }
      if (action === 'pair') {
        return {
          device_id: status.pairing.device_id ?? 'HELPERDEV1',
          device_ed25519: 'helper-ed25519',
          verification: 'VERIFY-123',
          confirmation_command: '!desktop confirm CODE VERIFY-123',
          agent_confirmation_command: '!desktop confirm code CODE VERIFY-123',
          status: structuredClone(status),
        };
      }
      if (action === 'set_allowed_apps') {
        status.config.revision += 1;
        status.config.allowed_app_ids = [...(parameters.allowed_app_ids as string[])];
        emitStatus();
        return { status: structuredClone(status) };
      }
      if (action === 'set_local_access') {
        const files = parameters.files as { roots: string[] };
        const shell = parameters.shell as { enabled: boolean };
        status.config.revision += 1;
        status.config.file_roots = [...files.roots];
        status.config.shell_enabled = shell.enabled;
        status.shell.enabled = shell.enabled;
        emitStatus();
        return { status: structuredClone(status) };
      }
      if (action === 'set_browser_config') {
        if (status.bridge.state !== 'stopped') {
          throw new DesktopHelperError(
            'busy',
            'Stop the desktop bridge before changing its configuration.'
          );
        }
        const browser = parameters.browser as {
          enabled: boolean;
          mode?: 'profile' | 'cdp' | 'extension';
          cdp_url?: string | null;
          allow_loopback?: boolean;
          executable_path?: string | null;
          user_data_dir?: string | null;
        };
        status.config.revision += 1;
        const prev = status.browser ?? {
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
          extensionPeer: null,
        };
        status.browser = {
          ...prev,
          configured: browser.enabled,
          mode: 'mode' in browser ? (browser.mode ?? prev.mode) : prev.mode,
          cdp_url: 'cdp_url' in browser ? (browser.cdp_url ?? null) : prev.cdp_url,
          allow_loopback:
            'allow_loopback' in browser && typeof browser.allow_loopback === 'boolean'
              ? browser.allow_loopback
              : prev.allow_loopback,
          executable_path: browser.executable_path ?? null,
          user_data_dir: browser.user_data_dir ?? null,
          extension: browser.enabled ? 'disconnected' : 'disabled',
        };
        emitStatus();
        return { status: structuredClone(status) };
      }
      if (action === 'browser_connect') {
        if (!status.browser?.configured) {
          throw new DesktopHelperError('browser_unavailable', 'Browser integration is disabled.');
        }
        status.browser = { ...status.browser, extension: 'connected' };
        emitStatus();
        return { status: structuredClone(status) };
      }
      if (action === 'browser_disconnect') {
        if (status.browser) {
          status.browser = {
            ...status.browser,
            extension: status.browser.configured ? 'disconnected' : 'disabled',
          };
        }
        emitStatus();
        return { status: structuredClone(status) };
      }
      if (action === 'finish_setup') {
        status.config.revision += 1;
        status.config.enabled = true;
        emitStatus();
        return { status: structuredClone(status) };
      }
      if (action === 'start') {
        status.bridge.state = 'observe_only';
        status.shell.ready = status.config.shell_enabled;
        emitStatus();
        return { status: structuredClone(status) };
      }
      if (action === 'stop') {
        status.bridge.state = 'stopped';
        status.authority.control_available = false;
        status.authority.controllers = {};
        status.shell.ready = false;
        status.shell.pending = null;
        status.shell.auto_approve_until_revoked = false;
        status.shell.controllers = {};
        emitStatus();
        return { status: structuredClone(status) };
      }
      if (action === 'grant_control') {
        const key = parameters.controller_key;
        if (typeof key === 'string') {
          status.authority.controllers[key] = {
            control_available: true,
            lease_remaining_seconds: Number(parameters.duration_seconds ?? 0),
            control_scope: parameters.scope === 'computer' ? 'computer' : 'saved_apps',
          };
        }
        status.bridge.state = 'control';
        status.authority.control_available = true;
        emitStatus();
        return { status: structuredClone(status) };
      }
      if (action === 'revoke_control') {
        if (typeof parameters.controller_key === 'string') {
          delete status.authority.controllers[parameters.controller_key];
        } else {
          status.authority.controllers = {};
        }
        status.authority.control_available = Object.values(status.authority.controllers).some(
          (entry) => entry.control_available
        );
        if (!status.authority.control_available && status.bridge.state === 'control') {
          status.bridge.state = 'observe_only';
          status.bridge.active_action = null;
        }
        emitStatus();
        return { status: structuredClone(status) };
      }
      if (action === 'grant_shell' || action === 'revoke_shell') {
        if (!status.shell.enabled) {
          throw new DesktopHelperError('shell_denied', 'Shell access is disabled.');
        }
        const key = parameters.controller_key;
        if (typeof key === 'string') {
          if (action === 'grant_shell') {
            status.shell.controllers[key] = {
              auto_approve_remaining_seconds: 0,
              auto_approve_until_revoked: parameters.until_revoked === true,
            };
          } else delete status.shell.controllers[key];
        } else if (action === 'revoke_shell') status.shell.controllers = {};
        status.shell.auto_approve_until_revoked = Object.values(status.shell.controllers).some(
          (entry) => entry.auto_approve_until_revoked
        );
        emitStatus();
        return { status: structuredClone(status) };
      }
      if (action === 'remove_controller') {
        if (parameters.expected_revision !== status.config.revision) {
          throw new Error(
            `revision mismatch: expected ${String(parameters.expected_revision)}, actual ${status.config.revision}`
          );
        }
        const key = parameters.controller_key as string;
        status.config.revision += 1;
        status.config.controllers = status.config.controllers.filter(
          (c) => c.controller_key !== key
        );
        if (status.config.controllers.length === 0) status.bridge.state = 'stopped';
        emitStatus();
        return { status: structuredClone(status) };
      }
      if (action === 'decide_shell') {
        status.shell.pending = null;
        emitStatus();
        return { status: structuredClone(status) };
      }
      return { status: structuredClone(status) };
    }) as DesktopBridgeClient['request'],
  };

  return {
    client,
    calls,
    setOnStatus(cb: (next: DesktopAccessHelperStatus) => void) {
      onStatusCb = cb;
    },
    pushStatus(patch: Partial<DesktopAccessHelperStatus>) {
      status = makeBaseStatus({ ...status, ...patch });
      emitStatus();
    },
    currentStatus: () => structuredClone(status),
  };
};

const makeFakeTrayInstance = () => ({
  setToolTip: vi.fn(),
  setContextMenu: vi.fn(),
  destroy: vi.fn(),
  isDestroyed: vi.fn(() => false),
});

const makeFakeBrowserWindow = () => {
  let visible = false;
  let destroyed = false;
  const emitter = new EventEmitter();
  const webContents = Object.assign(new EventEmitter(), {
    mainFrame: { url: `${APP_ORIGIN}/shell-approval/`, origin: APP_ORIGIN },
    isDestroyed: vi.fn(() => destroyed),
    setWindowOpenHandler: vi.fn(),
    send: vi.fn(),
  });
  return Object.assign(emitter, {
    webContents,
    isDestroyed: vi.fn(() => destroyed),
    isVisible: vi.fn(() => visible),
    show: vi.fn(() => {
      visible = true;
    }),
    focus: vi.fn(),
    showInactive: vi.fn(() => {
      visible = true;
    }),
    hide: vi.fn(() => {
      visible = false;
    }),
    destroy: vi.fn(() => {
      destroyed = true;
      visible = false;
      emitter.emit('closed');
    }),
    getBounds: vi.fn(() => ({ x: 780, y: 45, width: 640, height: 340 })),
    setMinimumSize: vi.fn(),
    setBounds: vi.fn(),
    setAlwaysOnTop: vi.fn(),
    setIgnoreMouseEvents: vi.fn(),
    setVisibleOnAllWorkspaces: vi.fn(),
    loadURL: vi.fn((_url?: string) => Promise.resolve()),
  });
};

afterEach(() => {
  vi.clearAllMocks();
  electronMocks.ipcHandlers.clear();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('desktopAccess', () => {
  const makeConsentHarness = () => {
    const userDataDir = makeTempDir();
    const storagePath = makeTempDir();
    const fake = createFakeBridgeClient(
      makeBaseStatus({
        permissions: {
          accessibility: 'granted',
          screen_recording: 'granted',
          gui_permissions_ready: true,
        },
      })
    );
    const tray = makeFakeTrayInstance();
    electronMocks.Tray.mockImplementation(function () {
      return tray;
    });
    electronMocks.app.getLoginItemSettings.mockReturnValue({ openAtLogin: false });
    let now = 1_000_000;
    let onCrash: (() => void) | undefined;
    const makeAccess = () =>
      createDesktopAccess({
        platform: 'darwin',
        arch: 'arm64',
        userDataDir,
        storagePath,
        preload: '/app/preload.cjs',
        isQuitting: () => false,
        isTrustedAccessibilityClient: () => true,
        enableLoginItem: true,
        now: () => now,
        resolution: { availability: 'available', binaryPath: '/fake/helper' },
        createBridgeProcess: ({ onStatus, onExit }) => {
          fake.setOnStatus(onStatus);
          onCrash = () => onExit({ code: 1, signal: null, unexpected: true });
          return fake.client;
        },
        onStatusChange: vi.fn(),
        onOpenMainWindow: vi.fn(),
        onOpenSettings: vi.fn(),
      });
    const access = makeAccess();
    return {
      access,
      fake,
      tray,
      userDataDir,
      storagePath,
      makeAccess,
      crash: async () => {
        await fake.client.stop();
        onCrash?.();
      },
      expireSetup: () => {
        now += 180_001;
      },
    };
  };

  const grantFullAccess = async () => {
    const h = makeConsentHarness();
    const { access, fake, tray, userDataDir, storagePath, makeAccess } = h;
    const pairReq = {
      controller: { userId: '@agent:example.test', deviceId: 'AGENT1', ed25519: 'key1' },
      allowedRequesterIds: ['@requester:example.test'],
      allowedAgentNames: ['general'],
      code: 'PAIR-CODE',
    };
    await access.start();
    expect(fake.client.start).not.toHaveBeenCalled();
    access.noteGesture();
    const paired = await access.pair(pairReq);
    if (!paired.ok) throw new Error(`Pairing failed: ${paired.code}`);
    const { controllerKey } = paired.value;
    expect(
      await access.finishSetup({ controllerKey, mode: 'full', agentName: 'General' })
    ).toMatchObject({ ok: true });
    expect(tray.setToolTip).toHaveBeenLastCalledWith('MindRoom · Full Access (General)');
    expect(loadConsent(userDataDir).managedLoginItem).toBe(true);

    const goOffline = async () => {
      await access.stop();
      fake.setOnStatus(() => {});
    };
    const expectNoConsentOnRelaunch = async ({ responseOnly = false } = {}) => {
      // A saved helper config still boots the helper even if Chat already cleared consent.
      const configDir = path.join(storagePath, 'desktop_bridge');
      fs.mkdirSync(configDir, { recursive: true });
      fs.writeFileSync(path.join(configDir, 'native_config.json'), '{}');
      fake.calls.length = 0;
      tray.setToolTip.mockClear();
      const relaunched = makeAccess();
      if (responseOnly) fake.setOnStatus(() => {});
      await relaunched.start();
      const actions = fake.calls.map(({ action }) => action);
      expect(actions).toContain('status');
      expect(actions).not.toContain('grant_control');
      expect(actions).not.toContain('grant_shell');
      expect(loadConsent(userDataDir)).toMatchObject({ controllers: {}, managedLoginItem: false });
      expect(tray.setToolTip).not.toHaveBeenCalledWith(expect.stringContaining('Full Access'));
      expect(electronMocks.app.setLoginItemSettings).toHaveBeenLastCalledWith({
        openAtLogin: false,
      });
      await relaunched.stop();
    };
    return {
      ...h,
      pairReq,
      controllerKey,
      goOffline,
      expectNoConsentOnRelaunch,
    };
  };

  it('stops both runtime grants, reports pause in the tray, and re-grants only the chosen controller', async () => {
    const { access, fake, tray, controllerKey, userDataDir } = await grantFullAccess();
    const paused = await access.stopActiveControl();
    expect(paused.status?.bridge.state).toBe('observe_only');
    expect(paused.status?.shell.auto_approve_until_revoked).toBe(false);
    expect(paused.consent[controllerKey]?.mode).toBe('full');
    expect(tray.setToolTip).toHaveBeenLastCalledWith('MindRoom · Control paused');

    fake.calls.length = 0;
    access.noteGesture();
    expect(
      await access.updateLimits({ controllerKey, mode: 'full', resumeOnly: true })
    ).toMatchObject({
      ok: true,
      value: {
        status: { bridge: { state: 'control' }, shell: { auto_approve_until_revoked: true } },
      },
    });
    expect(fake.calls).toEqual([
      {
        action: 'grant_control',
        parameters: { controller_key: controllerKey, until_revoked: true, scope: 'computer' },
      },
      { action: 'grant_shell', parameters: { controller_key: controllerKey, until_revoked: true } },
    ]);
    expect(loadConsent(userDataDir).controllers[controllerKey]?.mode).toBe('full');
    expect(tray.setToolTip).toHaveBeenLastCalledWith('MindRoom · Full Access (General)');
  });

  it('dismisses pending shell approval and drops the active snapshot when the helper crashes', async () => {
    const { access, fake, tray, crash } = await grantFullAccess();
    const panel = makeFakeBrowserWindow();
    electronMocks.BrowserWindow.mockImplementation(function () {
      return panel;
    });
    fake.pushStatus({
      shell: {
        ...fake.currentStatus().shell,
        pending: { command_id: 'id', command: 'pwd', cwd: '/' },
      },
    });
    panel.webContents.emit('did-finish-load');
    expect(panel.isVisible()).toBe(true);

    await crash();
    vi.mocked(fake.client.start).mockRejectedValueOnce(new Error('Helper unavailable.'));
    expect(panel.isVisible()).toBe(false);
    expect(tray.setToolTip).toHaveBeenLastCalledWith('MindRoom · Stopped');
    expect(await access.getStatus()).toMatchObject({
      ok: true,
      value: { helperRunning: false, status: null },
    });
  });

  it('reports Active in the tray while a restricted agent has a live lease and Full Access is paused', async () => {
    const { access, fake, tray, pairReq } = await grantFullAccess();
    access.noteGesture();
    const paired = await access.pair({
      ...pairReq,
      controller: { userId: '@other:example.test', deviceId: 'OTHER', ed25519: 'key2' },
    });
    if (!paired.ok) throw new Error(paired.code);
    const params = { controller_key: paired.value.controllerKey };
    await access.stopActiveControl();
    expect(tray.setToolTip).toHaveBeenLastCalledWith('MindRoom · Control paused');

    await fake.client.request('grant_control', {
      ...params,
      duration_seconds: 900,
      scope: 'saved_apps',
    });
    expect(tray.setToolTip).toHaveBeenLastCalledWith('MindRoom · Active');

    await fake.client.request('revoke_control', params);
    expect(tray.setToolTip).toHaveBeenLastCalledWith('MindRoom · Control paused');
  });

  it('keeps paused Full Access agents paused across restarts unless explicitly resumed', async () => {
    const { access, fake, controllerKey, pairReq } = await grantFullAccess();
    access.noteGesture();
    const paired = await access.pair({
      ...pairReq,
      controller: { userId: '@second:example.test', deviceId: 'SECOND', ed25519: 'key2' },
    });
    if (!paired.ok) throw new Error(paired.code);
    const secondKey = paired.value.controllerKey;
    expect(await access.finishSetup({ controllerKey: secondKey, mode: 'full' })).toMatchObject({
      ok: true,
    });
    await access.stopActiveControl();

    fake.calls.length = 0;
    access.noteGesture();
    expect(await access.updateLimits({ fileRoots: ['/demo'] })).toMatchObject({ ok: true });
    expect(fake.calls.map(({ action }) => action)).toEqual(['stop', 'set_local_access', 'start']);

    fake.calls.length = 0;
    access.noteGesture();
    expect(await access.setBrowserConfig({ enabled: true })).toMatchObject({ ok: true });
    expect(fake.calls.map(({ action }) => action)).toEqual(['stop', 'set_browser_config', 'start']);

    // A missing shared capability requires explicit review before restarting.
    fake.pushStatus({
      config: { ...fake.currentStatus().config, allowed_app_ids: ['com.example.App'] },
    });
    fake.calls.length = 0;
    access.noteGesture();
    expect(
      await access.updateLimits({ controllerKey, mode: 'full', resumeOnly: true })
    ).toMatchObject({
      ok: false,
      code: 'FULL_ACCESS_REVIEW_REQUIRED',
    });
    expect(fake.calls).toEqual([]);
    access.noteGesture();
    expect(await access.updateLimits({ controllerKey, mode: 'full' })).toMatchObject({ ok: true });
    const grants = () =>
      fake.calls
        .filter(({ action }) => action.startsWith('grant_'))
        .map(({ action, parameters }) => [action, parameters.controller_key]);
    expect(fake.calls[0]?.action).toBe('stop');
    expect(grants()).toEqual([
      ['grant_control', controllerKey],
      ['grant_shell', controllerKey],
    ]);

    // Runtime grants are independent: do not restore shell for the first agent or GUI for the second.
    await fake.client.request('revoke_shell', { controller_key: controllerKey });
    await fake.client.request('grant_shell', { controller_key: secondKey, until_revoked: true });
    fake.calls.length = 0;
    access.noteGesture();
    expect(await access.setBrowserConfig({ enabled: false })).toMatchObject({ ok: true });
    expect(grants()).toEqual([
      ['grant_control', controllerKey],
      ['grant_shell', secondKey],
    ]);
  });

  it.each(['finishSetup', 'updateLimits'] as const)(
    'preserves another controller’s Full Access when saving Restricted via %s',
    async (method) => {
      const { access, fake, controllerKey, pairReq } = await grantFullAccess();
      access.noteGesture();
      const paired = await access.pair({
        ...pairReq,
        controller: { userId: '@other:example.test', deviceId: 'OTHER', ed25519: 'key2' },
      });
      if (!paired.ok) throw new Error(paired.code);
      fake.calls.length = 0;
      access.noteGesture();
      expect(
        await access[method]({
          controllerKey: paired.value.controllerKey,
          mode: 'restricted',
          allowedAppIds: [],
          shellEnabled: false,
        })
      ).toMatchObject({ ok: true });
      expect(fake.calls.map(({ action }) => action)).toEqual(['revoke_control', 'revoke_shell']);
      expect(fake.currentStatus()).toMatchObject({
        config: { allowed_app_ids: ['primary-screen'], shell_enabled: true },
        authority: { controllers: { [controllerKey]: { control_available: true } } },
        shell: { controllers: { [controllerKey]: { auto_approve_until_revoked: true } } },
      });
    }
  );

  it.each([true, false])(
    'drops v1 consent with managedLoginItem=%s before booting the helper',
    async (managedLoginItem) => {
      const { access, fake, userDataDir } = makeConsentHarness();
      const file = consentFilePath(userDataDir);
      const legacy = JSON.stringify({
        v: 1,
        managedLoginItem,
        controllers: { legacy: { mode: 'full', grantedAt: 123 } },
      });
      fs.writeFileSync(file, legacy);
      electronMocks.app.getLoginItemSettings.mockReturnValue({ openAtLogin: true });
      await access.start();
      expect(fake.client.start).not.toHaveBeenCalled();
      expect(loadConsent(userDataDir)).toEqual(emptyConsent());
      if (managedLoginItem) {
        expect(electronMocks.app.setLoginItemSettings).toHaveBeenCalledExactlyOnceWith({
          openAtLogin: false,
        });
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(emptyConsent());
      } else {
        expect(electronMocks.app.setLoginItemSettings).not.toHaveBeenCalled();
        expect(fs.readFileSync(file, 'utf8')).toBe(legacy);
      }
    }
  );

  it('boots the helper even when restoring the legacy login item cannot rewrite consent', async () => {
    const { access, fake, storagePath, userDataDir } = makeConsentHarness();
    fs.writeFileSync(
      consentFilePath(userDataDir),
      JSON.stringify({ v: 1, managedLoginItem: true, controllers: {} })
    );
    const configDir = path.join(storagePath, 'desktop_bridge');
    fs.mkdirSync(configDir);
    fs.writeFileSync(path.join(configDir, 'native_config.json'), '{}');
    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw new Error('Cannot rewrite consent');
    });
    try {
      await access.start();
      expect(rename).toHaveBeenCalledTimes(1);
      expect(fake.calls.map(({ action }) => action)).toEqual(['status']);
    } finally {
      rename.mockRestore();
      await access.stop();
    }
  });

  it.each(['removed', 're-added'] as const)(
    'prunes consent on launch when a controller was %s externally',
    async (change) => {
      const h = await grantFullAccess();
      await h.goOffline();
      const { config } = h.fake.currentStatus();
      await h.fake.client.request('remove_controller', {
        expected_revision: config.revision,
        controller_key: h.controllerKey,
      });
      if (change === 're-added') {
        const ctrl = config.controllers[0]!;
        await h.fake.client.request('upsert_controller', {
          controller: ctrl,
          allowed_requester_ids: ctrl.allowed_requester_ids,
          allowed_agent_names: ctrl.allowed_agent_names,
        });
        const readded = h.fake.currentStatus().config.controllers[0];
        expect(readded).toEqual({ ...ctrl, pairing_id: expect.any(String) });
        expect(readded?.pairing_id).not.toBe(ctrl.pairing_id);
      }
      await h.expectNoConsentOnRelaunch({ responseOnly: change === 'removed' });
    }
  );

  it.each([
    { field: 'pairing ID', controller: { pairing_id: null } },
    { field: 'requesters', controller: { allowed_requester_ids: ['@other:example.test'] } },
    { field: 'agents', controller: { allowed_agent_names: ['other'] } },
    { field: 'homeserver', pairing: { homeserver: 'https://other.example.test' } },
    { field: 'user ID', pairing: { user_id: '@other:example.test' } },
    { field: 'device ID', pairing: { device_id: 'HELPERDEV2' } },
  ])('does not regrant access after $field changed externally', async ({ controller, pairing }) => {
    const h = await grantFullAccess();
    await h.goOffline();
    const status = h.fake.currentStatus();
    h.fake.pushStatus({
      config: {
        ...status.config,
        controllers: status.config.controllers.map((ctrl) => ({ ...ctrl, ...controller })),
      },
      pairing: { ...status.pairing, ...pairing },
    });
    await h.expectNoConsentOnRelaunch();
  });

  it('revokes live grants on a status mismatch and refuses to grant Full Access without a pairing ID', async () => {
    const { access, fake, controllerKey, userDataDir } = await grantFullAccess();
    const { config, authority, shell } = fake.currentStatus();
    expect(authority.control_available).toBe(true);
    expect(shell.auto_approve_until_revoked).toBe(true);

    fake.calls.length = 0;
    fake.pushStatus({
      config: {
        ...config,
        controllers: config.controllers.map((ctrl) => ({ ...ctrl, pairing_id: null })),
      },
    });
    expect(fake.calls).toEqual([
      { action: 'revoke_control', parameters: { controller_key: controllerKey } },
      { action: 'revoke_shell', parameters: { controller_key: controllerKey } },
    ]);
    expect(fake.currentStatus().authority.control_available).toBe(false);
    expect(fake.currentStatus().shell.auto_approve_until_revoked).toBe(false);

    fake.calls.length = 0;
    const missing = {
      ok: false,
      code: 'CONSENT_BINDING_MISSING',
      message: 'Reconnect this agent to enable persistent Full Access.',
    };
    access.noteGesture();
    expect(await access.finishSetup({ controllerKey, mode: 'full' })).toEqual(missing);
    access.noteGesture();
    expect(
      await access.updateLimits({ controllerKey, mode: 'full', fileRoots: ['/demo'] })
    ).toEqual(missing);
    expect(fake.calls).toEqual([]);
    expect(loadConsent(userDataDir)).toEqual(emptyConsent());
    await access.stop();
  });

  it.each([
    { method: 'finishSetup', changedOn: 'stop', actions: ['stop'] },
    { method: 'updateLimits', changedOn: 'stop', actions: ['stop'] },
    {
      method: 'updateLimits',
      changedOn: 'set_local_access',
      actions: ['stop', 'set_allowed_apps', 'set_local_access'],
    },
    {
      method: 'updateLimits',
      changedOn: 'start',
      actions: [
        'stop',
        'set_allowed_apps',
        'set_local_access',
        'start',
        'revoke_control',
        'revoke_shell',
      ],
    },
  ] as const)(
    '$method rejects Full Access when $changedOn reveals a replacement Matrix session',
    async ({ method, changedOn, actions }) => {
      const { access, fake, controllerKey, userDataDir } = await grantFullAccess();
      const request = vi.mocked(fake.client.request);
      const original = request.getMockImplementation()!;
      request.mockImplementation(async (action, params) => {
        const response = await original(action, params);
        if (action === changedOn) {
          const { config, pairing } = fake.currentStatus();
          fake.pushStatus({
            pairing: { ...pairing, device_id: 'HELPERDEV2' },
            ...(method === 'finishSetup' ? { config: { ...config, enabled: false } } : {}),
          });
        }
        return response;
      });
      fake.calls.length = 0;
      access.noteGesture();
      expect(
        await access[method]({
          controllerKey,
          mode: 'full',
          allowedAppIds: ['com.example.New'],
          fileRoots: ['/demo'],
        })
      ).toMatchObject({ ok: false, code: 'CONSENT_BINDING_CHANGED' });
      expect(fake.calls.map(({ action }) => action)).toEqual(actions);
      expect(loadConsent(userDataDir)).toEqual(emptyConsent());
      await access.stop();
    }
  );

  it.each(['fails', 'is aborted', 'expires'] as const)(
    'clears old consent when re-pairing %s before setup finishes',
    async (outcome) => {
      const h = await grantFullAccess();
      // Exercise the explicit clear even when upsert only returns status and sends no notification.
      h.fake.setOnStatus(() => {});
      h.fake.calls.length = 0;
      const request = vi.mocked(h.fake.client.request);
      const original = request.getMockImplementation()!;
      request.mockImplementation(async (action, params) => {
        if (action === 'pair') {
          expect(loadConsent(h.userDataDir).controllers).toEqual({});
          expect(h.fake.calls.map(({ action }) => action)).toEqual([
            'upsert_controller',
            'revoke_control',
            'revoke_shell',
          ]);
          expect(h.fake.currentStatus().authority.control_available).toBe(false);
          expect(h.fake.currentStatus().shell.auto_approve_until_revoked).toBe(false);
          if (outcome === 'fails')
            throw new DesktopHelperError('invalid_code', 'Pairing code expired.');
        }
        return original(action, params);
      });
      h.access.noteGesture();
      expect(await h.access.pair(h.pairReq)).toMatchObject(
        outcome === 'fails' ? { ok: false, code: 'invalid_code' } : { ok: true }
      );
      if (outcome === 'is aborted')
        expect(await h.access.abortSetup(h.controllerKey)).toMatchObject({ ok: true });
      if (outcome === 'expires') {
        h.expireSetup();
        expect(
          await h.access.finishSetup({ controllerKey: h.controllerKey, mode: 'full' })
        ).toMatchObject({ ok: false, code: 'NO_USER_GESTURE' });
      }
      await h.goOffline();
      await h.expectNoConsentOnRelaunch();
    }
  );

  it('clears consent and restores the login item only after replacement login succeeds', async () => {
    const h = await grantFullAccess();
    const req = { homeserver: 'https://example.test', method: 'sso', replace: true } as const;
    const request = vi.mocked(h.fake.client.request);
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (action, params) => {
      if (action === 'login') throw new DesktopHelperError('login_failed', 'Sign-in failed.');
      return original(action, params);
    });
    h.access.noteGesture();
    expect(await h.access.login(req)).toMatchObject({ ok: false, code: 'login_failed' });
    expect(loadConsent(h.userDataDir).controllers).toHaveProperty([h.controllerKey]);
    request.mockImplementation(original);
    h.access.noteGesture();
    expect(await h.access.login(req)).toMatchObject({ ok: true, value: { consent: {} } });
    expect(loadConsent(h.userDataDir)).toMatchObject({ controllers: {}, managedLoginItem: false });
    expect(electronMocks.app.setLoginItemSettings).toHaveBeenLastCalledWith({ openAtLogin: false });
    await h.access.stop();
  });

  it('auto-boots when configured and re-applies grants ONLY for consented controller keys', async () => {
    const userDataDir = makeTempDir();
    const storagePath = makeTempDir();

    const initial = makeBaseStatus({
      config: {
        state: 'ready',
        revision: 3,
        enabled: true,
        controllers: [
          {
            controller_key: 'ctrl-full',
            pairing_id: 'pair-ctrl-full',
            user_id: '@mindroom_general:mindroom.chat',
            device_id: 'DEV1',
            ed25519: 'key1',
            allowed_requester_ids: ['@bas:mindroom.chat'],
            allowed_agent_names: ['general'],
          },
          {
            controller_key: 'ctrl-restricted',
            user_id: '@mindroom_code:mindroom.chat',
            device_id: 'DEV2',
            ed25519: 'key2',
            allowed_requester_ids: ['@bas:mindroom.chat'],
            allowed_agent_names: ['code'],
          },
        ],
        allowed_app_ids: ['primary-screen'],
        file_roots: [],
        shell_enabled: true,
      },
    });
    seedFullConsent(userDataDir, initial, 'ctrl-full', 'General');
    const fake = createFakeBridgeClient(initial);
    const trayInstance = makeFakeTrayInstance();
    electronMocks.Tray.mockImplementation(function () {
      return trayInstance;
    });

    const access = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir,
      storagePath,
      preload: '/app/preload.cjs',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      createBridgeProcess: ({ onStatus }) => {
        fake.setOnStatus(onStatus);
        return fake.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    await access.start();

    expect(fake.calls.map((c) => c.action)).toEqual([
      'status',
      'start',
      'grant_control',
      'grant_shell',
    ]);
    expect(fake.calls[2]).toEqual({
      action: 'grant_control',
      parameters: { until_revoked: true, scope: 'computer', controller_key: 'ctrl-full' },
    });
    expect(fake.calls[3]).toEqual({
      action: 'grant_shell',
      parameters: { until_revoked: true, controller_key: 'ctrl-full' },
    });
    expect(
      fake.calls.filter(
        (c) =>
          (c.action === 'grant_control' || c.action === 'grant_shell') &&
          c.parameters.controller_key !== 'ctrl-full'
      )
    ).toEqual([]);
  });

  it('pairs a 2nd agent live without stopping or restarting an already-running bridge', async () => {
    const userDataDir = makeTempDir();
    const storagePath = makeTempDir();

    const initial = makeBaseStatus({
      config: {
        state: 'ready',
        revision: 4,
        enabled: true,
        controllers: [
          {
            controller_key: '@mindroom_general:mindroom.chat:DEV1',
            pairing_id: 'pair-@mindroom_general:mindroom.chat:DEV1',
            user_id: '@mindroom_general:mindroom.chat',
            device_id: 'DEV1',
            ed25519: 'key1',
            allowed_requester_ids: ['@bas:mindroom.chat'],
            allowed_agent_names: ['general'],
          },
        ],
        allowed_app_ids: ['primary-screen'],
        file_roots: [],
        shell_enabled: true,
      },
      bridge: { state: 'control', active_action: null, last_error: null },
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
    });
    seedFullConsent(userDataDir, initial, '@mindroom_general:mindroom.chat:DEV1', 'General');
    const fake = createFakeBridgeClient(initial);
    electronMocks.Tray.mockImplementation(function () {
      return makeFakeTrayInstance();
    });

    const access = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir,
      storagePath,
      preload: '/app/preload.cjs',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      createBridgeProcess: ({ onStatus }) => {
        fake.setOnStatus(onStatus);
        return fake.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    await access.start();
    fake.calls.length = 0;

    access.noteGesture();
    const pairResult = await access.pair({
      controller: {
        userId: '@mindroom_code:mindroom.chat',
        deviceId: 'DEV2',
        ed25519: 'key2',
      },
      allowedRequesterIds: ['@bas:mindroom.chat'],
      allowedAgentNames: ['code'],
      code: 'PAIR-CODE-2',
    });
    expect(pairResult.ok).toBe(true);
    if (!pairResult.ok) return;
    expect(pairResult.value.controllerKey).toBe('@mindroom_code:mindroom.chat:DEV2');

    access.noteGesture();
    const finishResult = await access.finishSetup({
      controllerKey: pairResult.value.controllerKey,
      agentName: 'Code',
      mode: 'full',
    });
    expect(finishResult.ok).toBe(true);

    const actions = fake.calls.map((c) => c.action);
    expect(actions).toEqual([
      'upsert_controller',
      'pair',
      'grant_control',
      'grant_shell',
      'request_permission',
    ]);
    expect(actions).not.toContain('stop');
    expect(actions).not.toContain('start');
    expect(fake.calls[2]?.parameters).toEqual({
      until_revoked: true,
      scope: 'computer',
      controller_key: '@mindroom_code:mindroom.chat:DEV2',
    });
    expect(fake.calls[3]?.parameters).toEqual({
      until_revoked: true,
      controller_key: '@mindroom_code:mindroom.chat:DEV2',
    });
    expect(loadConsent(userDataDir).controllers['@mindroom_code:mindroom.chat:DEV2']?.mode).toBe(
      'full'
    );
  });

  it('configures capabilities, starts bridge, manages login item, and revokes cleanly on revokeAll', async () => {
    const { access, fake, tray, controllerKey, userDataDir } = await grantFullAccess();
    expect(electronMocks.app.setLoginItemSettings).toHaveBeenCalledWith({ openAtLogin: true });
    expect(electronMocks.Tray).toHaveBeenCalledTimes(1);

    fake.calls.length = 0;
    access.noteGesture();
    const revoked = await access.revokeAll();
    expect(revoked.ok).toBe(true);
    expect(fake.calls).toEqual([
      { action: 'revoke_control', parameters: {} },
      { action: 'revoke_shell', parameters: {} },
      { action: 'stop', parameters: {} },
      {
        action: 'remove_controller',
        parameters: {
          expected_revision: 5,
          controller_key: controllerKey,
        },
      },
    ]);
    expect(loadConsent(userDataDir).controllers).toEqual({});
    expect(electronMocks.app.setLoginItemSettings).toHaveBeenCalledWith({ openAtLogin: false });
    expect(tray.destroy).toHaveBeenCalledTimes(1);
  });

  it('enforces gesture gating, gesture consumption, and IPC owner isolation across all handlers', async () => {
    const userDataDir = makeTempDir();
    const storagePath = makeTempDir();
    let now = 1_000_000;
    const fake = createFakeBridgeClient(makeBaseStatus());
    const panel = makeFakeBrowserWindow();
    electronMocks.BrowserWindow.mockImplementation(function () {
      return panel;
    });

    const access = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir,
      storagePath,
      preload: '/app/preload.cjs',
      isQuitting: () => false,
      now: () => now,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      createBridgeProcess: ({ onStatus }) => {
        fake.setOnStatus(onStatus);
        return fake.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    const mainFrame = { url: `${APP_ORIGIN}/`, origin: APP_ORIGIN };
    const mainWc = {
      mainFrame,
      isDestroyed: () => false,
    } as unknown as Electron.WebContents;
    const mainEvent = { sender: mainWc, senderFrame: mainFrame };

    registerDesktopAccessHandlers(
      () => [mainWc],
      () => {
        const wc = access.shellApprovalContents();
        return wc ? [wc] : [];
      },
      access
    );

    const revokeHandler = electronMocks.ipcHandlers.get('desktop:access-revoke-all');
    const decideHandler = electronMocks.ipcHandlers.get('desktop:access-decide-shell');
    const statusHandler = electronMocks.ipcHandlers.get('desktop:access-status');
    expect(revokeHandler).toBeDefined();
    expect(decideHandler).toBeDefined();
    expect(statusHandler).toBeDefined();

    // Missing gesture rejected with NO_USER_GESTURE.
    expect(await revokeHandler?.(mainEvent)).toEqual({ ok: false, code: 'NO_USER_GESTURE' });

    // Gesture expires after 10 s.
    access.noteGesture();
    now += 10_001;
    expect(await revokeHandler?.(mainEvent)).toEqual({ ok: false, code: 'NO_USER_GESTURE' });

    // Valid gesture succeeds once and is consumed so immediate second call fails.
    access.noteGesture();
    expect(await revokeHandler?.(mainEvent)).toMatchObject({ ok: true });
    expect(await revokeHandler?.(mainEvent)).toEqual({ ok: false, code: 'NO_USER_GESTURE' });

    // Pushing shell.pending opens the floating shell approval window via showInactive() only.
    await fake.client.start();
    fake.pushStatus({
      bridge: { state: 'observe_only', active_action: null, last_error: null },
      shell: {
        enabled: true,
        ready: true,
        pending: { command_id: 'cmd-1', command: 'ls -la', cwd: '/tmp' },
        auto_approve_remaining_seconds: 0,
        auto_approve_until_revoked: false,
        active_request_id: null,
        handles: [],
        controllers: {},
      },
    });
    panel.webContents.emit('did-finish-load');
    expect(panel.showInactive).toHaveBeenCalledTimes(1);
    expect(panel.show).not.toHaveBeenCalled();
    expect(panel.focus).not.toHaveBeenCalled();

    const shellEvent = {
      sender: panel.webContents,
      senderFrame: panel.webContents.mainFrame,
    };

    // Main chat window cannot decide pending shell commands even with a fresh main-window gesture.
    access.noteGesture();
    expect(await decideHandler?.(mainEvent, { commandId: 'cmd-1', approved: true })).toEqual({
      ok: false,
      code: 'FORBIDDEN',
    });

    // Shell approval window can read status and decide shell (only after an approval-window gesture), but cannot revokeAll.
    expect(await statusHandler?.(shellEvent)).toMatchObject({ ok: true });
    expect(await revokeHandler?.(shellEvent)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await decideHandler?.(shellEvent, { commandId: 'cmd-1', approved: true })).toEqual({
      ok: false,
      code: 'NO_USER_GESTURE',
    });
    panel.webContents.emit('input-event', {}, { type: 'mouseUp' });
    expect(await decideHandler?.(shellEvent, { commandId: 'cmd-1', approved: true })).toMatchObject(
      { ok: true }
    );
    expect(panel.hide).toHaveBeenCalled();
    expect(fake.calls).toContainEqual({
      action: 'decide_shell',
      parameters: { command_id: 'cmd-1', approved: true, auto_approve_seconds: 0 },
    });
  });

  it('tracks live Accessibility checks, Screen Recording relaunchRequired, installed app filtering, and isShellApprovalUrl', async () => {
    const userDataDir = makeTempDir();
    const storagePath = makeTempDir();
    const fake = createFakeBridgeClient(makeBaseStatus());
    let axTrusted = false;

    const access = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir,
      storagePath,
      preload: '/app/preload.cjs',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      isTrustedAccessibilityClient: () => axTrusted,
      readInstalledApps: async () => [
        {
          bundleId: 'chat.mindroom.app',
          name: 'MindRoom Chat',
          path: '/Applications/MindRoom Chat.app',
        },
        { bundleId: 'com.apple.Safari', name: 'Safari', path: '/Applications/Safari.app' },
        { bundleId: 'com.apple.Finder', name: 'Finder', path: '/System/Applications/Finder.app' },
      ],
      createBridgeProcess: ({ onStatus }) => {
        fake.setOnStatus(onStatus);
        return fake.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    const before = await access.getStatus();
    expect(before.ok && before.value.permissions.accessibility).toBe('missing');
    axTrusted = true;
    const after = await access.getStatus();
    expect(after.ok && after.value.permissions.accessibility).toBe('granted');
    expect(fake.calls).toEqual([]);

    access.noteGesture();
    const permRes = await access.requestPermission('screen_recording');
    expect(permRes.ok).toBe(true);
    if (permRes.ok) {
      expect(permRes.value.relaunchRequired).toBe(true);
    }

    const apps = await access.listInstalledApps();
    expect(apps).toEqual({
      ok: true,
      value: [
        { bundleId: 'com.apple.Finder', name: 'Finder', path: '/System/Applications/Finder.app' },
        { bundleId: 'com.apple.Safari', name: 'Safari', path: '/Applications/Safari.app' },
      ],
    });
    expect(MINDROOM_APP_IDS.has('chat.mindroom.app')).toBe(true);

    expect(isShellApprovalUrl(`${APP_ORIGIN}/shell-approval/`)).toBe(true);
    expect(isShellApprovalUrl(`${APP_ORIGIN}/shell-approval`)).toBe(true);
    expect(isShellApprovalUrl(`${APP_ORIGIN}/`)).toBe(false);
    expect(isShellApprovalUrl('https://example.com/shell-approval/')).toBe(false);
  });
  it('handles updateLimits, removeController, login, pickFolder, killShellHandle and Tray revoke without touching pre-existing login item', async () => {
    const userDataDir = makeTempDir();
    const storagePath = makeTempDir();
    const initial = makeBaseStatus({
      config: {
        state: 'ready',
        revision: 2,
        enabled: true,
        controllers: [
          {
            controller_key: 'ctrl-a',
            pairing_id: 'pair-ctrl-a',
            user_id: '@agent_a:mindroom.chat',
            device_id: 'A1',
            ed25519: 'ka',
            allowed_requester_ids: ['@bas:mindroom.chat'],
            allowed_agent_names: ['alpha'],
          },
          {
            controller_key: 'ctrl-b',
            user_id: '@agent_b:mindroom.chat',
            device_id: 'B1',
            ed25519: 'kb',
            allowed_requester_ids: ['@bas:mindroom.chat'],
            allowed_agent_names: ['beta'],
          },
        ],
        allowed_app_ids: ['com.apple.Safari'],
        file_roots: [],
        shell_enabled: false,
      },
      bridge: { state: 'observe_only', active_action: null, last_error: null },
    });
    const fake = createFakeBridgeClient(initial);
    const trayInstance = makeFakeTrayInstance();
    electronMocks.Tray.mockImplementation(function () {
      return trayInstance;
    });
    // User already had MindRoom Chat set to open at login before using Computer Access.
    electronMocks.app.getLoginItemSettings.mockReturnValue({ openAtLogin: true });

    const access = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir,
      storagePath,
      preload: '/app/preload.cjs',
      isQuitting: () => false,
      enableLoginItem: true,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      createBridgeProcess: ({ onStatus }) => {
        fake.setOnStatus(onStatus);
        return fake.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    // Upgrade ctrl-a to full access: restarts bridge to add primary-screen & shell, grants ONLY ctrl-a.
    access.noteGesture();
    const upgraded = await access.updateLimits({
      controllerKey: 'ctrl-a',
      agentName: 'Alpha',
      mode: 'full',
    });
    expect(upgraded.ok).toBe(true);
    expect(fake.calls.map((c) => c.action)).toEqual([
      'stop',
      'set_allowed_apps',
      'set_local_access',
      'start',
      'grant_control',
      'grant_shell',
      'request_permission',
    ]);
    expect(fake.calls[4]?.parameters).toEqual({
      until_revoked: true,
      scope: 'computer',
      controller_key: 'ctrl-a',
    });
    expect(loadConsent(userDataDir).managedLoginItem).toBe(false);

    // Full GUI access is not active yet; Tray revoke still works without a renderer gesture.
    const lastMenuCall = electronMocks.Menu.buildFromTemplate.mock.calls.at(-1)?.[0] as Array<{
      label?: string;
      click?: () => void;
    }>;
    expect(lastMenuCall?.[0]?.label).toBe('MindRoom · Active');
    expect(lastMenuCall?.[1]?.label).toBe('Revoke All Access');

    // Downgrade ctrl-a back to restricted with timed control lease.
    fake.calls.length = 0;
    access.noteGesture();
    const restricted = await access.updateLimits({
      controllerKey: 'ctrl-a',
      mode: 'restricted',
      controlDurationSeconds: 300,
    });
    expect(restricted.ok).toBe(true);
    expect(fake.calls).toEqual([
      { action: 'grant_control', parameters: { duration_seconds: 300, controller_key: 'ctrl-a' } },
      { action: 'revoke_shell', parameters: { controller_key: 'ctrl-a' } },
    ]);

    // Remove ctrl-b clears its grants and calls remove_controller.
    fake.calls.length = 0;
    access.noteGesture();
    expect((await access.removeController('ctrl-b')).ok).toBe(true);
    expect(fake.calls.map((c) => c.action)).toEqual([
      'revoke_control',
      'revoke_shell',
      'remove_controller',
    ]);

    // Login maps camelCase request fields to strict helper snake_case keys.
    fake.calls.length = 0;
    access.noteGesture();
    expect(
      (
        await access.login({
          homeserver: 'https://mindroom.chat',
          userId: '@bas:mindroom.chat',
          method: 'sso',
          loginToken: 'tok-123',
          replace: true,
          cloudflareAccess: false,
        })
      ).ok
    ).toBe(true);
    expect(fake.calls).toEqual([
      { action: 'stop', parameters: {} },
      {
        action: 'login',
        parameters: {
          homeserver: 'https://mindroom.chat',
          user_id: '@bas:mindroom.chat',
          method: 'sso',
          login_token: 'tok-123',
          replace: true,
          cloudflare_access: false,
        },
      },
    ]);

    // pickFolder and killShellHandle.
    access.noteGesture();
    expect(await access.pickFolder()).toEqual({ ok: true, value: '/Users/test/Projects' });

    fake.calls.length = 0;
    access.noteGesture();
    expect((await access.killShellHandle('h-9')).ok).toBe(true);
    expect(fake.calls).toEqual([{ action: 'kill_shell_handle', parameters: { handle: 'h-9' } }]);

    // Pre-existing openAtLogin: true is never disabled on revokeAll.
    access.noteGesture();
    await access.revokeAll();
    expect(electronMocks.app.setLoginItemSettings).not.toHaveBeenCalled();
  });

  it('stops access and prepares for quit before relaunching and exiting', async () => {
    const onBeforeRelaunch = vi.fn();
    const access = createDesktopAccess({
      userDataDir: makeTempDir(),
      preload: '/app/preload.cjs',
      isQuitting: () => false,
      resolution: { availability: 'unsupported_platform' },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
      onBeforeRelaunch,
    });
    const stop = vi.spyOn(access, 'stop');

    access.noteGesture();
    expect(await access.relaunch()).toEqual({ ok: true, value: undefined });
    expect(stop).toHaveBeenCalledBefore(onBeforeRelaunch);
    expect(onBeforeRelaunch).toHaveBeenCalledBefore(electronMocks.app.relaunch);
    expect(electronMocks.app.relaunch).toHaveBeenCalledBefore(electronMocks.app.exit);
    expect(electronMocks.app.exit).toHaveBeenCalledWith(0);
  });
  it('authorizes single-click login -> pair -> finishSetup across >10s within 3m, scoped strictly to paired controllerKey', async () => {
    const userDataDir = makeTempDir();
    const storagePath = makeTempDir();
    let now = 5_000_000;
    const fake = createFakeBridgeClient(makeBaseStatus());
    electronMocks.Tray.mockImplementation(function () {
      return makeFakeTrayInstance();
    });

    const access = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir,
      storagePath,
      preload: '/app/preload.cjs',
      isQuitting: () => false,
      now: () => now,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      createBridgeProcess: ({ onStatus }) => {
        fake.setOnStatus(onStatus);
        return fake.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    // Single click on Allow Full Access opens setup authorization across login -> pair -> finishSetup.
    access.noteGesture();
    const loginRes = await access.login({
      homeserver: 'https://mindroom.chat',
      method: 'sso',
      loginToken: 'tok-1',
    });
    expect(loginRes.ok).toBe(true);

    // Other sensitive actions still strictly require a fresh gesture even while setupAuth is active.
    expect(await access.revokeAll()).toEqual({ ok: false, code: 'NO_USER_GESTURE' });
    expect(await access.pickFolder()).toEqual({ ok: false, code: 'NO_USER_GESTURE' });

    // >10s later (e.g. after SSO/UIA), pair succeeds without another click and binds controllerKey.
    now += 45_000;
    const pairRes = await access.pair({
      controller: { userId: '@agent:mindroom.chat', deviceId: 'AG1', ed25519: 'ed1' },
      allowedRequesterIds: ['@bas:mindroom.chat'],
      allowedAgentNames: ['general'],
      code: 'PAIR-1',
    });
    expect(pairRes.ok).toBe(true);
    if (!pairRes.ok) return;

    // Wrong controllerKey is rejected even while setupAuth is active.
    now += 45_000;
    expect(
      await access.finishSetup({
        controllerKey: '@other:mindroom.chat:EVIL',
        mode: 'full',
      })
    ).toEqual({ ok: false, code: 'NO_USER_GESTURE' });

    // Matching controllerKey succeeds and consumes setupAuth so a replay fails.
    const finishRes = await access.finishSetup({
      controllerKey: pairRes.value.controllerKey,
      agentName: 'General',
      mode: 'full',
    });
    expect(finishRes.ok).toBe(true);
    expect(
      await access.finishSetup({
        controllerKey: pairRes.value.controllerKey,
        mode: 'full',
      })
    ).toEqual({ ok: false, code: 'NO_USER_GESTURE' });
  });

  it('opens setup authorization with beginSetup from one gesture, so login, pair, and finishSetup still pass after a slow setup offer', async () => {
    const userDataDir = makeTempDir();
    const storagePath = makeTempDir();
    let now = 7_000_000;
    const fake = createFakeBridgeClient(makeBaseStatus());
    electronMocks.Tray.mockImplementation(function () {
      return makeFakeTrayInstance();
    });

    const access = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir,
      storagePath,
      preload: '/app/preload.cjs',
      isQuitting: () => false,
      now: () => now,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      createBridgeProcess: ({ onStatus }) => {
        fake.setOnStatus(onStatus);
        return fake.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });
    const login = { homeserver: 'https://mindroom.chat', method: 'sso' as const, loginToken: 't' };
    const pair = {
      controller: { userId: '@agent:mindroom.chat', deviceId: 'AG1', ed25519: 'ed1' },
      allowedRequesterIds: ['@bas:mindroom.chat'],
      allowedAgentNames: ['general'],
      code: 'PAIR-1',
    };

    // Without a gesture nothing opens, and login stays closed.
    expect(await access.beginSetup()).toEqual({ ok: false, code: 'NO_USER_GESTURE' });
    expect(await access.login(login)).toEqual({ ok: false, code: 'NO_USER_GESTURE' });

    // One click: beginSetup consumes the gesture, so nothing else rides on it.
    access.noteGesture();
    expect(await access.beginSetup()).toEqual({ ok: true, value: undefined });
    expect(await access.revokeAll()).toEqual({ ok: false, code: 'NO_USER_GESTURE' });
    expect(await access.beginSetup()).toEqual({ ok: false, code: 'NO_USER_GESTURE' });

    // The agent's setup offer takes 15 s: login, pair, and finishSetup still pass without a click.
    now += 15_000;
    expect((await access.login(login)).ok).toBe(true);
    now += 15_000;
    const paired = await access.pair(pair);
    expect(paired.ok).toBe(true);
    if (!paired.ok) return;
    // Once a controller is bound, the authorization signs nobody else in.
    expect(await access.login(login)).toEqual({ ok: false, code: 'NO_USER_GESTURE' });
    now += 15_000;
    const { controllerKey } = paired.value;
    expect((await access.finishSetup({ controllerKey, mode: 'full' })).ok).toBe(true);
    expect(await access.finishSetup({ controllerKey, mode: 'full' })).toEqual({
      ok: false,
      code: 'NO_USER_GESTURE',
    });

    // A helper that is already signed in pairs straight after the slow offer.
    access.noteGesture();
    expect((await access.beginSetup()).ok).toBe(true);
    now += 15_000;
    const again = await access.pair(pair);
    expect(again.ok).toBe(true);
    expect((await access.finishSetup({ controllerKey, mode: 'restricted' })).ok).toBe(true);

    // The authorization runs out after 3 minutes.
    access.noteGesture();
    expect((await access.beginSetup()).ok).toBe(true);
    now += 180_001;
    expect(await access.login(login)).toEqual({ ok: false, code: 'NO_USER_GESTURE' });
    expect(await access.pair(pair)).toEqual({ ok: false, code: 'NO_USER_GESTURE' });
  });

  it('moves the setup authorization forward only: one sign-in per click, then pair, then finishSetup', async () => {
    const fake = createFakeBridgeClient(makeBaseStatus());
    electronMocks.Tray.mockImplementation(function () {
      return makeFakeTrayInstance();
    });
    const access = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir: makeTempDir(),
      storagePath: makeTempDir(),
      preload: '/app/preload.cjs',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      createBridgeProcess: ({ onStatus }) => {
        fake.setOnStatus(onStatus);
        return fake.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });
    const login = { homeserver: 'https://mindroom.chat', method: 'sso' as const, loginToken: 't' };
    const pair = {
      controller: { userId: '@agent:mindroom.chat', deviceId: 'AG1', ed25519: 'ed1' },
      allowedRequesterIds: ['@bas:mindroom.chat'],
      allowedAgentNames: ['general'],
      code: 'PAIR-1',
    };
    const refused = { ok: false, code: 'NO_USER_GESTURE' };
    const loginCalls = (): number => fake.calls.filter((call) => call.action === 'login').length;

    // One click signs the helper in once: a second sign-in is refused, pairing goes on.
    access.noteGesture();
    expect((await access.beginSetup()).ok).toBe(true);
    expect((await access.login(login)).ok).toBe(true);
    expect(await access.login({ ...login, replace: true })).toEqual(refused);
    expect(loginCalls()).toBe(1);
    const paired = await access.pair(pair);
    expect(paired.ok).toBe(true);
    if (!paired.ok) return;
    const { controllerKey } = paired.value;

    // After pairing only finishSetup for that controller is left.
    expect(await access.login(login)).toEqual(refused);
    expect(await access.pair(pair)).toEqual(refused);
    expect(await access.finishSetup({ controllerKey: 'another-key', mode: 'full' })).toEqual(
      refused
    );
    expect((await access.finishSetup({ controllerKey, mode: 'full' })).ok).toBe(true);
    expect(await access.finishSetup({ controllerKey, mode: 'full' })).toEqual(refused);
    expect(loginCalls()).toBe(1);

    // A sign-in that fails spends the authorization: nothing is left to retry on.
    access.noteGesture();
    expect((await access.beginSetup()).ok).toBe(true);
    vi.mocked(fake.client.request).mockRejectedValueOnce(new Error('sign-in refused'));
    expect(await access.login(login)).toMatchObject({ ok: false, message: 'sign-in refused' });
    expect(await access.login(login)).toEqual(refused);
    expect(await access.pair(pair)).toEqual(refused);
  });

  it('takes desktop:access-begin-setup from the main window only, without arguments', async () => {
    const access = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir: makeTempDir(),
      storagePath: makeTempDir(),
      preload: '/app/preload.cjs',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      createBridgeProcess: () => createFakeBridgeClient(makeBaseStatus()).client,
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });
    const frame = { url: `${APP_ORIGIN}/`, origin: APP_ORIGIN };
    const mainWc = {
      mainFrame: frame,
      isDestroyed: () => false,
    } as unknown as Electron.WebContents;
    const otherFrame = { url: `${APP_ORIGIN}/shell-approval/`, origin: APP_ORIGIN };
    const otherWc = { mainFrame: otherFrame, isDestroyed: () => false };
    registerDesktopAccessHandlers(
      () => [mainWc],
      () => [otherWc as unknown as Electron.WebContents],
      access
    );
    const beginSetup = electronMocks.ipcHandlers.get('desktop:access-begin-setup');
    expect(beginSetup).toBeDefined();

    access.noteGesture();
    // The shell approval window may not open a setup, and a refusal leaves the gesture unspent.
    expect(await beginSetup?.({ sender: otherWc, senderFrame: otherFrame })).toEqual({
      ok: false,
      code: 'FORBIDDEN',
    });
    const mainEvent = { sender: mainWc, senderFrame: frame };
    expect(await beginSetup?.(mainEvent, 'extra')).toEqual({ ok: false, code: 'BAD_ARGUMENTS' });
    expect(await beginSetup?.(mainEvent)).toEqual({ ok: true, value: undefined });
    expect(await beginSetup?.(mainEvent)).toEqual({ ok: false, code: 'NO_USER_GESTURE' });
  });

  it('revokes live grants when downgrading a Full Access controller to restricted in finishSetup and never enables Login Item if consent write fails', async () => {
    const userDataDir = makeTempDir();
    const storagePath = makeTempDir();

    const initial = makeBaseStatus({
      config: {
        state: 'ready',
        revision: 3,
        enabled: true,
        controllers: [
          {
            controller_key: 'ctrl-full',
            pairing_id: 'pair-ctrl-full',
            user_id: '@agent:mindroom.chat',
            device_id: 'D1',
            ed25519: 'k1',
            allowed_requester_ids: ['@bas:mindroom.chat'],
            allowed_agent_names: ['general'],
          },
        ],
        allowed_app_ids: ['primary-screen'],
        file_roots: [],
        shell_enabled: true,
      },
      bridge: { state: 'control', active_action: null, last_error: null },
    });
    seedFullConsent(userDataDir, initial, 'ctrl-full', 'General');
    const fake = createFakeBridgeClient(initial);
    electronMocks.Tray.mockImplementation(function () {
      return makeFakeTrayInstance();
    });

    const access = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir,
      storagePath,
      preload: '/app/preload.cjs',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      createBridgeProcess: ({ onStatus }) => {
        fake.setOnStatus(onStatus);
        return fake.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    await access.start();
    fake.calls.length = 0;

    access.noteGesture();
    const downgraded = await access.finishSetup({
      controllerKey: 'ctrl-full',
      mode: 'restricted',
      allowedAppIds: ['primary-screen'],
      shellEnabled: true,
      controlDurationSeconds: 180,
    });
    expect(downgraded.ok).toBe(true);
    expect(loadConsent(userDataDir).controllers).toEqual({});
    expect(fake.calls).toEqual([
      { action: 'revoke_control', parameters: { controller_key: 'ctrl-full' } },
      { action: 'revoke_shell', parameters: { controller_key: 'ctrl-full' } },
      {
        action: 'grant_control',
        parameters: { duration_seconds: 180, controller_key: 'ctrl-full' },
      },
      { action: 'request_permission', parameters: { permission: 'accessibility' } },
    ]);

    // If writing desktop-access-consent.json fails, Login Item must never be turned on unrecorded.
    const brokenUserData = makeTempDir();
    fs.mkdirSync(path.join(brokenUserData, 'desktop-access-consent.json'));
    electronMocks.app.getLoginItemSettings.mockReturnValue({ openAtLogin: false });
    const fake2 = createFakeBridgeClient(initial);
    const brokenAccess = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir: brokenUserData,
      storagePath,
      preload: '/app/preload.cjs',
      isQuitting: () => false,
      enableLoginItem: true,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      createBridgeProcess: ({ onStatus }) => {
        fake2.setOnStatus(onStatus);
        return fake2.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    brokenAccess.noteGesture();
    const failed = await brokenAccess.finishSetup({
      controllerKey: 'ctrl-full',
      agentName: 'General',
      mode: 'full',
    });
    expect(failed.ok).toBe(false);
    expect(electronMocks.app.setLoginItemSettings).not.toHaveBeenCalled();
  });

  it('durably removes all saved controllers on revokeAll so relaunch never auto-starts the bridge', async () => {
    const userDataDir = makeTempDir();
    const storagePath = makeTempDir();
    fs.mkdirSync(path.join(storagePath, 'desktop_bridge'), { recursive: true });
    fs.writeFileSync(path.join(storagePath, 'desktop_bridge', 'native_config.json'), '{}');

    const fake1 = createFakeBridgeClient(makeBaseStatus());
    electronMocks.Tray.mockImplementation(function () {
      return makeFakeTrayInstance();
    });

    const access1 = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir,
      storagePath,
      preload: '/app/preload.cjs',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      createBridgeProcess: ({ onStatus }) => {
        fake1.setOnStatus(onStatus);
        return fake1.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    // Pair two controllers (Full Access + Restricted) so revision advances across multiple removals.
    access1.noteGesture();
    const pair1 = await access1.pair({
      controller: { userId: '@mindroom_general:mindroom.chat', deviceId: 'D1', ed25519: 'k1' },
      allowedRequesterIds: ['@bas:mindroom.chat'],
      allowedAgentNames: ['general'],
      code: 'C1',
    });
    expect(pair1.ok).toBe(true);
    if (!pair1.ok) return;

    access1.noteGesture();
    const finish1 = await access1.finishSetup({
      controllerKey: pair1.value.controllerKey,
      agentName: 'General',
      mode: 'full',
    });
    expect(finish1.ok).toBe(true);

    access1.noteGesture();
    const pair2 = await access1.pair({
      controller: { userId: '@mindroom_code:mindroom.chat', deviceId: 'D2', ed25519: 'k2' },
      allowedRequesterIds: ['@bas:mindroom.chat'],
      allowedAgentNames: ['code'],
      code: 'C2',
    });
    expect(pair2.ok).toBe(true);
    if (!pair2.ok) return;

    access1.noteGesture();
    const finish2 = await access1.finishSetup({
      controllerKey: pair2.value.controllerKey,
      agentName: 'Code',
      mode: 'restricted',
      allowedAppIds: ['primary-screen'],
      shellEnabled: true,
    });
    expect(finish2.ok).toBe(true);
    expect(fake1.currentStatus().config.controllers).toHaveLength(2);

    // Revoke All Access, then shut down the first DesktopAccess instance.
    fake1.calls.length = 0;
    access1.noteGesture();
    const revoked = await access1.revokeAll();
    expect(revoked.ok).toBe(true);
    expect(fake1.currentStatus().config.controllers).toEqual([]);
    expect(fake1.currentStatus().bridge.state).toBe('stopped');
    expect(loadConsent(userDataDir).controllers).toEqual({});
    expect(fake1.calls.filter((c) => c.action === 'remove_controller')).toHaveLength(2);

    await access1.stop();

    // Relaunch a brand-new DesktopAccess instance against the same userDataDir and persisted helper state.
    const persistedStatus = fake1.currentStatus();
    const fake2 = createFakeBridgeClient(persistedStatus);
    const access2 = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir,
      storagePath,
      preload: '/app/preload.cjs',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      createBridgeProcess: ({ onStatus }) => {
        fake2.setOnStatus(onStatus);
        return fake2.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    await access2.start();
    const statusAfterRelaunch = await access2.getStatus();
    expect(statusAfterRelaunch.ok).toBe(true);
    if (!statusAfterRelaunch.ok) return;
    expect(statusAfterRelaunch.value.consent).toEqual({});
    expect(statusAfterRelaunch.value.status?.config.controllers).toEqual([]);
    expect(statusAfterRelaunch.value.status?.bridge.state).toBe('stopped');
    expect(fake2.calls.map((c) => c.action)).not.toContain('start');
    expect(fake2.calls.map((c) => c.action)).not.toContain('grant_control');
    expect(fake2.calls.map((c) => c.action)).not.toContain('grant_shell');
    await access2.stop();
  });

  it('returns ok: false from revokeAll when the helper refuses remove_controller and leaves a controller behind', async () => {
    const userDataDir = makeTempDir();
    const storagePath = makeTempDir();
    const fake = createFakeBridgeClient(makeBaseStatus());
    electronMocks.Tray.mockImplementation(function () {
      return makeFakeTrayInstance();
    });

    const access = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir,
      storagePath,
      preload: '/app/preload.cjs',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      createBridgeProcess: ({ onStatus }) => {
        fake.setOnStatus(onStatus);
        return fake.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    access.noteGesture();
    const paired = await access.pair({
      controller: { userId: '@mindroom_general:mindroom.chat', deviceId: 'D1', ed25519: 'k1' },
      allowedRequesterIds: ['@bas:mindroom.chat'],
      allowedAgentNames: ['general'],
      code: 'C1',
    });
    expect(paired.ok).toBe(true);
    if (!paired.ok) return;

    access.noteGesture();
    expect(
      (
        await access.finishSetup({
          controllerKey: paired.value.controllerKey,
          agentName: 'General',
          mode: 'full',
        })
      ).ok
    ).toBe(true);

    // Simulate helper refusing remove_controller while leaving the controller persisted in status.
    const originalRequest = fake.client.request;
    fake.client.request = vi.fn(
      async (action: string, parameters: Record<string, unknown> = {}) => {
        if (action === 'remove_controller') {
          throw new DesktopHelperError('config_write_failed', 'Cannot persist native_config.json');
        }
        return originalRequest(action, parameters);
      }
    ) as DesktopBridgeClient['request'];

    access.noteGesture();
    const revoked = await access.revokeAll();
    expect(revoked).toEqual({
      ok: false,
      code: 'config_write_failed',
      message: 'Cannot persist native_config.json',
    });
    // Local consent is still cleared and live bridge stopped, while the remaining controller stays reported.
    expect(loadConsent(userDataDir).controllers).toEqual({});
    expect(fake.currentStatus().bridge.state).toBe('stopped');
    expect(fake.currentStatus().config.controllers).toHaveLength(1);
    await access.stop();
  });

  it('isolates configPath and storagePath inside userDataDir when isTestHelper is enabled', async () => {
    const userDataDir = makeTempDir();
    const fakeHelperBin = path.resolve(process.cwd(), 'e2e/helpers/fakeDesktopHelper.mjs');
    electronMocks.Tray.mockImplementation(function () {
      return makeFakeTrayInstance();
    });

    const access = createDesktopAccess({
      platform: 'linux',
      arch: 'x64',
      userDataDir,
      preload: '/app/preload.cjs',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: fakeHelperBin },
      isTestHelper: true,
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    access.noteGesture();
    const loginRes = await access.login({
      homeserver: 'https://example.test',
      userId: '@demo_user:example.test',
      method: 'auto',
      loginToken: 'demo_token',
    });
    expect(loginRes.ok).toBe(true);

    const expectedSessionFile = path.join(
      userDataDir,
      'desktop-bridge-test',
      'mindroom_data',
      'desktop_bridge',
      'matrix_session.json'
    );
    expect(fs.existsSync(expectedSessionFile)).toBe(true);
    await access.stop();
  });

  it('normalizes shell status and sends approval_id over the helper wire when available', async () => {
    const userDataDir = makeTempDir();
    const fakeHelperBin = path.resolve(process.cwd(), 'e2e/helpers/fakeDesktopHelper.mjs');
    const panel = makeFakeBrowserWindow();
    electronMocks.BrowserWindow.mockImplementation(function () {
      return panel;
    });
    electronMocks.Tray.mockImplementation(function () {
      return makeFakeTrayInstance();
    });

    const access = createDesktopAccess({
      platform: 'linux',
      arch: 'x64',
      userDataDir,
      preload: '/app/preload.cjs',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: fakeHelperBin },
      isTestHelper: true,
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    const expiresAtMs = Date.now() + 60_000;
    const storageDir = path.join(userDataDir, 'desktop-bridge-test', 'mindroom_data');
    fs.mkdirSync(storageDir, { recursive: true });
    fs.writeFileSync(
      path.join(storageDir, 'pending-shell.json'),
      JSON.stringify({
        approval_id: 'approval-real-wire-1',
        request_id: 'req-real-wire-1',
        controller_key: 'controller-1',
        requester_id: '@demo:example.test',
        agent_name: 'calendar',
        command: 'ls -la',
        cwd: '/tmp',
        expires_at_ms: expiresAtMs,
        handles: [
          {
            handle: 'sh_9',
            state: 'running',
            command_preview: 'npm test',
            cwd: '/tmp',
            started_at_ms: 1_760_000_000_000,
          },
        ],
      }),
      'utf8'
    );

    access.noteGesture();
    const loginRes = await access.login({
      homeserver: 'https://example.test',
      userId: '@demo:example.test',
      method: 'auto',
      loginToken: 'demo_token',
    });
    expect(loginRes.ok).toBe(true);
    if (!loginRes.ok) return;
    expect(loginRes.value.status?.shell.pending).toEqual({
      command_id: 'approval-real-wire-1',
      approval_id: 'approval-real-wire-1',
      request_id: 'req-real-wire-1',
      controller_key: 'controller-1',
      command: 'ls -la',
      cwd: '/tmp',
      requester_id: '@demo:example.test',
      agent_name: 'calendar',
      expires_at_ms: expiresAtMs,
    });
    expect(loginRes.value.status?.shell.handles).toEqual([
      {
        handle: 'sh_9',
        command: 'npm test',
        state: 'running',
        started_at_ms: 1_760_000_000_000,
      },
    ]);

    access.noteShellApprovalGesture();
    const decided = await access.decideShell({
      commandId: 'approval-real-wire-1',
      approvalId: 'approval-real-wire-1',
      approved: true,
    });
    expect(decided.ok).toBe(true);
    if (decided.ok) {
      expect(decided.value.status?.shell.pending).toBeNull();
    }
    await access.stop();
    const decision: unknown = JSON.parse(
      fs.readFileSync(path.join(storageDir, 'shell-decisions.jsonl'), 'utf8')
    );
    expect(decision).toMatchObject({ approval_id: 'approval-real-wire-1', approved: true });
    expect(decision).not.toHaveProperty('command_id');
  });

  it('honors shared capability changes when no other controller has Full Access', async () => {
    const userDataDir = makeTempDir();
    const storagePath = makeTempDir();

    const initial = makeBaseStatus({
      config: {
        state: 'ready',
        revision: 4,
        enabled: true,
        controllers: [
          {
            controller_key: 'ctrl-first',
            pairing_id: 'pair-ctrl-first',
            user_id: '@mindroom_general:mindroom.chat',
            device_id: 'DEV1',
            ed25519: 'key1',
            allowed_requester_ids: ['@bas:mindroom.chat'],
            allowed_agent_names: ['general'],
          },
        ],
        allowed_app_ids: ['primary-screen', 'com.apple.Safari'],
        file_roots: ['/Users/bas/Docs', '/Users/bas/Code'],
        shell_enabled: true,
      },
      bridge: { state: 'control', active_action: null, last_error: null },
    });
    const fake = createFakeBridgeClient(initial);
    electronMocks.Tray.mockImplementation(function () {
      return makeFakeTrayInstance();
    });

    const access = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir,
      storagePath,
      preload: '/app/preload.cjs',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      createBridgeProcess: ({ onStatus }) => {
        fake.setOnStatus(onStatus);
        return fake.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    await fake.client.start();
    fake.calls.length = 0;

    access.noteGesture();
    const pairResult = await access.pair({
      controller: {
        userId: '@mindroom_writer:mindroom.chat',
        deviceId: 'DEV2',
        ed25519: 'key2',
      },
      allowedRequesterIds: ['@bas:mindroom.chat'],
      allowedAgentNames: ['writer'],
      code: 'PAIR-2',
    });
    expect(pairResult.ok).toBe(true);
    if (!pairResult.ok) return;

    const finishResult = await access.finishSetup({
      controllerKey: pairResult.value.controllerKey,
      agentName: 'writer',
      mode: 'restricted',
      allowedAppIds: ['com.apple.Safari'],
      fileRoots: ['/Users/bas/Code'],
      shellEnabled: false,
    });
    expect(finishResult.ok).toBe(true);
    expect(fake.currentStatus().config.allowed_app_ids).toEqual(['com.apple.Safari']);
    expect(fake.currentStatus().config.file_roots).toEqual(['/Users/bas/Code']);
    expect(fake.currentStatus().config.shell_enabled).toBe(false);
    expect(fake.calls.some((c) => c.action === 'grant_shell')).toBe(false);
    expect(fake.calls.some((c) => c.action === 'revoke_shell')).toBe(false);
  });

  it('revokes live shell auto-approve when a restricted controller is re-paired as ask-before-each-command, and never sends revoke_shell when shell.enabled is false', async () => {
    const userDataDir = makeTempDir();
    const storagePath = makeTempDir();
    // (a) Restricted controller (NO saved Full Access consent) with live shell auto-approve
    const initialWithShell = makeBaseStatus({
      config: {
        state: 'ready',
        revision: 3,
        enabled: true,
        controllers: [
          {
            controller_key: 'ctrl-restricted',
            user_id: '@agent:mindroom.chat',
            device_id: 'D1',
            ed25519: 'k1',
            allowed_requester_ids: ['@bas:mindroom.chat'],
            allowed_agent_names: ['code'],
          },
        ],
        allowed_app_ids: ['com.apple.Safari'],
        file_roots: [],
        shell_enabled: true,
      },
      bridge: { state: 'control', active_action: null, last_error: null },
      shell: {
        enabled: true,
        ready: true,
        pending: null,
        auto_approve_remaining_seconds: 900,
        auto_approve_until_revoked: false,
        active_request_id: null,
        handles: [],
        controllers: {
          'ctrl-restricted': {
            auto_approve_remaining_seconds: 900,
            auto_approve_until_revoked: false,
          },
        },
      },
    });
    const fake1 = createFakeBridgeClient(initialWithShell);
    electronMocks.Tray.mockImplementation(function () {
      return makeFakeTrayInstance();
    });

    const access1 = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir,
      storagePath,
      preload: '/app/preload.cjs',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      createBridgeProcess: ({ onStatus }) => {
        fake1.setOnStatus(onStatus);
        return fake1.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    await access1.start();
    fake1.calls.length = 0;

    // Re-pair in restricted mode as "Ask before each command" (no shellAutoApproveSeconds).
    access1.noteGesture();
    const repaired = await access1.finishSetup({
      controllerKey: 'ctrl-restricted',
      mode: 'restricted',
      allowedAppIds: ['com.apple.Safari'],
      fileRoots: [],
      shellEnabled: true,
    });
    expect(repaired.ok).toBe(true);
    expect(fake1.calls).toEqual([
      { action: 'revoke_control', parameters: { controller_key: 'ctrl-restricted' } },
      { action: 'revoke_shell', parameters: { controller_key: 'ctrl-restricted' } },
      { action: 'request_permission', parameters: { permission: 'accessibility' } },
    ]);

    // (b) GUI-only bridge with shell.enabled = false: updateLimits and finishSetup must NOT send revoke_shell.
    const initialGuiOnly = makeBaseStatus({
      config: {
        state: 'ready',
        revision: 2,
        enabled: true,
        controllers: [
          {
            controller_key: 'ctrl-gui',
            user_id: '@agent:mindroom.chat',
            device_id: 'D2',
            ed25519: 'k2',
            allowed_requester_ids: ['@bas:mindroom.chat'],
            allowed_agent_names: ['gui'],
          },
        ],
        allowed_app_ids: ['com.apple.Safari'],
        file_roots: [],
        shell_enabled: false,
      },
      bridge: { state: 'observe_only', active_action: null, last_error: null },
    });
    const fake2 = createFakeBridgeClient(initialGuiOnly);
    const access2 = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir: makeTempDir(),
      storagePath: makeTempDir(),
      preload: '/app/preload.cjs',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      createBridgeProcess: ({ onStatus }) => {
        fake2.setOnStatus(onStatus);
        return fake2.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    await access2.start();
    fake2.calls.length = 0;

    access2.noteGesture();
    const updated = await access2.updateLimits({
      controllerKey: 'ctrl-gui',
      mode: 'restricted',
      allowedAppIds: ['com.apple.Safari'],
      shellEnabled: false,
      controlDurationSeconds: 300,
    });
    expect(updated.ok).toBe(true);
    expect(fake2.calls).toEqual([
      {
        action: 'grant_control',
        parameters: { duration_seconds: 300, controller_key: 'ctrl-gui' },
      },
    ]);

    fake2.calls.length = 0;
    access2.noteGesture();
    const finishGui = await access2.finishSetup({
      controllerKey: 'ctrl-gui',
      mode: 'restricted',
      allowedAppIds: ['com.apple.Safari'],
      shellEnabled: false,
    });
    expect(finishGui.ok).toBe(true);
    expect(fake2.calls).toEqual([
      { action: 'revoke_control', parameters: { controller_key: 'ctrl-gui' } },
      { action: 'request_permission', parameters: { permission: 'accessibility' } },
    ]);
  });

  it('rolls back newly-added controllers on pair or abortSetup failure while preserving already-paired controllers', async () => {
    const userDataDir = makeTempDir();
    const storagePath = makeTempDir();
    let now = 5_000_000;
    const fake = createFakeBridgeClient(makeBaseStatus());
    const panel = makeFakeBrowserWindow();
    electronMocks.BrowserWindow.mockImplementation(function () {
      return panel;
    });
    electronMocks.Tray.mockImplementation(function () {
      return makeFakeTrayInstance();
    });

    const access = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir,
      storagePath,
      preload: '/app/preload.cjs',
      isQuitting: () => false,
      now: () => now,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      createBridgeProcess: ({ onStatus }) => {
        fake.setOnStatus(onStatus);
        return fake.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    const mainFrame = { url: `${APP_ORIGIN}/`, origin: APP_ORIGIN };
    const mainWc = { mainFrame, isDestroyed: () => false } as unknown as Electron.WebContents;
    const mainEvent = { sender: mainWc, senderFrame: mainFrame };
    registerDesktopAccessHandlers(
      () => [mainWc],
      () => {
        const wc = access.shellApprovalContents();
        return wc ? [wc] : [];
      },
      access
    );
    const abortHandler = electronMocks.ipcHandlers.get('desktop:access-abort-setup');
    expect(abortHandler).toBeDefined();

    const pairReq = {
      controller: { userId: '@mindroom_writer:mindroom.chat', deviceId: 'W1', ed25519: 'kw1' },
      allowedRequesterIds: ['@bas:mindroom.chat'],
      allowedAgentNames: ['writer'],
      code: 'CODE-1',
    };

    // 1. Failed helper pair on a first-time controller rolls back via remove_controller.
    const originalRequest = fake.client.request;
    let failNextPair = true;
    fake.client.request = vi.fn(
      async (action: string, parameters: Record<string, unknown> = {}) => {
        if (action === 'pair' && failNextPair) {
          failNextPair = false;
          throw new DesktopHelperError('invalid_code', 'Pairing code expired.');
        }
        return originalRequest(action, parameters);
      }
    ) as DesktopBridgeClient['request'];

    access.noteGesture();
    const failedPair = await access.pair(pairReq);
    expect(failedPair).toEqual({
      ok: false,
      code: 'invalid_code',
      message: 'Pairing code expired.',
    });
    expect(fake.currentStatus().config.controllers).toEqual([]);

    // 2. Successful first-time pair followed by abortSetup removes the newly-added controller and clears setupAuth.
    access.noteGesture();
    const paired1 = await access.pair(pairReq);
    expect(paired1.ok).toBe(true);
    if (!paired1.ok) return;
    const key = paired1.value.controllerKey;
    expect(fake.currentStatus().config.controllers).toHaveLength(1);

    // Wrong controllerKey is refused and does not clear setupAuth.
    expect(await abortHandler?.(mainEvent, 'wrong-key')).toEqual({
      ok: false,
      code: 'NO_USER_GESTURE',
    });
    expect(fake.currentStatus().config.controllers).toHaveLength(1);

    // Correct controllerKey removes the newly-added controller and consumes setupAuth.
    const aborted1 = await abortHandler?.(mainEvent, key);
    expect(aborted1).toMatchObject({ ok: true });
    expect(fake.currentStatus().config.controllers).toEqual([]);
    expect(await access.abortSetup(key)).toEqual({ ok: false, code: 'NO_USER_GESTURE' });
    expect(await access.finishSetup({ controllerKey: key, mode: 'full' })).toEqual({
      ok: false,
      code: 'NO_USER_GESTURE',
    });

    // 3. Complete a full pairing so the controller already exists.
    access.noteGesture();
    const paired2 = await access.pair(pairReq);
    expect(paired2.ok).toBe(true);
    expect((await access.finishSetup({ controllerKey: key, mode: 'full' })).ok).toBe(true);
    expect(fake.currentStatus().config.controllers).toHaveLength(1);

    // Re-pair fails at helper pair RPC: existing controller MUST remain intact.
    fake.calls.length = 0;
    failNextPair = true;
    access.noteGesture();
    const failedRepair = await access.pair(pairReq);
    expect(failedRepair).toMatchObject({ ok: false, code: 'invalid_code' });
    expect(fake.currentStatus().config.controllers).toHaveLength(1);
    expect(fake.calls.some((c) => c.action === 'remove_controller')).toBe(false);

    // Re-pair succeeds at helper pair RPC, then abortSetup clears setupAuth WITHOUT removing existing controller.
    fake.calls.length = 0;
    access.noteGesture();
    expect((await access.pair(pairReq)).ok).toBe(true);
    const abortedRepair = await access.abortSetup(key);
    expect(abortedRepair).toMatchObject({ ok: true });
    expect(fake.currentStatus().config.controllers).toHaveLength(1);
    expect(fake.calls.some((c) => c.action === 'remove_controller')).toBe(false);
    expect(await access.finishSetup({ controllerKey: key, mode: 'full' })).toEqual({
      ok: false,
      code: 'NO_USER_GESTURE',
    });

    // Expired setupAuth cannot call abortSetup.
    access.noteGesture();
    expect((await access.pair(pairReq)).ok).toBe(true);
    now += 180_001;
    expect(await access.abortSetup(key)).toEqual({ ok: false, code: 'NO_USER_GESTURE' });
  });

  it('skips grant_control on a shell-only bridge and restores or applies grant_shell cleanly', async () => {
    const userDataDir = makeTempDir();
    const storagePath = makeTempDir();
    electronMocks.Tray.mockImplementation(function () {
      return makeFakeTrayInstance();
    });

    const shellOnlyStatus = makeBaseStatus({
      config: {
        state: 'ready',
        revision: 4,
        enabled: true,
        controllers: [
          {
            controller_key: 'ctrl-shell-only',
            pairing_id: 'pair-ctrl-shell-only',
            user_id: '@agent:mindroom.chat',
            device_id: 'DEV_SH',
            ed25519: 'ed_sh',
            allowed_requester_ids: ['@bas:mindroom.chat'],
            allowed_agent_names: ['shellbot'],
          },
        ],
        allowed_app_ids: [],
        file_roots: [],
        shell_enabled: true,
      },
      bridge: { state: 'stopped', active_action: null, last_error: null },
      shell: {
        enabled: true,
        ready: true,
        pending: null,
        auto_approve_remaining_seconds: 0,
        auto_approve_until_revoked: false,
        active_request_id: null,
        handles: [],
        controllers: {},
      },
    });
    seedFullConsent(userDataDir, shellOnlyStatus, 'ctrl-shell-only', 'ShellBot');
    const fake = createFakeBridgeClient(shellOnlyStatus);
    const baseRequest = fake.client.request;
    fake.client.request = vi.fn(async (action: string, params?: Record<string, unknown>) => {
      if (action === 'grant_control' && fake.currentStatus().config.allowed_app_ids.length === 0) {
        throw new DesktopHelperError('gui_unavailable', 'Desktop GUI is unavailable.');
      }
      return baseRequest(action, params);
    }) as typeof fake.client.request;

    const access = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir,
      storagePath,
      preload: '/app/preload.cjs',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      createBridgeProcess: ({ onStatus }) => {
        fake.setOnStatus(onStatus);
        return fake.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    // Boot auto-start restores grant_shell without calling grant_control.
    await access.start();
    expect(fake.calls.map((c) => c.action)).toEqual(['status', 'start', 'grant_shell']);
    expect(fake.calls[2]?.parameters).toEqual({
      until_revoked: true,
      controller_key: 'ctrl-shell-only',
    });

    // Restricted updateLimits on a shell-only bridge skips grant_control and applies grant_shell.
    fake.calls.length = 0;
    access.noteGesture();
    const updated = await access.updateLimits({
      controllerKey: 'ctrl-shell-only',
      mode: 'restricted',
      allowedAppIds: [],
      shellEnabled: true,
      controlDurationSeconds: 900,
      shellAutoApproveSeconds: 900,
    });
    expect(updated.ok).toBe(true);
    expect(fake.calls).toEqual([
      {
        action: 'grant_shell',
        parameters: { duration_seconds: 900, controller_key: 'ctrl-shell-only' },
      },
    ]);
  });

  it('preserves omitted app IDs and roots and replaces explicit ones in full finishSetup', async () => {
    const userDataDir = makeTempDir();
    const storagePath = makeTempDir();
    electronMocks.Tray.mockImplementation(function () {
      return makeFakeTrayInstance();
    });

    const existing = makeBaseStatus({
      config: {
        state: 'ready',
        revision: 2,
        enabled: true,
        controllers: [
          {
            controller_key: 'ctrl-full-roots',
            pairing_id: 'pair-ctrl-full-roots',
            user_id: '@agent:mindroom.chat',
            device_id: 'DEV_R',
            ed25519: 'ed_r',
            allowed_requester_ids: ['@bas:mindroom.chat'],
            allowed_agent_names: ['code'],
          },
        ],
        allowed_app_ids: ['com.apple.Safari'],
        file_roots: ['/Users/demo/old'],
        shell_enabled: true,
      },
      bridge: { state: 'control', active_action: null, last_error: null },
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
    });
    const fake = createFakeBridgeClient(existing);
    const access = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir,
      storagePath,
      preload: '/app/preload.cjs',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      createBridgeProcess: ({ onStatus }) => {
        fake.setOnStatus(onStatus);
        return fake.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    await access.start();
    fake.calls.length = 0;

    // Manage leaves the current apps and roots intact while enabling full-screen access.
    access.noteGesture();
    const preserved = await access.finishSetup({
      controllerKey: 'ctrl-full-roots',
      agentName: 'Code',
      mode: 'full',
    });
    expect(preserved.ok).toBe(true);
    expect(fake.currentStatus().config.allowed_app_ids).toEqual([
      'com.apple.Safari',
      'primary-screen',
    ]);
    expect(fake.currentStatus().config.file_roots).toEqual(['/Users/demo/old']);

    // Edit limits replaces both lists instead of unioning with the old ones.
    access.noteGesture();
    const replaced = await access.finishSetup({
      controllerKey: 'ctrl-full-roots',
      agentName: 'Code',
      mode: 'full',
      allowedAppIds: ['primary-screen'],
      fileRoots: ['/Users/demo/new'],
    });
    expect(replaced.ok).toBe(true);
    expect(fake.currentStatus().config.allowed_app_ids).toEqual(['primary-screen']);
    expect(fake.currentStatus().config.file_roots).toEqual(['/Users/demo/new']);
  });

  const makeAutoPermHarness = (opts?: {
    platform?: NodeJS.Platform;
    isTestHelper?: boolean;
    allowedAppIds?: string[];
    axTrusted?: boolean;
    screenRecording?: 'granted' | 'missing';
    diskScreenStatus?: string;
    fullConsent?: boolean;
  }) => {
    let now = 1_000_000;
    let axTrusted = opts?.axTrusted ?? false;
    const openExternal = vi.fn(async () => undefined);
    const userDataDir = makeTempDir();
    electronMocks.Tray.mockImplementation(function () {
      return makeFakeTrayInstance();
    });
    const fake = createFakeBridgeClient(
      makeBaseStatus({
        config: {
          state: 'ready',
          revision: 2,
          enabled: true,
          controllers: [
            {
              controller_key: 'ctrl-demo',
              pairing_id: 'pair-ctrl-demo',
              user_id: '@demo_agent:example.test',
              device_id: 'DEMO1',
              ed25519: 'demo-key',
              allowed_requester_ids: ['@demo_user:example.test'],
              allowed_agent_names: ['demo'],
            },
          ],
          allowed_app_ids: opts?.allowedAppIds ?? ['primary-screen'],
          file_roots: [],
          shell_enabled: true,
        },
        bridge: { state: 'observe_only', active_action: null, last_error: null },
        permissions: {
          accessibility: axTrusted ? 'granted' : 'missing',
          screen_recording: opts?.screenRecording ?? 'missing',
          gui_permissions_ready: axTrusted && opts?.screenRecording === 'granted',
        },
      })
    );
    if (opts?.fullConsent) {
      seedFullConsent(userDataDir, fake.currentStatus(), 'ctrl-demo', 'Demo');
    }
    const access = createDesktopAccess({
      platform: opts?.platform ?? 'darwin',
      arch: 'arm64',
      userDataDir,
      storagePath: makeTempDir(),
      preload: '/app/preload.cjs',
      isQuitting: () => false,
      isTestHelper: opts?.isTestHelper ?? false,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      now: () => now,
      isTrustedAccessibilityClient: () => axTrusted,
      getScreenMediaAccessStatus: () => opts?.diskScreenStatus ?? 'not-determined',
      openExternal,
      createBridgeProcess: ({ onStatus }) => {
        fake.setOnStatus(onStatus);
        return fake.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });
    return {
      access,
      fake,
      openExternal,
      setNow: (v: number) => (now = v),
      setAx: (v: boolean) => (axTrusted = v),
      permCalls: () => fake.calls.filter((c) => c.action === 'request_permission'),
    };
  };

  it('stages Accessibility then auto-advances one-shot to Screen Recording on finishSetup, and skips granted permissions', async () => {
    const h = makeAutoPermHarness({ axTrusted: false, screenRecording: 'missing' });
    h.access.noteGesture();
    expect((await h.access.finishSetup({ controllerKey: 'ctrl-demo', mode: 'full' })).ok).toBe(
      true
    );
    expect(h.permCalls()).toEqual([
      { action: 'request_permission', parameters: { permission: 'accessibility' } },
    ]);
    expect(h.openExternal).toHaveBeenCalledTimes(1);
    expect(h.openExternal).toHaveBeenCalledWith(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'
    );

    // Still missing -> does not advance; granted within 180 s -> advances once to Screen Recording.
    await h.access.getStatus();
    expect(h.permCalls()).toHaveLength(1);
    h.setAx(true);
    h.setNow(1_005_000);
    await h.access.getStatus();
    await vi.waitFor(() => expect(h.permCalls()).toHaveLength(2));
    expect(h.permCalls()[1]?.parameters).toEqual({ permission: 'screen_recording' });
    expect(h.openExternal).toHaveBeenLastCalledWith(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
    );
    // Automatic Screen Recording leaves relaunchRequired false if dismissed; manual click sets it true.
    const snap = await h.access.getStatus();
    expect(snap.ok && snap.value.relaunchRequired).toBe(false);
    // Strictly one-shot across further polls and status pushes.
    h.fake.pushStatus({
      permissions: {
        accessibility: 'granted',
        screen_recording: 'missing',
        gui_permissions_ready: false,
      },
    });
    await Promise.resolve();
    expect(h.permCalls()).toHaveLength(2);

    // Accessibility already granted -> straight to Screen Recording without trapping on Relaunch; manual click still sets relaunchRequired.
    const h2 = makeAutoPermHarness({ axTrusted: true, screenRecording: 'missing' });
    h2.access.noteGesture();
    const res2 = await h2.access.finishSetup({ controllerKey: 'ctrl-demo', mode: 'full' });
    expect(res2.ok && res2.value.relaunchRequired).toBe(false);
    expect(h2.permCalls()).toEqual([
      { action: 'request_permission', parameters: { permission: 'screen_recording' } },
    ]);
    h2.access.noteGesture();
    const manualRes = await h2.access.requestPermission('screen_recording');
    expect(manualRes.ok && manualRes.value.relaunchRequired).toBe(true);

    // Already granted on disk (relaunchRequired: true) -> skip reopening Screen Recording Settings.
    const hRelaunch = makeAutoPermHarness({
      axTrusted: true,
      screenRecording: 'missing',
      diskScreenStatus: 'granted',
    });
    hRelaunch.access.noteGesture();
    const resRelaunch = await hRelaunch.access.finishSetup({
      controllerKey: 'ctrl-demo',
      mode: 'full',
    });
    expect(resRelaunch.ok && resRelaunch.value.relaunchRequired).toBe(true);
    expect(hRelaunch.permCalls()).toEqual([]);
    expect(hRelaunch.openExternal).not.toHaveBeenCalled();

    const h3 = makeAutoPermHarness({ axTrusted: true, screenRecording: 'granted' });
    h3.access.noteGesture();
    expect((await h3.access.finishSetup({ controllerKey: 'ctrl-demo', mode: 'full' })).ok).toBe(
      true
    );
    expect(h3.permCalls()).toEqual([]);
    expect(h3.openExternal).not.toHaveBeenCalled();
  });

  it('handles updateLimits, helper-pushed auto-advance, TTL expiry, cancellations, errors, and platform/testHelper guards', async () => {
    // Shell-only finishSetup skips permissions; enabling GUI apps in updateLimits stages + auto-advances on helper push.
    const h = makeAutoPermHarness({ allowedAppIds: [] });
    h.access.noteGesture();
    expect(
      (
        await h.access.finishSetup({
          controllerKey: 'ctrl-demo',
          mode: 'restricted',
          allowedAppIds: [],
        })
      ).ok
    ).toBe(true);
    expect(h.permCalls()).toEqual([]);

    h.access.noteGesture();
    expect(
      (
        await h.access.updateLimits({
          controllerKey: 'ctrl-demo',
          mode: 'restricted',
          allowedAppIds: ['com.example.Browser'],
        })
      ).ok
    ).toBe(true);
    expect(h.permCalls().map((c) => c.parameters)).toEqual([{ permission: 'accessibility' }]);

    h.setAx(true);
    h.fake.pushStatus({
      permissions: {
        accessibility: 'granted',
        screen_recording: 'missing',
        gui_permissions_ready: false,
      },
    });
    await vi.waitFor(() => expect(h.permCalls()).toHaveLength(2));
    expect(h.permCalls()[1]?.parameters).toEqual({ permission: 'screen_recording' });

    // Folder-only save on an already-full controller neither prompts nor arms auto-advance; upgrading restricted -> full does.
    const fullH = makeAutoPermHarness({ fullConsent: true });
    fullH.access.noteGesture();
    expect(
      (
        await fullH.access.updateLimits({
          controllerKey: 'ctrl-demo',
          mode: 'full',
          fileRoots: ['/Users/demo/Projects'],
        })
      ).ok
    ).toBe(true);
    expect(fullH.permCalls()).toEqual([]);
    expect(fullH.openExternal).not.toHaveBeenCalled();
    fullH.setAx(true);
    await fullH.access.getStatus();
    await Promise.resolve();
    expect(fullH.permCalls()).toEqual([]);

    const upgradeH = makeAutoPermHarness({ allowedAppIds: ['com.example.Browser'] });
    upgradeH.access.noteGesture();
    expect(
      (await upgradeH.access.updateLimits({ controllerKey: 'ctrl-demo', mode: 'full' })).ok
    ).toBe(true);
    expect(upgradeH.permCalls().map((c) => c.parameters)).toEqual([
      { permission: 'accessibility' },
    ]);

    // Expiry (180 s), stop(), revokeAll(), removeController(), and clearing GUI apps all cancel auto-advance.
    for (const cancel of ['expire', 'stop', 'revokeAll', 'removeController', 'clearGui'] as const) {
      const c = makeAutoPermHarness();
      c.access.noteGesture();
      expect((await c.access.finishSetup({ controllerKey: 'ctrl-demo', mode: 'full' })).ok).toBe(
        true
      );
      if (cancel === 'expire') c.setNow(1_180_000);
      else if (cancel === 'stop') await c.access.stop();
      else if (cancel === 'revokeAll') {
        c.access.noteGesture();
        await c.access.revokeAll();
      } else if (cancel === 'removeController') {
        c.access.noteGesture();
        await c.access.removeController('ctrl-demo');
      } else {
        c.access.noteGesture();
        await c.access.updateLimits({
          controllerKey: 'ctrl-demo',
          mode: 'restricted',
          allowedAppIds: [],
        });
      }
      c.setAx(true);
      await c.access.getStatus();
      await Promise.resolve();
      expect(c.permCalls()).toHaveLength(1);
    }

    // Permission prompt failure never fails setup and does not open System Settings or arm auto-advance.
    const errH = makeAutoPermHarness();
    const baseImpl = vi.mocked(errH.fake.client.request).getMockImplementation()!;
    vi.mocked(errH.fake.client.request).mockImplementation(async (action, params, timeoutMs) => {
      if (action === 'request_permission') {
        throw new DesktopHelperError('permission_failed', 'Prompt unavailable.');
      }
      return baseImpl(action, params, timeoutMs);
    });
    errH.access.noteGesture();
    expect((await errH.access.finishSetup({ controllerKey: 'ctrl-demo', mode: 'full' })).ok).toBe(
      true
    );
    expect(errH.openExternal).not.toHaveBeenCalled();

    // Non-darwin and isTestHelper never auto-request permissions.
    for (const guard of [{ platform: 'linux' as const }, { isTestHelper: true }]) {
      const g = makeAutoPermHarness(guard);
      g.access.noteGesture();
      expect((await g.access.finishSetup({ controllerKey: 'ctrl-demo', mode: 'full' })).ok).toBe(
        true
      );
      expect(g.permCalls()).toEqual([]);
      expect(g.openExternal).not.toHaveBeenCalled();
    }
  });
});

describe('shell decision IPC', () => {
  it('accepts an optional non-empty approvalId', () => {
    const request = { commandId: 'command-1', approved: true };
    expect(parseDecideShellRequest(request)).toEqual({ ...request, autoApproveSeconds: 0 });
    const withApproval = { ...request, approvalId: 'approval-1' };
    expect(parseDecideShellRequest(withApproval)).toEqual({
      ...withApproval,
      autoApproveSeconds: 0,
    });
    for (const approvalId of ['', ' ', 42, null]) {
      expect(parseDecideShellRequest({ ...request, approvalId })).toBeUndefined();
    }
  });
});

describe('desktop browser config IPC and policy', () => {
  it('validates setBrowserConfig IPC payloads strictly including loopback-only CDP URLs', () => {
    expect(parseBrowserConfigRequest({ enabled: true })).toEqual({ enabled: true });
    expect(
      parseBrowserConfigRequest({
        enabled: true,
        mode: 'cdp',
        cdpUrl: ' http://127.0.0.1:9222 ',
      })
    ).toEqual({
      enabled: true,
      mode: 'cdp',
      cdpUrl: 'http://127.0.0.1:9222',
    });
    expect(
      parseBrowserConfigRequest({
        enabled: true,
        mode: 'cdp',
        cdpUrl: 'ws://localhost:9222/devtools/browser/abc',
      })
    ).toEqual({
      enabled: true,
      mode: 'cdp',
      cdpUrl: 'ws://localhost:9222/devtools/browser/abc',
    });
    expect(
      parseBrowserConfigRequest({
        enabled: true,
        mode: 'cdp',
        cdpUrl: 'http://[::1]:9222',
      })
    ).toEqual({
      enabled: true,
      mode: 'cdp',
      cdpUrl: 'http://[::1]:9222',
    });
    expect(
      parseBrowserConfigRequest({
        enabled: false,
        mode: 'profile',
        cdpUrl: null,
        allowLoopback: false,
      })
    ).toEqual({
      enabled: false,
      mode: 'profile',
      cdpUrl: null,
      allowLoopback: false,
    });
    expect(parseBrowserConfigRequest({ enabled: true, allowLoopback: true })).toEqual({
      enabled: true,
      allowLoopback: true,
    });

    for (const invalid of [
      null,
      {},
      { enabled: 'yes' },
      { enabled: true, mode: 'unknown' },
      { enabled: true, allowLoopback: null },
      { enabled: true, allowLoopback: 'true' },
      { enabled: true, allowLoopback: 1 },
      { enabled: true, mode: 'cdp', cdpUrl: 'file:///etc/passwd' },
      { enabled: true, mode: 'cdp', cdpUrl: 'http://example.com:9222' },
      { enabled: true, mode: 'cdp', cdpUrl: 'http://0.0.0.0:9222' },
      { enabled: true, mode: 'cdp', cdpUrl: 'http://192.168.1.10:9222' },
      { enabled: true, mode: 'cdp', cdpUrl: 'http://localhost.evil.com:9222' },
      { enabled: true, mode: 'cdp', cdpUrl: 'http://user:pass@127.0.0.1:9222' },
      { enabled: true, mode: 'cdp', cdpUrl: '   ' },
      { enabled: true, executablePath: '/Applications/Google Chrome.app' },
      { enabled: true, userDataDir: '/tmp/profile' },
      { enabled: true, extra: 1 },
    ]) {
      expect(parseBrowserConfigRequest(invalid)).toBeUndefined();
    }
  });

  it('serializes set_browser_config with stop/restart/restore when bridge is running, plus browser_connect and browser_disconnect', async () => {
    const userDataDir = makeTempDir();

    const initial = makeBaseStatus({
      config: {
        state: 'ready',
        revision: 4,
        enabled: true,
        controllers: [
          {
            controller_key: 'ctrl-browser',
            pairing_id: 'pair-ctrl-browser',
            user_id: '@mindroom_code:mindroom.chat',
            device_id: 'DEV1',
            ed25519: 'ed1',
            allowed_requester_ids: ['@bas:mindroom.chat'],
            allowed_agent_names: ['code'],
          },
        ],
        allowed_app_ids: ['primary-screen'],
        file_roots: [],
        shell_enabled: true,
      },
      bridge: { state: 'control', active_action: null, last_error: null },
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
      browser: {
        configured: false,
        mode: 'profile',
        cdp_url: null,
        allow_loopback: null,
        executable_path: '/Applications/Chromium.app/Contents/MacOS/Chromium',
        user_data_dir: null,
        runtime: 'available',
        extension: 'disabled',
        reconnect_token_configured: false,
        last_error: null,
        stable_targeting: false,
        extensionPeer: null,
      },
    });
    seedFullConsent(userDataDir, initial, 'ctrl-browser', 'code');
    const fake = createFakeBridgeClient(initial);
    const access = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir,
      preload: '/fake/preload.js',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      createBridgeProcess: ({ onStatus }) => {
        fake.setOnStatus(onStatus);
        return fake.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    const mainFrame = { url: `${APP_ORIGIN}/`, origin: APP_ORIGIN };
    const mainWc = { mainFrame, isDestroyed: () => false } as unknown as Electron.WebContents;
    const mainEvent = { sender: mainWc, senderFrame: mainFrame };
    registerDesktopAccessHandlers(
      () => [mainWc],
      () => [],
      access
    );

    const setHandler = electronMocks.ipcHandlers.get('desktop:access-set-browser-config');
    const connectHandler = electronMocks.ipcHandlers.get('desktop:access-browser-connect');
    const disconnectHandler = electronMocks.ipcHandlers.get('desktop:access-browser-disconnect');
    expect(setHandler).toBeDefined();
    expect(connectHandler).toBeDefined();
    expect(disconnectHandler).toBeDefined();

    await access.start();
    fake.calls.length = 0;

    // Missing gesture is rejected.
    expect(await setHandler?.(mainEvent, { enabled: true, mode: 'cdp' })).toEqual({
      ok: false,
      code: 'NO_USER_GESTURE',
    });

    // Invalid payload fails IPC parsing without consuming gesture.
    access.noteGesture();
    expect(
      await setHandler?.(mainEvent, { enabled: true, mode: 'cdp', cdpUrl: 'javascript:alert(1)' })
    ).toEqual({
      ok: false,
      code: 'BAD_ARGUMENTS',
    });

    // Valid setBrowserConfig saves mode and URL with the existing executable, then restores live grants.
    const saved = (await setHandler?.(mainEvent, {
      enabled: true,
      mode: 'cdp',
      cdpUrl: 'http://127.0.0.1:9222',
    })) as { ok: true; value: { status: DesktopAccessHelperStatus } };
    expect(saved.ok).toBe(true);
    expect(saved.value.status.browser).toMatchObject({
      configured: true,
      mode: 'cdp',
      cdp_url: 'http://127.0.0.1:9222',
      executable_path: '/Applications/Chromium.app/Contents/MacOS/Chromium',
      extension: 'disconnected',
    });

    const actions = fake.calls.map((c) => c.action);
    expect(actions).toEqual([
      'stop',
      'set_browser_config',
      'start',
      'grant_control',
      'grant_shell',
    ]);
    expect(fake.calls[1]?.parameters).toEqual({
      expected_revision: 4,
      browser: {
        enabled: true,
        executable_path: '/Applications/Chromium.app/Contents/MacOS/Chromium',
        user_data_dir: null,
        mode: 'cdp',
        cdp_url: 'http://127.0.0.1:9222',
      },
    });

    // Connect and disconnect call browser_connect and browser_disconnect with empty params.
    access.noteGesture();
    const connected = (await connectHandler?.(mainEvent)) as {
      ok: true;
      value: { status: DesktopAccessHelperStatus };
    };
    expect(connected.ok).toBe(true);
    expect(connected.value.status.browser?.extension).toBe('connected');

    access.noteGesture();
    const disconnected = (await disconnectHandler?.(mainEvent)) as {
      ok: true;
      value: { status: DesktopAccessHelperStatus };
    };
    expect(disconnected.ok).toBe(true);
    expect(disconnected.value.status.browser?.extension).toBe('disconnected');
    expect(fake.calls.slice(-2)).toEqual([
      { action: 'browser_connect', parameters: {} },
      { action: 'browser_disconnect', parameters: {} },
    ]);
  });

  it('gracefully degrades to legacy set_browser_config payload when helper lacks mode or rejects unsupported fields', async () => {
    const userDataDir = makeTempDir();
    const initial = makeBaseStatus({
      config: {
        state: 'ready',
        revision: 2,
        enabled: true,
        controllers: [],
        allowed_app_ids: ['primary-screen'],
        file_roots: [],
        shell_enabled: false,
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
        extensionPeer: null,
      },
    });
    const fake = createFakeBridgeClient(initial);
    const originalRequest = fake.client.request;
    fake.client.request = vi.fn(
      async (action: string, parameters: Record<string, unknown> = {}) => {
        if (action === 'set_browser_config') {
          const browser = parameters.browser as Record<string, unknown>;
          if ('mode' in browser || 'cdp_url' in browser) {
            fake.calls.push({ action, parameters: structuredClone(parameters) });
            throw new DesktopHelperError(
              'invalid_request',
              'Action parameters are missing or unsupported.'
            );
          }
        }
        return originalRequest(action, parameters);
      }
    ) as DesktopBridgeClient['request'];

    const access = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir,
      preload: '/fake/preload.js',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      createBridgeProcess: ({ onStatus }) => {
        fake.setOnStatus(onStatus);
        return fake.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    access.noteGesture();
    const res = await access.setBrowserConfig({ enabled: true, mode: 'cdp', cdpUrl: null });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.status?.browser?.configured).toBe(true);
      // After unsupported-field fallback, snapshot degrades mode to null so UI falls back cleanly.
      expect(res.value.status?.browser?.mode).toBeNull();
    }

    const browserCalls = fake.calls.filter((c) => c.action === 'set_browser_config');
    expect(browserCalls).toHaveLength(2);
    expect(browserCalls[0]?.parameters).toEqual({
      expected_revision: 2,
      browser: {
        enabled: true,
        executable_path: null,
        user_data_dir: null,
        mode: 'cdp',
        cdp_url: null,
      },
    });
    expect(browserCalls[1]?.parameters).toEqual({
      expected_revision: 2,
      browser: {
        enabled: true,
        executable_path: null,
        user_data_dir: null,
      },
    });

    // Subsequent toggle skips sending mode/cdp_url and keeps mode degraded to null.
    access.noteGesture();
    const offRes = await access.setBrowserConfig({ enabled: false });
    expect(offRes.ok).toBe(true);
    if (offRes.ok) {
      expect(offRes.value.status?.browser?.configured).toBe(false);
      expect(offRes.value.status?.browser?.mode).toBeNull();
    }
    const statusAfter = await access.getStatus();
    expect(statusAfter.ok).toBe(true);
    if (statusAfter.ok) {
      expect(statusAfter.value.status?.browser?.mode).toBeNull();
    }
    const allBrowserCalls = fake.calls.filter((c) => c.action === 'set_browser_config');
    expect(allBrowserCalls).toHaveLength(3);
    expect(allBrowserCalls[2]?.parameters).toEqual({
      expected_revision: 3,
      browser: {
        enabled: false,
        executable_path: null,
        user_data_dir: null,
      },
    });
  });

  it('sends only legacy browser fields when helper status does not advertise mode', async () => {
    const userDataDir = makeTempDir();
    const initial = makeBaseStatus({
      config: {
        state: 'ready',
        revision: 7,
        enabled: true,
        controllers: [],
        allowed_app_ids: ['primary-screen'],
        file_roots: [],
        shell_enabled: false,
      },
      browser: {
        configured: false,
        mode: null,
        cdp_url: null,
        allow_loopback: null,
        executable_path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        user_data_dir: '/Users/alice/Profile',
        runtime: 'available',
        extension: 'disabled',
        reconnect_token_configured: false,
        last_error: null,
        stable_targeting: false,
        extensionPeer: null,
      },
    });
    const fake = createFakeBridgeClient(initial);
    const access = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir,
      preload: '/fake/preload.js',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      createBridgeProcess: ({ onStatus }) => {
        fake.setOnStatus(onStatus);
        return fake.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    access.noteGesture();
    const res = await access.setBrowserConfig({ enabled: true });
    expect(res.ok).toBe(true);
    expect(fake.calls).toEqual([
      {
        action: 'set_browser_config',
        parameters: {
          expected_revision: 7,
          browser: {
            enabled: true,
            executable_path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            user_data_dir: '/Users/alice/Profile',
          },
        },
      },
    ]);
  });

  const setupBrowserAccess = (
    revision: number,
    browserOverrides: Partial<NonNullable<DesktopAccessHelperStatus['browser']>>
  ) => {
    const initial = makeBaseStatus({
      config: {
        state: 'ready',
        revision,
        enabled: true,
        controllers: [],
        allowed_app_ids: ['primary-screen'],
        file_roots: [],
        shell_enabled: false,
      },
      browser: { ...makeBaseStatus().browser!, ...browserOverrides },
    });
    const fake = createFakeBridgeClient(initial);
    const access = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir: makeTempDir(),
      preload: '/fake/preload.js',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      createBridgeProcess: ({ onStatus }) => {
        fake.setOnStatus(onStatus);
        return fake.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });
    return { fake, access };
  };

  it('sends allow_loopback, preserves it across partial updates, and rejects invalid IPC values', async () => {
    const { fake, access } = setupBrowserAccess(5, {
      configured: true,
      mode: 'cdp',
      cdp_url: 'http://127.0.0.1:9222',
      allow_loopback: false,
      extension: 'disconnected',
    });
    const mainFrame = { url: `${APP_ORIGIN}/`, origin: APP_ORIGIN };
    const mainWc = { mainFrame, isDestroyed: () => false } as unknown as Electron.WebContents;
    const mainEvent = { sender: mainWc, senderFrame: mainFrame };
    registerDesktopAccessHandlers(
      () => [mainWc],
      () => [],
      access
    );
    const setHandler = electronMocks.ipcHandlers.get('desktop:access-set-browser-config');

    // Invalid non-boolean allowLoopback fails IPC parsing without consuming gesture.
    access.noteGesture();
    expect(await setHandler?.(mainEvent, { enabled: true, allowLoopback: 'yes' })).toEqual({
      ok: false,
      code: 'BAD_ARGUMENTS',
    });

    const enabledRes = (await setHandler?.(mainEvent, {
      enabled: true,
      allowLoopback: true,
    })) as { ok: true; value: { status: DesktopAccessHelperStatus } };
    expect(enabledRes.ok).toBe(true);
    expect(enabledRes.value.status.browser).toMatchObject({
      mode: 'cdp',
      cdp_url: 'http://127.0.0.1:9222',
      allow_loopback: true,
    });

    // Partial update preserves allow_loopback: true.
    access.noteGesture();
    const switchedRes = (await setHandler?.(mainEvent, {
      enabled: true,
      mode: 'extension',
      cdpUrl: null,
    })) as { ok: true; value: { status: DesktopAccessHelperStatus } };
    expect(switchedRes.ok).toBe(true);
    expect(switchedRes.value.status.browser).toMatchObject({
      mode: 'extension',
      cdp_url: null,
      allow_loopback: true,
    });

    expect(fake.calls.map((c) => c.parameters)).toEqual([
      {
        expected_revision: 5,
        browser: {
          enabled: true,
          executable_path: null,
          user_data_dir: null,
          mode: 'cdp',
          cdp_url: 'http://127.0.0.1:9222',
          allow_loopback: true,
        },
      },
      {
        expected_revision: 6,
        browser: {
          enabled: true,
          executable_path: null,
          user_data_dir: null,
          mode: 'extension',
          cdp_url: null,
          allow_loopback: true,
        },
      },
    ]);
  });

  it('rejects explicit allowLoopback updates when helper does not advertise allow_loopback and omits it on non-loopback updates', async () => {
    const initial = makeBaseStatus({
      config: {
        state: 'ready',
        revision: 3,
        enabled: true,
        controllers: [],
        allowed_app_ids: ['primary-screen'],
        file_roots: [],
        shell_enabled: false,
      },
      bridge: { state: 'control', active_action: null, last_error: null },
      browser: {
        ...makeBaseStatus().browser!,
        configured: true,
        mode: 'cdp',
        cdp_url: 'http://127.0.0.1:9222',
        allow_loopback: null,
        extension: 'disconnected',
      },
    });
    const fake = createFakeBridgeClient(initial);
    const access = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir: makeTempDir(),
      preload: '/fake/preload.js',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      createBridgeProcess: ({ onStatus }) => {
        fake.setOnStatus(onStatus);
        return fake.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    // Stale explicit allowLoopback request fails before stopping the running bridge.
    access.noteGesture();
    const rejected = await access.setBrowserConfig({ enabled: true, allowLoopback: true });
    expect(rejected).toEqual({
      ok: false,
      code: 'UNSUPPORTED',
      message: 'Update MindRoom Desktop Helper to configure localhost and loopback browser access.',
    });
    expect(fake.calls).toEqual([]);

    // Non-loopback update still succeeds without sending allow_loopback.
    access.noteGesture();
    const nextRes = await access.setBrowserConfig({ enabled: true, mode: 'profile', cdpUrl: null });
    expect(nextRes.ok).toBe(true);
    if (nextRes.ok) {
      expect(nextRes.value.status?.browser).toMatchObject({
        mode: 'profile',
        cdp_url: null,
        allow_loopback: null,
      });
    }
    expect(fake.calls.map((c) => c.action)).toEqual(['stop', 'set_browser_config', 'start']);
    expect(fake.calls[1]?.parameters).toEqual({
      expected_revision: 3,
      browser: {
        enabled: true,
        executable_path: null,
        user_data_dir: null,
        mode: 'profile',
        cdp_url: null,
      },
    });
  });

  it('restarts a running bridge and restores live grants when toggling allowLoopback', async () => {
    const userDataDir = makeTempDir();

    const initial = makeBaseStatus({
      config: {
        state: 'ready',
        revision: 8,
        enabled: true,
        controllers: [
          {
            controller_key: 'ctrl-loopback',
            pairing_id: 'pair-ctrl-loopback',
            user_id: '@mindroom_code:mindroom.chat',
            device_id: 'DEV1',
            ed25519: 'ed1',
            allowed_requester_ids: ['@bas:mindroom.chat'],
            allowed_agent_names: ['code'],
          },
        ],
        allowed_app_ids: ['primary-screen'],
        file_roots: [],
        shell_enabled: true,
      },
      bridge: { state: 'control', active_action: null, last_error: null },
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
      browser: {
        ...makeBaseStatus().browser!,
        configured: true,
        mode: 'cdp',
        cdp_url: 'http://127.0.0.1:9222',
        allow_loopback: false,
        executable_path: '/Applications/Chromium.app/Contents/MacOS/Chromium',
        extension: 'disconnected',
      },
    });
    seedFullConsent(userDataDir, initial, 'ctrl-loopback', 'code');
    const fake = createFakeBridgeClient(initial);
    const access = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir,
      preload: '/fake/preload.js',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      createBridgeProcess: ({ onStatus }) => {
        fake.setOnStatus(onStatus);
        return fake.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    await access.start();
    fake.calls.length = 0;
    access.noteGesture();
    const res = await access.setBrowserConfig({ enabled: true, allowLoopback: true });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.status?.bridge.state).toBe('control');
      expect(res.value.status?.browser).toMatchObject({
        configured: true,
        mode: 'cdp',
        cdp_url: 'http://127.0.0.1:9222',
        allow_loopback: true,
        executable_path: '/Applications/Chromium.app/Contents/MacOS/Chromium',
        extension: 'disconnected',
      });
    }

    expect(fake.calls.map((c) => c.action)).toEqual([
      'stop',
      'set_browser_config',
      'start',
      'grant_control',
      'grant_shell',
    ]);
    expect(fake.calls[1]?.parameters).toEqual({
      expected_revision: 8,
      browser: {
        enabled: true,
        executable_path: '/Applications/Chromium.app/Contents/MacOS/Chromium',
        user_data_dir: null,
        mode: 'cdp',
        cdp_url: 'http://127.0.0.1:9222',
        allow_loopback: true,
      },
    });
    expect(fake.calls[3]?.parameters).toMatchObject({ controller_key: 'ctrl-loopback' });
    expect(fake.calls[4]?.parameters).toMatchObject({ controller_key: 'ctrl-loopback' });
  });

  it('keeps extension sync opt-in until extension mode is enabled or desktop:access-open-extension-dir is invoked', async () => {
    const root = makeTempDir();
    const userDataDir = path.join(root, 'userData');
    const homeDir = path.join(root, 'home');
    const applicationsDir = path.join(root, 'Applications');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(path.join(applicationsDir, 'Brave Browser.app'), { recursive: true });

    const helperContents = path.join(root, 'MindRoom Desktop Helper.app', 'Contents');
    const helperPath = path.join(helperContents, 'MacOS', 'MindRoom Desktop Helper');
    const bundledExtDir = path.join(helperContents, 'Resources', 'browser-extension');
    fs.mkdirSync(path.dirname(helperPath), { recursive: true });
    fs.writeFileSync(helperPath, '#!/bin/sh\n', { mode: 0o755 });
    fs.mkdirSync(bundledExtDir, { recursive: true });
    const testKey = Buffer.from('desktop-access-test-extension-key').toString('base64');
    const testExtensionId = deriveExtensionIdFromManifestKey(testKey)!;
    fs.writeFileSync(
      path.join(bundledExtDir, 'manifest.json'),
      `${JSON.stringify({ manifest_version: 3, name: 'MindRoom', key: testKey, version: '1.2.3' })}\n`,
      'utf8'
    );

    const braveManifestPath = path.join(
      homeDir,
      'Library',
      'Application Support',
      'BraveSoftware',
      'Brave-Browser',
      'NativeMessagingHosts',
      `${NATIVE_MESSAGING_HOST_NAME}.json`
    );
    const expectedExtDir = path.join(
      homeDir,
      'Library',
      'Application Support',
      'MindRoom',
      'browser-extension'
    );

    const openPath = vi.fn(async () => '');
    const fake = createFakeBridgeClient(makeBaseStatus());
    const access = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir,
      homeDir,
      applicationsDir,
      openPath,
      inspectBrowserExtension: (resolved) =>
        inspectBrowserExtensionAvailability(resolved, {
          platform: 'darwin',
          homeDir,
          applicationsDir,
          expectedExtensionId: testExtensionId,
        }),
      ensureBrowserExtension: (resolved) =>
        ensureBrowserExtensionInstalled(resolved, {
          platform: 'darwin',
          homeDir,
          applicationsDir,
          expectedExtensionId: testExtensionId,
        }),
      preload: '/fake/preload.js',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: helperPath },
      createBridgeProcess: ({ onStatus }) => {
        fake.setOnStatus(onStatus);
        return fake.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    const mainFrame = { url: `${APP_ORIGIN}/`, origin: APP_ORIGIN };
    const mainWc = { mainFrame, isDestroyed: () => false } as unknown as Electron.WebContents;
    const mainEvent = { sender: mainWc, senderFrame: mainFrame };
    const rogueWc = {
      mainFrame: { url: 'https://evil.example/', origin: 'https://evil.example' },
      isDestroyed: () => false,
    } as unknown as Electron.WebContents;
    registerDesktopAccessHandlers(
      () => [mainWc],
      () => [],
      access
    );

    const openHandler = electronMocks.ipcHandlers.get('desktop:access-open-extension-dir');
    expect(openHandler).toBeDefined();

    // Launch and status refresh while Browser Control is disabled report availability without writing files or manifests.
    await access.start();
    const statusBefore = await access.getStatus();
    expect(statusBefore.ok).toBe(true);
    if (!statusBefore.ok) throw new Error('expected ok');
    expect(statusBefore.value.browserExtension).toEqual({
      extensionId: testExtensionId,
      extensionDir: expectedExtDir,
      bundledVersion: '1.2.3',
      installed: true,
      installedManifestBrowsers: [],
      syncError: null,
    });
    expect(fs.existsSync(expectedExtDir)).toBe(false);
    expect(fs.existsSync(braveManifestPath)).toBe(false);

    // Enabling Browser Control in profile mode still does not write extension files or manifests.
    access.noteGesture();
    const profileEnabled = await access.setBrowserConfig({ enabled: true, mode: 'profile' });
    expect(profileEnabled.ok).toBe(true);
    expect(fs.existsSync(expectedExtDir)).toBe(false);
    expect(fs.existsSync(braveManifestPath)).toBe(false);

    // Enabling extension mode via setBrowserConfig opts in and syncs extension files + Native Messaging manifests.
    access.noteGesture();
    const extEnabled = await access.setBrowserConfig({ enabled: true, mode: 'extension' });
    expect(extEnabled.ok).toBe(true);
    if (!extEnabled.ok) throw new Error('expected ok');
    expect(extEnabled.value.browserExtension).toEqual({
      extensionId: testExtensionId,
      extensionDir: expectedExtDir,
      bundledVersion: '1.2.3',
      installed: true,
      installedManifestBrowsers: ['Brave'],
      syncError: null,
    });
    expect(fs.existsSync(path.join(expectedExtDir, 'manifest.json'))).toBe(true);
    expect(fs.existsSync(braveManifestPath)).toBe(true);

    // Subsequent status tick reuses cached sync instead of re-writing deleted files.
    fs.rmSync(expectedExtDir, { recursive: true, force: true });
    const statusCached = await access.getStatus();
    expect(statusCached.ok && statusCached.value.browserExtension?.installed).toBe(true);
    expect(fs.existsSync(expectedExtDir)).toBe(false);

    // IPC rejects unauthorized sender, unexpected args, and missing user gesture.
    expect(await openHandler?.({ sender: rogueWc, senderFrame: rogueWc.mainFrame })).toEqual({
      ok: false,
      code: 'FORBIDDEN',
    });
    expect(await openHandler?.(mainEvent, 'extra-arg')).toEqual({
      ok: false,
      code: 'BAD_ARGUMENTS',
    });
    expect(await openHandler?.(mainEvent)).toEqual({
      ok: false,
      code: 'NO_USER_GESTURE',
    });

    // Authorized click re-syncs extension files (recreating deleted folder) and opens via openPath.
    access.noteGesture();
    const opened = await openHandler?.(mainEvent);
    expect(opened).toEqual({
      ok: true,
      value: { ok: true, extensionDir: expectedExtDir },
    });
    expect(fs.existsSync(path.join(expectedExtDir, 'manifest.json'))).toBe(true);
    expect(openPath).toHaveBeenCalledWith(expectedExtDir);

    // Non-empty shell.openPath error string surfaces cleanly as ok: false.
    openPath.mockResolvedValueOnce('Finder could not open folder');
    access.noteGesture();
    expect(await openHandler?.(mainEvent)).toEqual({
      ok: true,
      value: { ok: false, extensionDir: expectedExtDir, error: 'Finder could not open folder' },
    });
  });

  it('writes files and manifests when desktop:access-open-extension-dir is invoked before Browser Control is enabled', async () => {
    const root = makeTempDir();
    const userDataDir = path.join(root, 'userData');
    const homeDir = path.join(root, 'home');
    const applicationsDir = path.join(root, 'Applications');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(path.join(applicationsDir, 'Brave Browser.app'), { recursive: true });

    const helperContents = path.join(root, 'MindRoom Desktop Helper.app', 'Contents');
    const helperPath = path.join(helperContents, 'MacOS', 'MindRoom Desktop Helper');
    const bundledExtDir = path.join(helperContents, 'Resources', 'browser-extension');
    fs.mkdirSync(path.dirname(helperPath), { recursive: true });
    fs.writeFileSync(helperPath, '#!/bin/sh\n', { mode: 0o755 });
    fs.mkdirSync(bundledExtDir, { recursive: true });
    const testKey = Buffer.from('desktop-access-open-first-key').toString('base64');
    const testExtensionId = deriveExtensionIdFromManifestKey(testKey)!;
    fs.writeFileSync(
      path.join(bundledExtDir, 'manifest.json'),
      `${JSON.stringify({ manifest_version: 3, name: 'MindRoom', key: testKey })}\n`,
      'utf8'
    );

    const openPath = vi.fn(async () => '');
    const fake = createFakeBridgeClient(makeBaseStatus());
    const access = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir,
      homeDir,
      applicationsDir,
      openPath,
      inspectBrowserExtension: (resolved) =>
        inspectBrowserExtensionAvailability(resolved, {
          platform: 'darwin',
          homeDir,
          applicationsDir,
          expectedExtensionId: testExtensionId,
        }),
      ensureBrowserExtension: (resolved) =>
        ensureBrowserExtensionInstalled(resolved, {
          platform: 'darwin',
          homeDir,
          applicationsDir,
          expectedExtensionId: testExtensionId,
        }),
      preload: '/fake/preload.js',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: helperPath },
      createBridgeProcess: ({ onStatus }) => {
        fake.setOnStatus(onStatus);
        return fake.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    const braveManifestPath = path.join(
      homeDir,
      'Library',
      'Application Support',
      'BraveSoftware',
      'Brave-Browser',
      'NativeMessagingHosts',
      `${NATIVE_MESSAGING_HOST_NAME}.json`
    );
    expect(fs.existsSync(braveManifestPath)).toBe(false);

    access.noteGesture();
    const res = await access.openBrowserExtensionDir();
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.ok).toBe(true);
      expect(fs.existsSync(path.join(res.value.extensionDir, 'manifest.json'))).toBe(true);
      expect(openPath).toHaveBeenCalledWith(res.value.extensionDir);
    }
    expect(fs.existsSync(braveManifestPath)).toBe(true);
  });

  it('returns not-installed browserExtension and refuses to open folder when helper lacks bundled extension', async () => {
    const root = makeTempDir();
    const userDataDir = path.join(root, 'userData');
    const homeDir = path.join(root, 'home');
    fs.mkdirSync(userDataDir, { recursive: true });
    const openPath = vi.fn(async () => '');
    const fake = createFakeBridgeClient(makeBaseStatus());
    const access = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir,
      homeDir,
      applicationsDir: path.join(root, 'Applications'),
      openPath,
      preload: '/fake/preload.js',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: path.join(root, 'old-helper') },
      createBridgeProcess: ({ onStatus }) => {
        fake.setOnStatus(onStatus);
        return fake.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    const status = await access.getStatus();
    expect(status.ok).toBe(true);
    if (status.ok) {
      expect(status.value.browserExtension?.installed).toBe(false);
      expect(status.value.browserExtension?.installedManifestBrowsers).toEqual([]);
      expect(status.value.browserExtension?.syncError).toBeNull();
    }

    access.noteGesture();
    const res = await access.openBrowserExtensionDir();
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.ok).toBe(false);
      expect(res.value.error).toMatch(/Bundled browser extension is not available/i);
    }
    expect(openPath).not.toHaveBeenCalled();
  });

  it('retries failed extension sync on subsequent refresh until it succeeds cleanly', async () => {
    const root = makeTempDir();
    const userDataDir = path.join(root, 'userData');
    const homeDir = path.join(root, 'home');
    fs.mkdirSync(userDataDir, { recursive: true });
    const extensionDir = path.join(
      homeDir,
      'Library',
      'Application Support',
      'MindRoom',
      'browser-extension'
    );
    const bundledExtension = {
      extensionId: MINDROOM_BROWSER_EXTENSION_ID,
      extensionDir,
      bundledVersion: '1.2.3',
    };
    let syncResult: BrowserExtensionInstallStatus = {
      ...bundledExtension,
      installed: false,
      installedManifestBrowsers: [],
      syncError: 'EACCES: permission denied',
    };
    const ensureBrowserExtension = vi.fn(() => syncResult);
    const fake = createFakeBridgeClient(makeBaseStatus());
    const access = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir,
      homeDir,
      applicationsDir: path.join(root, 'Applications'),
      inspectBrowserExtension: () => ({
        ...bundledExtension,
        installed: true,
        installedManifestBrowsers: [],
        syncError: null,
      }),
      ensureBrowserExtension,
      preload: '/fake/preload.js',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: path.join(root, 'helper') },
      createBridgeProcess: ({ onStatus }) => {
        fake.setOnStatus(onStatus);
        return fake.client;
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    // Initial extension enable hits a hard sync error and must not mark sync as cached.
    access.noteGesture();
    const first = await access.setBrowserConfig({ enabled: true, mode: 'extension' });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error('expected ok');
    expect(first.value.browserExtension).toMatchObject({
      installed: false,
      syncError: 'EACCES: permission denied',
    });
    const callsAfterFirst = ensureBrowserExtension.mock.calls.length;
    expect(callsAfterFirst).toBeGreaterThanOrEqual(1);

    // Next refresh retries; a partial manifest syncError still keeps the cache open for retry.
    syncResult = {
      ...bundledExtension,
      installed: true,
      installedManifestBrowsers: ['Brave'],
      syncError: 'Chrome: EACCES',
    };
    const second = await access.getStatus();
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error('expected ok');
    expect(second.value.browserExtension).toMatchObject({
      installed: true,
      installedManifestBrowsers: ['Brave'],
      syncError: 'Chrome: EACCES',
    });
    expect(ensureBrowserExtension).toHaveBeenCalledTimes(callsAfterFirst + 1);

    // Once the error clears, refresh retries and caches the clean result.
    syncResult = {
      ...bundledExtension,
      installed: true,
      installedManifestBrowsers: ['Brave', 'Chrome'],
      syncError: null,
    };
    const third = await access.getStatus();
    expect(third.ok).toBe(true);
    if (!third.ok) throw new Error('expected ok');
    expect(third.value.browserExtension).toMatchObject({
      installed: true,
      installedManifestBrowsers: ['Brave', 'Chrome'],
      syncError: null,
    });
    expect(ensureBrowserExtension).toHaveBeenCalledTimes(callsAfterFirst + 2);

    // Further refreshes reuse the cached clean sync without calling ensureBrowserExtension again.
    const fourth = await access.getStatus();
    expect(fourth.ok).toBe(true);
    expect(ensureBrowserExtension).toHaveBeenCalledTimes(callsAfterFirst + 2);
  });
});

describe('desktop control HUD integration', () => {
  it('stays hidden when Full Access is idle, lingers across rapid actions, stops active control cleanly, and cancels linger on stop()', async () => {
    const userDataDir = makeTempDir();
    const storagePath = makeTempDir();

    const initial = makeBaseStatus({
      config: {
        state: 'ready',
        revision: 2,
        enabled: true,
        controllers: [
          {
            controller_key: 'ctrl-hud',
            pairing_id: 'pair-ctrl-hud',
            user_id: '@mindroom_general:mindroom.chat',
            device_id: 'DEV1',
            ed25519: 'key1',
            allowed_requester_ids: ['@bas:mindroom.chat'],
            allowed_agent_names: ['general'],
          },
        ],
        allowed_app_ids: ['com.tinyspeck.slackmacgap'],
        file_roots: [],
        shell_enabled: true,
      },
      bridge: { state: 'observe_only', active_action: null, last_error: null },
      authority: {
        control_available: false,
        lease_remaining_seconds: 0,
        control_scope: 'saved_apps',
        controllers: {},
      },
    });
    seedFullConsent(userDataDir, initial, 'ctrl-hud', 'General');
    const fake = createFakeBridgeClient(initial);
    electronMocks.Tray.mockImplementation(function () {
      return makeFakeTrayInstance();
    });

    const hudWindow = makeFakeBrowserWindow();
    let stopShortcutHandler: (() => void) | undefined;
    const registerStopShortcut = vi.fn((cb: () => void) => {
      stopShortcutHandler = cb;
      return true;
    });
    const unregisterStopShortcut = vi.fn();

    let fakeNow = 0;
    let nextTimerId = 1;
    const pendingTimers = new Map<number, { due: number; callback: () => void }>();
    const scheduleTimeout = vi.fn((callback: () => void, ms: number): DesktopControlHudTimer => {
      const id = nextTimerId++;
      pendingTimers.set(id, { due: fakeNow + ms, callback });
      return id;
    });
    const cancelTimeout = vi.fn((handle: DesktopControlHudTimer) => {
      pendingTimers.delete(handle as number);
    });
    const pickDueTimer = (): [number, { due: number; callback: () => void }] | undefined => {
      let earliest: [number, { due: number; callback: () => void }] | undefined;
      for (const entry of pendingTimers.entries()) {
        if (entry[1].due <= fakeNow && (!earliest || entry[1].due < earliest[1].due)) {
          earliest = entry;
        }
      }
      return earliest;
    };
    const advanceTimers = (ms: number): void => {
      fakeNow += ms;
      for (let nextEntry = pickDueTimer(); nextEntry; nextEntry = pickDueTimer()) {
        pendingTimers.delete(nextEntry[0]);
        nextEntry[1].callback();
      }
    };

    const access = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir,
      storagePath,
      preload: '/app/preload.cjs',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      readInstalledApps: async () => [
        {
          bundleId: 'com.tinyspeck.slackmacgap',
          name: 'Slack',
          path: '/Applications/Slack.app',
        },
      ],
      createBridgeProcess: ({ onStatus }) => {
        fake.setOnStatus(onStatus);
        return fake.client;
      },
      createControlHud: ({ onStop, platform, appNamesById }) =>
        createDesktopControlHud({
          onStop,
          platform,
          appNamesById,
          createWindow: () => hudWindow,
          registerStopShortcut,
          unregisterStopShortcut,
          getPrimaryDisplayWorkArea: () => ({ x: 0, y: 25, width: 1440, height: 875 }),
          setTimeout: scheduleTimeout,
          clearTimeout: cancelTimeout,
        }),
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    await access.listInstalledApps();
    await fake.client.start();

    // Observe-only bridge state keeps HUD hidden and leaves the stop shortcut unregistered.
    expect(hudWindow.showInactive).not.toHaveBeenCalled();
    expect(registerStopShortcut).not.toHaveBeenCalled();

    const pushControl = (activeAction: DesktopAccessActiveAction | null): void => {
      fake.pushStatus({
        bridge: { state: 'control', active_action: activeAction, last_error: null },
        authority: {
          control_available: true,
          lease_remaining_seconds: 0,
          control_scope: 'computer',
          controllers: {
            'ctrl-hud': {
              control_available: true,
              lease_remaining_seconds: 0,
              control_scope: 'computer',
            },
          },
        },
      });
    };

    // Full Access with active_action: null keeps HUD hidden and shortcut unregistered.
    pushControl(null);
    expect(hudWindow.showInactive).not.toHaveBeenCalled();
    expect(registerStopShortcut).not.toHaveBeenCalled();
    expect(scheduleTimeout).not.toHaveBeenCalled();

    // Active action shows HUD with target app display name and registers shortcut once.
    pushControl({ action: 'click', app_id: 'com.tinyspeck.slackmacgap' });
    expect(registerStopShortcut).toHaveBeenCalledTimes(1);
    expect(hudWindow.showInactive).toHaveBeenCalledTimes(1);
    const loadedUrl = hudWindow.loadURL.mock.calls[0]?.[0] as string;
    expect(decodeURIComponent(loadedUrl)).toContain('Controlling Slack');
    expect(decodeURIComponent(loadedUrl)).toContain('class="hint expanded-only">⌘⇧Esc</span>');

    // Clearing active_action lingers smoothly across rapid back-to-back actions, then hides after lingerMs.
    pushControl(null);
    expect(hudWindow.hide).not.toHaveBeenCalled();
    expect(unregisterStopShortcut).not.toHaveBeenCalled();
    expect(pendingTimers.size).toBe(1);

    advanceTimers(500);
    pushControl({ action: 'type', app_id: 'com.apple.Safari' });
    expect(pendingTimers.size).toBe(0);
    expect(hudWindow.hide).not.toHaveBeenCalled();
    expect(registerStopShortcut).toHaveBeenCalledTimes(1);
    expect(hudWindow.webContents.send).toHaveBeenLastCalledWith(
      'desktop-hud:state',
      expect.objectContaining({ label: 'Controlling Safari' })
    );
    expect(hudWindow.loadURL).toHaveBeenCalledOnce();

    pushControl(null);
    advanceTimers(HUD_DEFAULT_LINGER_MS - 1);
    expect(hudWindow.hide).not.toHaveBeenCalled();
    expect(unregisterStopShortcut).not.toHaveBeenCalled();
    advanceTimers(1);
    expect(hudWindow.hide).toHaveBeenCalledTimes(1);
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(1);

    // Pressing the stop shortcut during linger cancels the timer immediately and revokes control/shell without wiping pairing or consent.
    pushControl({ action: 'click', app_id: 'com.tinyspeck.slackmacgap' });
    expect(registerStopShortcut).toHaveBeenCalledTimes(2);

    vi.mocked(fake.client.request).mockRejectedValueOnce(new Error('Control revoke failed.'));
    await expect(access.stopActiveControl()).rejects.toThrow('Control revoke failed.');
    expect(fake.calls.map((c) => c.action)).toEqual(['revoke_shell']);
    expect(hudWindow.isVisible()).toBe(true);
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(1);
    fake.calls.length = 0;

    pushControl(null);
    expect(pendingTimers.size).toBe(1);
    stopShortcutHandler?.();
    expect(pendingTimers.size).toBe(0);
    await vi.waitFor(() => {
      expect(fake.calls.map((c) => c.action)).toEqual(['revoke_control', 'revoke_shell']);
    });
    expect(fake.currentStatus().bridge.state).toBe('observe_only');
    expect(fake.currentStatus().authority.control_available).toBe(false);
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(2);
    expect(hudWindow.hide).toHaveBeenCalledTimes(2);
    expect(fake.currentStatus().config.controllers).toHaveLength(1);
    expect(fake.currentStatus().config.controllers[0]?.controller_key).toBe('ctrl-hud');
    expect(loadConsent(userDataDir).controllers['ctrl-hud']).toMatchObject({
      mode: 'full',
      agentName: 'General',
    });

    // Clicking the HUD Stop button during linger also cancels the timer immediately and preserves pairing and consent.
    pushControl({ action: 'click', app_id: 'com.tinyspeck.slackmacgap' });
    expect(registerStopShortcut).toHaveBeenCalledTimes(3);
    pushControl(null);
    expect(pendingTimers.size).toBe(1);
    const stopNav = { preventDefault: vi.fn() };
    hudWindow.webContents.emit('will-navigate', stopNav, HUD_STOP_URL);
    expect(stopNav.preventDefault).toHaveBeenCalledTimes(1);
    expect(pendingTimers.size).toBe(0);
    await vi.waitFor(() => {
      expect(fake.calls.map((c) => c.action)).toEqual([
        'revoke_control',
        'revoke_shell',
        'revoke_control',
        'revoke_shell',
      ]);
    });
    expect(fake.currentStatus().bridge.state).toBe('observe_only');
    expect(fake.currentStatus().authority.control_available).toBe(false);
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(3);
    expect(fake.currentStatus().config.controllers).toHaveLength(1);
    expect(loadConsent(userDataDir).controllers['ctrl-hud']?.mode).toBe('full');

    // Calling access.stop() while lingering cancels the timer, destroys the HUD, and unregisters the shortcut.
    pushControl({ action: 'click', app_id: 'com.tinyspeck.slackmacgap' });
    expect(registerStopShortcut).toHaveBeenCalledTimes(4);
    pushControl(null);
    expect(pendingTimers.size).toBe(1);

    await access.stop();
    expect(pendingTimers.size).toBe(0);
    expect(hudWindow.destroy).toHaveBeenCalledTimes(1);
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(4);
    expect(await access.getStatus()).toMatchObject({
      ok: true,
      value: { status: null, helperRunning: false },
    });
  });

  it('swallows HUD update failures so syncUi and onStatus remain resilient', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const userDataDir = makeTempDir();
    const fake = createFakeBridgeClient(makeBaseStatus());
    const onStatusChange = vi.fn();

    createDesktopAccess({
      platform: 'linux',
      arch: 'x64',
      userDataDir,
      preload: '/app/preload.cjs',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      createBridgeProcess: ({ onStatus }) => {
        fake.setOnStatus(onStatus);
        return fake.client;
      },
      createControlHud: () => ({
        update: () => {
          throw new Error('hud crashed');
        },
        dispose: vi.fn(),
        isVisible: () => false,
      }),
      onStatusChange,
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    await expect(fake.client.start()).resolves.toBeUndefined();
    expect(onStatusChange).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('[desktop control HUD] Could not update:', expect.any(Error));
    warn.mockRestore();
  });
});
