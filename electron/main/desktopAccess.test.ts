import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { desktopAccountKey } from '../../src/app/lib/desktopAccountKey';
import type {
  DesktopAccessActiveAction,
  DesktopAccessDeviceStatus,
  DesktopAccessSnapshot,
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
      showErrorBox: vi.fn(),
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
      on: vi.fn(),
      removeListener: vi.fn(),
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

import { APP_ORIGIN, isShellApprovalUrl } from './bundleProtocol';
import {
  MINDROOM_APP_IDS,
  createDesktopAccess,
  registerDesktopAccessHandlers,
  type DesktopBridgeClient,
} from './desktopAccess';
import {
  bindingFromStatus,
  emptyConsent,
  loadConsent,
  setControllerFullAccess,
} from './desktopAccessConsent';
import { parseBrowserConfigRequest, parseDecideShellRequest } from './desktopAccessIpc';
import { DesktopHelperError } from './desktopBridgeProcess';
import { createDesktopControlHud, HUD_DEFAULT_LINGER_MS } from './desktopControlHud';
import type { StartNativeHud } from './nativeControlHud';
import { sendDesktopStatusEvent } from './ipc';

const tempDirs: string[] = [];
const makeTempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mindroom-desktop-access-'));
  tempDirs.push(dir);
  return dir;
};

type CallRecord = { action: string; parameters: Record<string, unknown> };

type FakeSlot = DesktopAccessHelperStatus &
  Pick<DesktopAccessDeviceStatus['device'], 'helper' | 'permissions'>;

const makeBaseStatus = (overrides?: Partial<FakeSlot>): FakeSlot => ({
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
    homeserver: 'https://example.org',
    user_id: '@alice:example.org',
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
    allow_loopback: false,
    executable_path: null,
    user_data_dir: null,
    runtime: 'available',
    extension: 'disabled',
    reconnect_token_configured: false,
    last_error: null,
    stable_targeting: false,

    ...overrides?.browser,
  },
});

const demoAccountKey = desktopAccountKey('https://example.test', '@demo_user:example.test');
const testAccountKey = desktopAccountKey('https://example.org', '@alice:example.org');

const writeSavedAccountConfig = (storagePath: string, accountKey: string): void => {
  const configDir = path.join(storagePath, 'accounts', accountKey, 'desktop_bridge');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'native_config.json'), '{}');
};

const seedFullConsent = (
  userDataDir: string,
  status: DesktopAccessHelperStatus,
  controllerKey: string,
  agentName: string
): void => {
  const binding = bindingFromStatus(status, controllerKey);
  if (!binding) throw new Error(`Test status does not have a binding for ${controllerKey}.`);
  const { homeserver, userId } = binding.session;
  setControllerFullAccess(userDataDir, desktopAccountKey(homeserver, userId), controllerKey, {
    binding,
    agentName,
  });
};

const fakeDeviceStatus = ({
  helper,
  permissions,
}: FakeSlot): DesktopAccessDeviceStatus['device'] => ({ helper, permissions, extensionPeer: null });

const createFakeBridgeClient = (
  initialStatus: FakeSlot,
  extensionRequest?: (action: string, parameters: Record<string, unknown>) => Promise<unknown>
) => {
  let running = false;
  let status = structuredClone(initialStatus);
  let onStatusCb: ((next: DesktopAccessDeviceStatus) => void) | undefined;
  const calls: CallRecord[] = [];

  const accountKey = desktopAccountKey(
    initialStatus.pairing.homeserver!,
    initialStatus.pairing.user_id!
  );
  const deviceStatus = (): DesktopAccessDeviceStatus => {
    const { helper, permissions, ...account } = structuredClone(status);
    return {
      device: { helper, permissions, extensionPeer: null },
      accounts: { [accountKey]: account },
    };
  };

  const emitStatus = (): void => {
    onStatusCb?.(deviceStatus());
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
    supportsBrowserExtensionInstall: () => running && Boolean(extensionRequest),
    lastStatus: () => (running ? deviceStatus() : null),
    request: vi.fn(async (action: string, parameters: Record<string, unknown> = {}) => {
      if (
        extensionRequest &&
        (action === 'inspect_browser_extension' || action === 'install_browser_extension')
      ) {
        return extensionRequest(action, parameters);
      }
      const { account_key, ...scoped } = parameters;
      if (
        action !== 'status' &&
        action !== 'request_permission' &&
        !(action === 'stop' && parameters.all === true) &&
        account_key !== accountKey
      ) {
        throw new Error(`Missing or unexpected account_key for ${action}`);
      }
      parameters = scoped;
      calls.push({ action, parameters: structuredClone(parameters) });
      if (action === 'login') return { account_key, status: deviceStatus() };
      if (action === 'status') {
        return { status: deviceStatus() };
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
        return { status: deviceStatus() };
      }
      if (action === 'pair') {
        return {
          device_id: status.pairing.device_id ?? 'HELPERDEV1',
          device_ed25519: 'helper-ed25519',
          verification: 'VERIFY-123',
          confirmation_command: '!desktop confirm CODE VERIFY-123',
          agent_confirmation_command: '!desktop confirm code CODE VERIFY-123',
          status: deviceStatus(),
        };
      }
      if (action === 'set_allowed_apps') {
        status.config.revision += 1;
        status.config.allowed_app_ids = [...(parameters.allowed_app_ids as string[])];
        emitStatus();
        return { status: deviceStatus() };
      }
      if (action === 'set_local_access') {
        const files = parameters.files as { roots: string[] };
        const shell = parameters.shell as { enabled: boolean };
        status.config.revision += 1;
        status.config.file_roots = [...files.roots];
        status.config.shell_enabled = shell.enabled;
        status.shell.enabled = shell.enabled;
        emitStatus();
        return { status: deviceStatus() };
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
          allow_loopback: false,
          executable_path: null,
          user_data_dir: null,
          runtime: 'available' as const,
          extension: 'disabled' as const,
          reconnect_token_configured: false,
          last_error: null,
          stable_targeting: false,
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
        return { status: deviceStatus() };
      }
      if (action === 'browser_connect') {
        if (!status.browser?.configured) {
          throw new DesktopHelperError('browser_unavailable', 'Browser integration is disabled.');
        }
        status.browser = { ...status.browser, extension: 'connected' };
        emitStatus();
        return { status: deviceStatus() };
      }
      if (action === 'browser_disconnect') {
        if (status.browser) {
          status.browser = {
            ...status.browser,
            extension: status.browser.configured ? 'disconnected' : 'disabled',
          };
        }
        emitStatus();
        return { status: deviceStatus() };
      }
      if (action === 'finish_setup') {
        status.config.revision += 1;
        status.config.enabled = true;
        emitStatus();
        return { status: deviceStatus() };
      }
      if (action === 'start') {
        status.bridge.state = 'observe_only';
        status.shell.ready = status.config.shell_enabled;
        emitStatus();
        return { status: deviceStatus() };
      }
      if (action === 'stop') {
        status.bridge.state = 'stopped';
        if (status.browser?.extension === 'connected') status.browser.extension = 'disconnected';
        status.authority.control_available = false;
        status.authority.controllers = {};
        status.shell.ready = false;
        status.shell.pending = null;
        status.shell.auto_approve_until_revoked = false;
        status.shell.controllers = {};
        emitStatus();
        return { status: deviceStatus() };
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
        return { status: deviceStatus() };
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
        return { status: deviceStatus() };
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
        return { status: deviceStatus() };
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
        if (status.config.controllers.length === 0) {
          status.config.enabled = false;
          status.bridge.state = 'stopped';
        }
        emitStatus();
        return { status: deviceStatus() };
      }
      if (action === 'decide_shell') {
        status.shell.pending = null;
        emitStatus();
        return { status: deviceStatus() };
      }
      return { status: deviceStatus() };
    }) as DesktopBridgeClient['request'],
  };

  return {
    client,
    calls,
    setOnStatus(cb: (next: DesktopAccessDeviceStatus) => void) {
      onStatusCb = cb;
    },
    pushStatus(patch: Partial<FakeSlot>) {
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
    mainFrame: { url: `${APP_ORIGIN}/shell-approval/`, origin: APP_ORIGIN, send: vi.fn() },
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
  vi.useRealTimers();
  vi.clearAllMocks();
  electronMocks.ipcHandlers.clear();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('desktopAccess', () => {
  it.each([true, false])(
    'recovers the status transport after an unexpected exit only with saved state (%s)',
    async (saved) => {
      const userDataDir = makeTempDir();
      const storagePath = makeTempDir();
      if (saved) writeSavedAccountConfig(storagePath, testAccountKey);
      const fake = createFakeBridgeClient(
        makeBaseStatus({
          permissions: {
            accessibility: 'granted',
            screen_recording: 'granted',
            gui_permissions_ready: true,
          },
        })
      );
      const onStatusChange = vi.fn<(snapshot: DesktopAccessSnapshot) => void>();
      let crash!: () => void;
      const access = createDesktopAccess({
        platform: 'darwin',
        isTestHelper: true,
        userDataDir,
        storagePath,
        preload: '/app/preload.cjs',
        isQuitting: () => false,
        resolution: { availability: 'available', binaryPath: '/fake/helper' },
        createBridgeProcess: ({ onStatus, onExit }) => {
          fake.setOnStatus(onStatus);
          crash = () => onExit({ code: 1, signal: null, unexpected: true, wasReady: true });
          return fake.client;
        },
        onStatusChange,
        onOpenMainWindow: vi.fn(),
        onOpenSettings: vi.fn(),
      });
      await fake.client.start();
      await fake.client.stop();
      onStatusChange.mockClear();
      crash();
      expect(onStatusChange.mock.calls[0]?.[0]).toMatchObject({
        helperRunning: false,
        helperError: 'MindRoom Desktop Helper exited unexpectedly.',
        accounts: {},
      });
      if (saved) {
        await vi.waitFor(() =>
          expect(onStatusChange.mock.lastCall?.[0]).toMatchObject({
            helperRunning: true,
            helperError: null,
            permissions: { gui_permissions_ready: true },
            accounts: { [testAccountKey]: expect.any(Object) },
          })
        );
      }
      expect(fake.client.start).toHaveBeenCalledTimes(saved ? 2 : 1);
      expect(fake.calls.every(({ action }) => action === 'status')).toBe(true);
      await access.stop();
    }
  );

  it.each([false, true])(
    'recovers when the helper exits before the startup status reply (sent status push: %s)',
    async (pushBeforeExit) => {
      const userDataDir = makeTempDir();
      const storagePath = makeTempDir();
      writeSavedAccountConfig(storagePath, testAccountKey);
      const launches = path.join(storagePath, 'launches');
      const binaryPath = path.join(userDataDir, 'fake-helper.mjs');
      fs.writeFileSync(
        binaryPath,
        `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
const launches = ${JSON.stringify(launches)};
const version = fs.existsSync(launches) ? '2' : '1';
fs.appendFileSync(launches, version);
const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');
const status = { device: { helper: { state: 'running', version } }, accounts: {} };
send({ type: 'hello', protocol_version: 1 });
if (version === '2' || ${pushBeforeExit}) send({ type: 'status', status });
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { action, request_id } = JSON.parse(line);
  if (version === '1' && action === 'status') process.exit(1);
  send({ type: 'response', request_id, ok: true, result: { status } });
});
`,
        { mode: 0o755 }
      );

      const onStatusChange = vi.fn<(snapshot: DesktopAccessSnapshot) => void>();
      const access = createDesktopAccess({
        platform: 'linux',
        isTestHelper: true,
        userDataDir,
        storagePath,
        preload: '/app/preload.cjs',
        isQuitting: () => false,
        resolution: { availability: 'available', binaryPath },
        onStatusChange,
        onOpenMainWindow: vi.fn(),
        onOpenSettings: vi.fn(),
      });
      try {
        await access.start();
        expect(onStatusChange.mock.calls.some(([snapshot]) => snapshot.helperVersion === '1')).toBe(
          pushBeforeExit
        );
        await vi.waitFor(() =>
          expect(onStatusChange).toHaveBeenLastCalledWith(
            expect.objectContaining({ helperRunning: true, helperVersion: '2', helperError: null })
          )
        );
        expect(fs.readFileSync(launches, 'utf8')).toBe('12');
      } finally {
        await access.stop();
      }
    }
  );

  it('pushes device and approval status only to their respective trusted, live frames', () => {
    const snapshot = {} as DesktopAccessSnapshot;
    const mainFrame = { url: `${APP_ORIGIN}/`, origin: APP_ORIGIN, send: vi.fn() };
    const owner = { mainFrame, isDestroyed: vi.fn(() => false) } as unknown as Electron.WebContents;

    sendDesktopStatusEvent(owner, { type: 'desktop-access-status', snapshot });
    sendDesktopStatusEvent(owner, { type: 'shell-approval-status', pending: null });
    mainFrame.url = `${APP_ORIGIN}/shell-approval/`;
    sendDesktopStatusEvent(owner, { type: 'desktop-access-status', snapshot });
    sendDesktopStatusEvent(owner, { type: 'shell-approval-status', pending: null });
    expect(mainFrame.send.mock.calls).toEqual([
      ['desktop:shell-event', { type: 'desktop-access-status', snapshot }],
      ['desktop:shell-event', { type: 'shell-approval-status', pending: null }],
    ]);

    mainFrame.send.mockClear();
    mainFrame.url = 'https://example.test/';
    sendDesktopStatusEvent(owner, { type: 'desktop-access-status', snapshot });
    mainFrame.url = `${APP_ORIGIN}/shell-approval/`;
    mainFrame.origin = 'null';
    sendDesktopStatusEvent(owner, { type: 'desktop-access-status', snapshot });
    mainFrame.origin = APP_ORIGIN;
    vi.mocked(owner.isDestroyed).mockReturnValue(true);
    sendDesktopStatusEvent(owner, { type: 'desktop-access-status', snapshot });
    expect(mainFrame.send).not.toHaveBeenCalled();
  });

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
    let onCrash: ((wasReady: boolean) => void) | undefined;
    const onStatusChange = vi.fn<(snapshot: DesktopAccessSnapshot) => void>();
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
          onCrash = (wasReady) => onExit({ code: 1, signal: null, unexpected: true, wasReady });
          return fake.client;
        },
        onStatusChange,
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
      onStatusChange,
      crash: async () => {
        const wasReady = fake.client.isRunning();
        await fake.client.stop();
        onCrash?.(wasReady);
      },
      expireSetup: () => {
        now += 180_001;
      },
    };
  };

  it('does not auto-recover again if the replacement helper publishes status and then exits', async () => {
    const { access, fake, storagePath, crash } = makeConsentHarness();
    writeSavedAccountConfig(storagePath, testAccountKey);
    await access.start();
    expect(fake.client.start).toHaveBeenCalledTimes(1);

    // The fake publishes initial status on every start. Let the first recovery finish.
    await crash();
    expect(fake.client.start).toHaveBeenCalledTimes(2);
    expect(await access.getStatus()).toMatchObject({ ok: true, value: { helperRunning: true } });

    await crash();
    expect(fake.client.start).toHaveBeenCalledTimes(2);
    expect(await access.getStatus()).toMatchObject({
      ok: true,
      value: {
        helperRunning: false,
        helperError: 'MindRoom Desktop Helper exited unexpectedly.',
      },
    });
    expect(fake.client.start).toHaveBeenCalledTimes(2);

    vi.mocked(fake.client.start).mockRejectedValueOnce(new Error('Helper unavailable.'));
    expect(await access.getStatus('reconnect')).toEqual({
      ok: false,
      code: 'INTERNAL_ERROR',
      message: 'Helper unavailable.',
    });
    expect(fake.client.start).toHaveBeenCalledTimes(3);
    for (let poll = 0; poll < 3; poll += 1) {
      expect(await access.getStatus()).toMatchObject({
        ok: true,
        value: { helperRunning: false, helperError: 'Helper unavailable.' },
      });
    }
    expect(fake.client.start).toHaveBeenCalledTimes(3);

    expect(await access.getStatus('reconnect')).toMatchObject({
      ok: true,
      value: { helperRunning: true, helperError: null },
    });
    expect(fake.client.start).toHaveBeenCalledTimes(4);
    await crash();
    expect(fake.client.start).toHaveBeenCalledTimes(5);
    await access.getStatus();
    await access.stop();
  });

  it('allows only one passive launch when the helper keeps exiting before hello', async () => {
    const { access, fake, storagePath, crash } = makeConsentHarness();
    writeSavedAccountConfig(storagePath, testAccountKey);
    const error = new DesktopHelperError('helper_exited', 'Desktop helper exited before ready.');
    const failStart = async () => {
      await crash();
      throw error;
    };
    vi.mocked(fake.client.start)
      .mockImplementationOnce(failStart)
      .mockImplementationOnce(failStart)
      .mockImplementationOnce(failStart);

    const startup = access.start();
    const pendingRead = access.getStatus();
    await startup;
    const failedStart = {
      ok: true,
      value: { helperRunning: false, helperError: error.message, accounts: {} },
    };
    expect(await pendingRead).toMatchObject(failedStart);
    expect(fake.client.start).toHaveBeenCalledTimes(1);
    expect(await access.getStatus('reconnect')).toEqual({
      ok: false,
      code: error.code,
      message: error.message,
    });
    expect(fake.client.start).toHaveBeenCalledTimes(2);

    for (let poll = 0; poll < 3; poll += 1) {
      expect(await access.getStatus()).toMatchObject(failedStart);
    }
    expect(fake.client.start).toHaveBeenCalledTimes(3);

    expect(await access.getStatus('reconnect')).toMatchObject({
      ok: true,
      value: {
        helperRunning: true,
        helperError: null,
        accounts: { [testAccountKey]: expect.anything() },
      },
    });
    expect(fake.client.start).toHaveBeenCalledTimes(4);
    await access.stop();
  });

  it.each(['startup', 'status', 'action'])(
    'does not retry an incompatible helper from passive status after %s',
    async (source) => {
      const { access, fake, storagePath, onStatusChange } = makeConsentHarness();
      writeSavedAccountConfig(storagePath, testAccountKey);
      const error = new DesktopHelperError('unsupported_protocol_version', 'Unsupported helper.');
      vi.mocked(fake.client.start).mockRejectedValueOnce(error);

      if (source === 'startup') await access.start();
      else if (source === 'status') await access.getStatus();
      else {
        access.noteGesture();
        expect(await access.requestPermission('accessibility')).toMatchObject({
          ok: false,
          code: error.code,
        });
      }

      expect(onStatusChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ helperRunning: false, helperError: error.message })
      );
      for (let poll = 0; poll < 3; poll += 1) {
        expect(await access.getStatus()).toMatchObject({
          ok: true,
          value: { helperRunning: false, helperError: error.message },
        });
      }
      expect(fake.client.start).toHaveBeenCalledTimes(1);

      expect(await access.getStatus('reconnect')).toMatchObject({
        ok: true,
        value: { helperRunning: true, helperError: null },
      });
      expect(fake.client.start).toHaveBeenCalledTimes(2);
      await access.stop();
    }
  );

  it('keeps passive reads from restarting the helper after a permission action fails to reconnect', async () => {
    const { access, fake, storagePath, crash } = makeConsentHarness();
    writeSavedAccountConfig(storagePath, testAccountKey);
    await access.start();
    await crash();
    await access.getStatus(); // Let the automatic recovery finish before its replacement exits.
    await crash();
    expect(fake.client.start).toHaveBeenCalledTimes(2);

    vi.mocked(fake.client.start).mockRejectedValueOnce(new Error('Helper unavailable.'));
    access.noteGesture();
    expect(await access.requestPermission('accessibility')).toEqual({
      ok: false,
      code: 'INTERNAL_ERROR',
      message: 'Helper unavailable.',
    });
    expect(fake.client.start).toHaveBeenCalledTimes(3);

    for (let poll = 0; poll < 3; poll += 1) {
      expect(await access.getStatus()).toMatchObject({ ok: true, value: { helperRunning: false } });
    }
    expect(fake.client.start).toHaveBeenCalledTimes(3);
    await access.stop();
  });

  it('lets first-time setup retry login after a launch timeout without saved state', async () => {
    const { access, fake } = makeConsentHarness();
    const timeout = new DesktopHelperError('startup_timeout', 'Desktop helper did not say hello.');
    vi.mocked(fake.client.start).mockRejectedValueOnce(timeout);
    const startSetup = async () => {
      access.noteGesture();
      expect(await access.beginSetup(testAccountKey)).toMatchObject({ ok: true });
      return access.getStatus('reconnect');
    };
    const login = () =>
      access.login(
        {
          homeserver: 'https://example.org',
          userId: '@alice:example.org',
          method: 'sso',
          replace: false,
        },
        testAccountKey
      );

    expect(await startSetup()).toMatchObject({ ok: true, value: { accounts: {} } });
    expect(fake.client.start).not.toHaveBeenCalled();
    expect(await login()).toEqual({ ok: false, code: timeout.code, message: timeout.message });

    const idle = {
      ok: true,
      value: { helperRunning: false, helperError: timeout.message, accounts: {} },
    };
    expect(await access.getStatus()).toMatchObject(idle);
    expect(await startSetup()).toMatchObject(idle);
    expect(fake.client.start).toHaveBeenCalledTimes(1);
    expect(await login()).toMatchObject({
      ok: true,
      value: { helperRunning: true, helperError: null },
    });
    expect(fake.client.start).toHaveBeenCalledTimes(2);
    await access.stop();
  });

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
    const paired = await access.pair(pairReq, testAccountKey);
    if (!paired.ok) throw new Error(`Pairing failed: ${paired.code}`);
    const { controllerKey } = paired.value;
    expect(
      await access.finishSetup(
        { controllerKey, mode: 'full', agentName: 'General' },
        testAccountKey
      )
    ).toMatchObject({ ok: true });
    expect(tray.setToolTip).toHaveBeenLastCalledWith('MindRoom · Full Access (General)');
    expect(loadConsent(userDataDir).managedLoginItem).toBe(true);

    const goOffline = async () => {
      await access.stop();
      fake.setOnStatus(() => {});
    };
    const expectNoConsentOnRelaunch = async ({ responseOnly = false } = {}) => {
      // A saved helper config still boots the helper even if Chat already cleared consent.
      writeSavedAccountConfig(storagePath, testAccountKey);
      fake.calls.length = 0;
      tray.setToolTip.mockClear();
      const relaunched = makeAccess();
      if (responseOnly) fake.setOnStatus(() => {});
      await relaunched.start();
      const actions = fake.calls.map(({ action }) => action);
      expect(actions).toContain('status');
      expect(actions).not.toContain('grant_control');
      expect(actions).not.toContain('grant_shell');
      expect(loadConsent(userDataDir)).toMatchObject({ accounts: {}, managedLoginItem: false });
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
    expect(paused.accounts[testAccountKey]?.status.bridge.state).toBe('observe_only');
    expect(paused.accounts[testAccountKey]?.status.shell.auto_approve_until_revoked).toBe(false);
    expect(paused.accounts[testAccountKey]?.consent[controllerKey]?.mode).toBe('full');
    expect(tray.setToolTip).toHaveBeenLastCalledWith('MindRoom · Control paused');

    fake.calls.length = 0;
    access.noteGesture();
    expect(
      await access.updateLimits({ controllerKey, mode: 'full', resumeOnly: true }, testAccountKey)
    ).toMatchObject({
      ok: true,
      value: {
        accounts: {
          [testAccountKey]: {
            status: { bridge: { state: 'control' }, shell: { auto_approve_until_revoked: true } },
          },
        },
      },
    });
    expect(fake.calls).toEqual([
      {
        action: 'grant_control',
        parameters: { controller_key: controllerKey, until_revoked: true, scope: 'computer' },
      },
      { action: 'grant_shell', parameters: { controller_key: controllerKey, until_revoked: true } },
    ]);
    expect(
      loadConsent(userDataDir).accounts[testAccountKey]?.controllers[controllerKey]?.mode
    ).toBe('full');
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
        pending: { approval_id: 'id', command: 'pwd', cwd: '/' },
      },
    });
    panel.webContents.emit('did-finish-load');
    expect(panel.isVisible()).toBe(true);

    vi.mocked(fake.client.start).mockRejectedValue(new Error('Helper unavailable.'));
    await crash();
    expect(panel.isVisible()).toBe(false);
    expect(tray.destroy).toHaveBeenCalledOnce();
    expect(await access.getStatus()).toMatchObject({
      ok: true,
      value: { helperRunning: false, accounts: {} },
    });
  });

  it('reports Active in the tray while a restricted agent has a live lease and Full Access is paused', async () => {
    const { access, fake, tray, pairReq } = await grantFullAccess();
    access.noteGesture();
    const paired = await access.pair(
      {
        ...pairReq,
        controller: { userId: '@other:example.test', deviceId: 'OTHER', ed25519: 'key2' },
      },
      testAccountKey
    );
    if (!paired.ok) throw new Error(paired.code);
    const params = { controller_key: paired.value.controllerKey };
    await access.stopActiveControl();
    expect(tray.setToolTip).toHaveBeenLastCalledWith('MindRoom · Control paused');

    await fake.client.request('grant_control', {
      account_key: testAccountKey,
      ...params,
      duration_seconds: 900,
      scope: 'saved_apps',
    });
    expect(tray.setToolTip).toHaveBeenLastCalledWith('MindRoom · Active');

    await fake.client.request('revoke_control', { ...params, account_key: testAccountKey });
    expect(tray.setToolTip).toHaveBeenLastCalledWith('MindRoom · Control paused');
  });

  it('keeps paused Full Access agents paused across restarts unless explicitly resumed', async () => {
    const { access, fake, controllerKey, pairReq } = await grantFullAccess();
    access.noteGesture();
    const paired = await access.pair(
      {
        ...pairReq,
        controller: { userId: '@second:example.test', deviceId: 'SECOND', ed25519: 'key2' },
      },
      testAccountKey
    );
    if (!paired.ok) throw new Error(paired.code);
    const secondKey = paired.value.controllerKey;
    expect(
      await access.finishSetup({ controllerKey: secondKey, mode: 'full' }, testAccountKey)
    ).toMatchObject({
      ok: true,
    });
    await access.stopActiveControl();

    fake.calls.length = 0;
    access.noteGesture();
    expect(await access.updateLimits({ fileRoots: ['/demo'] }, testAccountKey)).toMatchObject({
      ok: true,
    });
    expect(fake.calls.map(({ action }) => action)).toEqual(['stop', 'set_local_access', 'start']);

    fake.calls.length = 0;
    access.noteGesture();
    expect(await access.setBrowserConfig({ enabled: true }, testAccountKey)).toMatchObject({
      ok: true,
    });
    expect(fake.calls.map(({ action }) => action)).toEqual(['stop', 'set_browser_config', 'start']);

    // A missing shared capability requires explicit review before restarting.
    fake.pushStatus({
      config: { ...fake.currentStatus().config, allowed_app_ids: ['com.example.App'] },
    });
    fake.calls.length = 0;
    access.noteGesture();
    expect(
      await access.updateLimits({ controllerKey, mode: 'full', resumeOnly: true }, testAccountKey)
    ).toMatchObject({
      ok: false,
      code: 'FULL_ACCESS_REVIEW_REQUIRED',
    });
    expect(fake.calls).toEqual([]);
    access.noteGesture();
    expect(
      await access.updateLimits({ controllerKey, mode: 'full' }, testAccountKey)
    ).toMatchObject({ ok: true });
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
    await fake.client.request('revoke_shell', {
      account_key: testAccountKey,
      controller_key: controllerKey,
    });
    await fake.client.request('grant_shell', {
      account_key: testAccountKey,
      controller_key: secondKey,
      until_revoked: true,
    });
    fake.calls.length = 0;
    access.noteGesture();
    expect(await access.setBrowserConfig({ enabled: false }, testAccountKey)).toMatchObject({
      ok: true,
    });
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
      const paired = await access.pair(
        {
          ...pairReq,
          controller: { userId: '@other:example.test', deviceId: 'OTHER', ed25519: 'key2' },
        },
        testAccountKey
      );
      if (!paired.ok) throw new Error(paired.code);
      fake.calls.length = 0;
      access.noteGesture();
      expect(
        await access[method](
          {
            controllerKey: paired.value.controllerKey,
            mode: 'restricted',
            allowedAppIds: [],
            shellEnabled: false,
          },
          testAccountKey
        )
      ).toMatchObject({ ok: true });
      expect(fake.calls.map(({ action }) => action)).toEqual(['revoke_control', 'revoke_shell']);
      expect(fake.currentStatus()).toMatchObject({
        config: { allowed_app_ids: ['primary-screen'], shell_enabled: true },
        authority: { controllers: { [controllerKey]: { control_available: true } } },
        shell: { controllers: { [controllerKey]: { auto_approve_until_revoked: true } } },
      });
    }
  );

  it.each(['removed', 're-added'] as const)(
    'prunes consent on launch when a controller was %s externally',
    async (change) => {
      const h = await grantFullAccess();
      await h.goOffline();
      const { config } = h.fake.currentStatus();
      await h.fake.client.request('remove_controller', {
        account_key: testAccountKey,
        expected_revision: config.revision,
        controller_key: h.controllerKey,
      });
      if (change === 're-added') {
        const ctrl = config.controllers[0]!;
        await h.fake.client.request('upsert_controller', {
          account_key: testAccountKey,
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
    expect(await access.finishSetup({ controllerKey, mode: 'full' }, testAccountKey)).toEqual(
      missing
    );
    access.noteGesture();
    expect(
      await access.updateLimits(
        { controllerKey, mode: 'full', fileRoots: ['/demo'] },
        testAccountKey
      )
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
        await access[method](
          {
            controllerKey,
            mode: 'full',
            allowedAppIds: ['com.example.New'],
            fileRoots: ['/demo'],
          },
          testAccountKey
        )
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
          expect(loadConsent(h.userDataDir).accounts).toEqual({});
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
      expect(await h.access.pair(h.pairReq, testAccountKey)).toMatchObject(
        outcome === 'fails' ? { ok: false, code: 'invalid_code' } : { ok: true }
      );
      if (outcome === 'is aborted')
        expect(await h.access.abortSetup(h.controllerKey, testAccountKey)).toMatchObject({
          ok: true,
        });
      if (outcome === 'expires') {
        h.expireSetup();
        expect(
          await h.access.finishSetup(
            { controllerKey: h.controllerKey, mode: 'full' },
            testAccountKey
          )
        ).toMatchObject({ ok: false, code: 'NO_USER_GESTURE' });
      }
      await h.goOffline();
      await h.expectNoConsentOnRelaunch();
    }
  );

  it('clears consent and restores the login item only after replacement login succeeds', async () => {
    const h = await grantFullAccess();
    const req = {
      homeserver: 'https://example.org',
      userId: '@alice:example.org',
      method: 'sso',
      replace: true,
    } as const;
    const request = vi.mocked(h.fake.client.request);
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (action, params) => {
      if (action === 'login') throw new DesktopHelperError('login_failed', 'Sign-in failed.');
      return original(action, params);
    });
    h.access.noteGesture();
    expect(await h.access.login(req, testAccountKey)).toMatchObject({
      ok: false,
      code: 'login_failed',
    });
    expect(loadConsent(h.userDataDir).accounts[testAccountKey]?.controllers).toHaveProperty([
      h.controllerKey,
    ]);
    request.mockImplementation(original);
    h.access.noteGesture();
    expect(await h.access.login(req, testAccountKey)).toMatchObject({
      ok: true,
      value: { accounts: { [testAccountKey]: { consent: {} } } },
    });
    expect(loadConsent(h.userDataDir)).toMatchObject({ accounts: {}, managedLoginItem: false });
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
            user_id: '@mindroom_general:example.org',
            device_id: 'DEV1',
            ed25519: 'key1',
            allowed_requester_ids: ['@alice:example.org'],
            allowed_agent_names: ['general'],
          },
          {
            controller_key: 'ctrl-restricted',
            user_id: '@mindroom_code:example.org',
            device_id: 'DEV2',
            ed25519: 'key2',
            allowed_requester_ids: ['@alice:example.org'],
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
            controller_key: '@mindroom_general:example.org:DEV1',
            pairing_id: 'pair-@mindroom_general:example.org:DEV1',
            user_id: '@mindroom_general:example.org',
            device_id: 'DEV1',
            ed25519: 'key1',
            allowed_requester_ids: ['@alice:example.org'],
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
    seedFullConsent(userDataDir, initial, '@mindroom_general:example.org:DEV1', 'General');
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
    const pairResult = await access.pair(
      {
        controller: {
          userId: '@mindroom_code:example.org',
          deviceId: 'DEV2',
          ed25519: 'key2',
        },
        allowedRequesterIds: ['@alice:example.org'],
        allowedAgentNames: ['code'],
        code: 'PAIR-CODE-2',
      },
      testAccountKey
    );
    expect(pairResult.ok).toBe(true);
    if (!pairResult.ok) return;
    expect(pairResult.value.controllerKey).toBe('@mindroom_code:example.org:DEV2');

    access.noteGesture();
    const finishResult = await access.finishSetup(
      {
        controllerKey: pairResult.value.controllerKey,
        agentName: 'Code',
        mode: 'full',
      },
      testAccountKey
    );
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
      controller_key: '@mindroom_code:example.org:DEV2',
    });
    expect(fake.calls[3]?.parameters).toEqual({
      until_revoked: true,
      controller_key: '@mindroom_code:example.org:DEV2',
    });
    expect(
      loadConsent(userDataDir).accounts[testAccountKey]?.controllers[
        '@mindroom_code:example.org:DEV2'
      ]?.mode
    ).toBe('full');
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
      { action: 'stop', parameters: { all: true } },
      {
        action: 'remove_controller',
        parameters: {
          expected_revision: 5,
          controller_key: controllerKey,
        },
      },
    ]);
    expect(loadConsent(userDataDir).accounts).toEqual({});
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
        pending: { approval_id: 'cmd-1', command: 'ls -la', cwd: '/tmp' },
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
    expect(
      await decideHandler?.(mainEvent, { approvalId: 'cmd-1', approved: true }, testAccountKey)
    ).toEqual({
      ok: false,
      code: 'FORBIDDEN',
    });

    // Shell approval window can read status and decide shell (only after an approval-window gesture), but cannot revokeAll.
    expect(await statusHandler?.(shellEvent)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(
      await electronMocks.ipcHandlers.get('desktop:shell-approval-status')?.(shellEvent)
    ).toMatchObject({ ok: true });
    expect(await revokeHandler?.(shellEvent)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(
      await decideHandler?.(shellEvent, { approvalId: 'cmd-1', approved: true }, testAccountKey)
    ).toEqual({
      ok: false,
      code: 'NO_USER_GESTURE',
    });
    panel.webContents.emit('input-event', {}, { type: 'mouseUp' });
    expect(
      await decideHandler?.(shellEvent, { approvalId: 'cmd-1', approved: true }, testAccountKey)
    ).toMatchObject({ ok: true });
    expect(panel.hide).toHaveBeenCalled();
    expect(fake.calls).toContainEqual({
      action: 'decide_shell',
      parameters: { approval_id: 'cmd-1', approved: true, auto_approve_seconds: 0 },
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
        ...['control-hud', 'update-hud'].map((name) => ({
          bundleId: `chat.mindroom.${name}`,
          name,
          path: `/Applications/${name}.app`,
        })),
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
            user_id: '@agent_a:example.org',
            device_id: 'A1',
            ed25519: 'ka',
            allowed_requester_ids: ['@alice:example.org'],
            allowed_agent_names: ['alpha'],
          },
          {
            controller_key: 'ctrl-b',
            user_id: '@agent_b:example.org',
            device_id: 'B1',
            ed25519: 'kb',
            allowed_requester_ids: ['@alice:example.org'],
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
    const upgraded = await access.updateLimits(
      {
        controllerKey: 'ctrl-a',
        agentName: 'Alpha',
        mode: 'full',
      },
      testAccountKey
    );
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
    const restricted = await access.updateLimits(
      {
        controllerKey: 'ctrl-a',
        mode: 'restricted',
        controlDurationSeconds: 300,
      },
      testAccountKey
    );
    expect(restricted.ok).toBe(true);
    expect(fake.calls).toEqual([
      { action: 'grant_control', parameters: { duration_seconds: 300, controller_key: 'ctrl-a' } },
      { action: 'revoke_shell', parameters: { controller_key: 'ctrl-a' } },
    ]);

    // Remove ctrl-b clears its grants and calls remove_controller.
    fake.calls.length = 0;
    access.noteGesture();
    expect((await access.removeController('ctrl-b', testAccountKey)).ok).toBe(true);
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
        await access.login(
          {
            homeserver: 'https://example.org',
            userId: '@alice:example.org',
            method: 'sso',
            loginToken: 'tok-123',
            replace: true,
            cloudflareAccess: false,
          },
          testAccountKey
        )
      ).ok
    ).toBe(true);
    expect(fake.calls).toEqual([
      { action: 'stop', parameters: {} },
      {
        action: 'login',
        parameters: {
          homeserver: 'https://example.org',
          user_id: '@alice:example.org',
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
    expect((await access.killShellHandle('h-9', testAccountKey)).ok).toBe(true);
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
    const loginRes = await access.login(
      {
        homeserver: 'https://example.org',
        userId: '@alice:example.org',
        method: 'sso',
        loginToken: 'tok-1',
      },
      testAccountKey
    );
    expect(loginRes.ok).toBe(true);

    // Other sensitive actions still strictly require a fresh gesture even while setupAuth is active.
    expect(await access.revokeAll()).toEqual({ ok: false, code: 'NO_USER_GESTURE' });
    expect(await access.pickFolder()).toEqual({ ok: false, code: 'NO_USER_GESTURE' });

    // >10s later (e.g. after SSO/UIA), pair succeeds without another click and binds controllerKey.
    now += 45_000;
    const pairRes = await access.pair(
      {
        controller: { userId: '@agent:example.org', deviceId: 'AG1', ed25519: 'ed1' },
        allowedRequesterIds: ['@alice:example.org'],
        allowedAgentNames: ['general'],
        code: 'PAIR-1',
      },
      testAccountKey
    );
    expect(pairRes.ok).toBe(true);
    if (!pairRes.ok) return;

    // Wrong controllerKey is rejected even while setupAuth is active.
    now += 45_000;
    expect(
      await access.finishSetup(
        {
          controllerKey: '@other:example.org:EVIL',
          mode: 'full',
        },
        testAccountKey
      )
    ).toEqual({ ok: false, code: 'NO_USER_GESTURE' });

    // Matching controllerKey succeeds and consumes setupAuth so a replay fails.
    const finishRes = await access.finishSetup(
      {
        controllerKey: pairRes.value.controllerKey,
        agentName: 'General',
        mode: 'full',
      },
      testAccountKey
    );
    expect(finishRes.ok).toBe(true);
    expect(
      await access.finishSetup(
        {
          controllerKey: pairRes.value.controllerKey,
          mode: 'full',
        },
        testAccountKey
      )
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
    const login = {
      homeserver: 'https://example.org',
      userId: '@alice:example.org',
      method: 'sso' as const,
      loginToken: 't',
    };
    const pair = {
      controller: { userId: '@agent:example.org', deviceId: 'AG1', ed25519: 'ed1' },
      allowedRequesterIds: ['@alice:example.org'],
      allowedAgentNames: ['general'],
      code: 'PAIR-1',
    };

    // Without a gesture nothing opens, and login stays closed.
    expect(await access.beginSetup(testAccountKey)).toEqual({ ok: false, code: 'NO_USER_GESTURE' });
    expect(await access.login(login, testAccountKey)).toEqual({
      ok: false,
      code: 'NO_USER_GESTURE',
    });

    // One click: beginSetup consumes the gesture, so nothing else rides on it.
    access.noteGesture();
    expect(await access.beginSetup(testAccountKey)).toEqual({ ok: true, value: undefined });
    expect(await access.revokeAll()).toEqual({ ok: false, code: 'NO_USER_GESTURE' });
    expect(await access.beginSetup(testAccountKey)).toEqual({ ok: false, code: 'NO_USER_GESTURE' });

    // The agent's setup offer takes 15 s: login, pair, and finishSetup still pass without a click.
    now += 15_000;
    expect((await access.login(login, testAccountKey)).ok).toBe(true);
    now += 15_000;
    const paired = await access.pair(pair, testAccountKey);
    expect(paired.ok).toBe(true);
    if (!paired.ok) return;
    // Once a controller is bound, the authorization signs nobody else in.
    expect(await access.login(login, testAccountKey)).toEqual({
      ok: false,
      code: 'NO_USER_GESTURE',
    });
    now += 15_000;
    const { controllerKey } = paired.value;
    expect((await access.finishSetup({ controllerKey, mode: 'full' }, testAccountKey)).ok).toBe(
      true
    );
    expect(await access.finishSetup({ controllerKey, mode: 'full' }, testAccountKey)).toEqual({
      ok: false,
      code: 'NO_USER_GESTURE',
    });

    // A helper that is already signed in pairs straight after the slow offer.
    access.noteGesture();
    expect((await access.beginSetup(testAccountKey)).ok).toBe(true);
    now += 15_000;
    const again = await access.pair(pair, testAccountKey);
    expect(again.ok).toBe(true);
    expect(
      (await access.finishSetup({ controllerKey, mode: 'restricted' }, testAccountKey)).ok
    ).toBe(true);

    // The authorization runs out after 3 minutes.
    access.noteGesture();
    expect((await access.beginSetup(testAccountKey)).ok).toBe(true);
    now += 180_001;
    expect(await access.login(login, testAccountKey)).toEqual({
      ok: false,
      code: 'NO_USER_GESTURE',
    });
    expect(await access.pair(pair, testAccountKey)).toEqual({ ok: false, code: 'NO_USER_GESTURE' });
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
    const login = {
      homeserver: 'https://example.org',
      userId: '@alice:example.org',
      method: 'sso' as const,
      loginToken: 't',
    };
    const pair = {
      controller: { userId: '@agent:example.org', deviceId: 'AG1', ed25519: 'ed1' },
      allowedRequesterIds: ['@alice:example.org'],
      allowedAgentNames: ['general'],
      code: 'PAIR-1',
    };
    const refused = { ok: false, code: 'NO_USER_GESTURE' };
    const loginCalls = (): number => fake.calls.filter((call) => call.action === 'login').length;

    // One click signs the helper in once: a second sign-in is refused, pairing goes on.
    access.noteGesture();
    expect((await access.beginSetup(testAccountKey)).ok).toBe(true);
    expect((await access.login(login, testAccountKey)).ok).toBe(true);
    expect(await access.login({ ...login, replace: true }, testAccountKey)).toEqual(refused);
    expect(loginCalls()).toBe(1);
    const paired = await access.pair(pair, testAccountKey);
    expect(paired.ok).toBe(true);
    if (!paired.ok) return;
    const { controllerKey } = paired.value;

    // After pairing only finishSetup for that controller is left.
    expect(await access.login(login, testAccountKey)).toEqual(refused);
    expect(await access.pair(pair, testAccountKey)).toEqual(refused);
    expect(
      await access.finishSetup({ controllerKey: 'another-key', mode: 'full' }, testAccountKey)
    ).toEqual(refused);
    expect((await access.finishSetup({ controllerKey, mode: 'full' }, testAccountKey)).ok).toBe(
      true
    );
    expect(await access.finishSetup({ controllerKey, mode: 'full' }, testAccountKey)).toEqual(
      refused
    );
    expect(loginCalls()).toBe(1);

    // A sign-in that fails spends the authorization: nothing is left to retry on.
    access.noteGesture();
    expect((await access.beginSetup(testAccountKey)).ok).toBe(true);
    vi.mocked(fake.client.request).mockRejectedValueOnce(new Error('sign-in refused'));
    expect(await access.login(login, testAccountKey)).toMatchObject({
      ok: false,
      message: 'sign-in refused',
    });
    expect(await access.login(login, testAccountKey)).toEqual(refused);
    expect(await access.pair(pair, testAccountKey)).toEqual(refused);
  });

  it('takes desktop:access-begin-setup from the main window only, with an account key', async () => {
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
    expect(
      await beginSetup?.({ sender: otherWc, senderFrame: otherFrame }, testAccountKey)
    ).toEqual({
      ok: false,
      code: 'FORBIDDEN',
    });
    const mainEvent = { sender: mainWc, senderFrame: frame };
    expect(await beginSetup?.(mainEvent, 'extra')).toEqual({ ok: false, code: 'BAD_ARGUMENTS' });
    expect(await beginSetup?.(mainEvent, testAccountKey)).toEqual({ ok: true, value: undefined });
    expect(await beginSetup?.(mainEvent, testAccountKey)).toEqual({
      ok: false,
      code: 'NO_USER_GESTURE',
    });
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
            user_id: '@agent:example.org',
            device_id: 'D1',
            ed25519: 'k1',
            allowed_requester_ids: ['@alice:example.org'],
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
    const downgraded = await access.finishSetup(
      {
        controllerKey: 'ctrl-full',
        mode: 'restricted',
        allowedAppIds: ['primary-screen'],
        shellEnabled: true,
        controlDurationSeconds: 180,
      },
      testAccountKey
    );
    expect(downgraded.ok).toBe(true);
    expect(loadConsent(userDataDir).accounts).toEqual({});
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
    const failed = await brokenAccess.finishSetup(
      {
        controllerKey: 'ctrl-full',
        agentName: 'General',
        mode: 'full',
      },
      testAccountKey
    );
    expect(failed.ok).toBe(false);
    expect(electronMocks.app.setLoginItemSettings).not.toHaveBeenCalled();
  });

  it('durably removes all saved controllers on revokeAll so relaunch never auto-starts the bridge', async () => {
    const userDataDir = makeTempDir();
    const storagePath = makeTempDir();
    writeSavedAccountConfig(storagePath, testAccountKey);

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
    const pair1 = await access1.pair(
      {
        controller: { userId: '@mindroom_general:example.org', deviceId: 'D1', ed25519: 'k1' },
        allowedRequesterIds: ['@alice:example.org'],
        allowedAgentNames: ['general'],
        code: 'C1',
      },
      testAccountKey
    );
    expect(pair1.ok).toBe(true);
    if (!pair1.ok) return;

    access1.noteGesture();
    const finish1 = await access1.finishSetup(
      {
        controllerKey: pair1.value.controllerKey,
        agentName: 'General',
        mode: 'full',
      },
      testAccountKey
    );
    expect(finish1.ok).toBe(true);

    access1.noteGesture();
    const pair2 = await access1.pair(
      {
        controller: { userId: '@mindroom_code:example.org', deviceId: 'D2', ed25519: 'k2' },
        allowedRequesterIds: ['@alice:example.org'],
        allowedAgentNames: ['code'],
        code: 'C2',
      },
      testAccountKey
    );
    expect(pair2.ok).toBe(true);
    if (!pair2.ok) return;

    access1.noteGesture();
    const finish2 = await access1.finishSetup(
      {
        controllerKey: pair2.value.controllerKey,
        agentName: 'Code',
        mode: 'restricted',
        allowedAppIds: ['primary-screen'],
        shellEnabled: true,
      },
      testAccountKey
    );
    expect(finish2.ok).toBe(true);
    expect(fake1.currentStatus().config.controllers).toHaveLength(2);

    // Revoke All Access, then shut down the first DesktopAccess instance.
    fake1.calls.length = 0;
    access1.noteGesture();
    const revoked = await access1.revokeAll();
    expect(revoked.ok).toBe(true);
    expect(fake1.currentStatus().config.controllers).toEqual([]);
    expect(fake1.currentStatus().bridge.state).toBe('stopped');
    expect(loadConsent(userDataDir).accounts).toEqual({});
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
    expect(statusAfterRelaunch.value.accounts[testAccountKey]?.consent).toEqual({});
    expect(statusAfterRelaunch.value.accounts[testAccountKey]?.status.config.controllers).toEqual(
      []
    );
    expect(statusAfterRelaunch.value.accounts[testAccountKey]?.status.bridge.state).toBe('stopped');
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
    const paired = await access.pair(
      {
        controller: { userId: '@mindroom_general:example.org', deviceId: 'D1', ed25519: 'k1' },
        allowedRequesterIds: ['@alice:example.org'],
        allowedAgentNames: ['general'],
        code: 'C1',
      },
      testAccountKey
    );
    expect(paired.ok).toBe(true);
    if (!paired.ok) return;

    access.noteGesture();
    expect(
      (
        await access.finishSetup(
          {
            controllerKey: paired.value.controllerKey,
            agentName: 'General',
            mode: 'full',
          },
          testAccountKey
        )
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
    expect(loadConsent(userDataDir).accounts).toEqual({});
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
    const loginRes = await access.login(
      {
        homeserver: 'https://example.test',
        userId: '@demo_user:example.test',
        method: 'auto',
        loginToken: 'demo_token',
      },
      demoAccountKey
    );
    if (!loginRes.ok) throw new Error(`${loginRes.code}: ${loginRes.message ?? ''}`);

    const expectedSessionFile = path.join(
      userDataDir,
      'desktop-bridge-test',
      'mindroom_data',
      'accounts',
      demoAccountKey,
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
    const loginRes = await access.login(
      {
        homeserver: 'https://example.test',
        userId: '@demo_user:example.test',
        method: 'auto',
        loginToken: 'demo_token',
      },
      demoAccountKey
    );
    if (!loginRes.ok) throw new Error(`${loginRes.code}: ${loginRes.message ?? ''}`);
    expect(loginRes.value.accounts[demoAccountKey]?.status?.shell.pending).toEqual({
      approval_id: 'approval-real-wire-1',
      controller_key: 'controller-1',
      command: 'ls -la',
      cwd: '/tmp',
      requester_id: '@demo:example.test',
      agent_name: 'calendar',
      expires_at_ms: expiresAtMs,
    });
    expect(loginRes.value.accounts[demoAccountKey]?.status?.shell.handles).toEqual([
      {
        handle: 'sh_9',
        command: 'npm test',
        state: 'running',
        started_at_ms: 1_760_000_000_000,
      },
    ]);

    access.noteShellApprovalGesture();
    const decided = await access.decideShell(
      {
        approvalId: 'approval-real-wire-1',
        approved: true,
      },
      demoAccountKey
    );
    expect(decided).toEqual({ ok: true, value: undefined });
    expect(await access.getShellApproval()).toEqual({ ok: true, value: null });
    await access.stop();
    const decision: unknown = JSON.parse(
      fs.readFileSync(path.join(storageDir, 'shell-decisions.jsonl'), 'utf8')
    );
    expect(decision).toMatchObject({ approval_id: 'approval-real-wire-1', approved: true });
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
            user_id: '@mindroom_general:example.org',
            device_id: 'DEV1',
            ed25519: 'key1',
            allowed_requester_ids: ['@alice:example.org'],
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
    const pairResult = await access.pair(
      {
        controller: {
          userId: '@mindroom_writer:example.org',
          deviceId: 'DEV2',
          ed25519: 'key2',
        },
        allowedRequesterIds: ['@alice:example.org'],
        allowedAgentNames: ['writer'],
        code: 'PAIR-2',
      },
      testAccountKey
    );
    expect(pairResult.ok).toBe(true);
    if (!pairResult.ok) return;

    const finishResult = await access.finishSetup(
      {
        controllerKey: pairResult.value.controllerKey,
        agentName: 'writer',
        mode: 'restricted',
        allowedAppIds: ['com.apple.Safari'],
        fileRoots: ['/Users/bas/Code'],
        shellEnabled: false,
      },
      testAccountKey
    );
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
            user_id: '@agent:example.org',
            device_id: 'D1',
            ed25519: 'k1',
            allowed_requester_ids: ['@alice:example.org'],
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
    const repaired = await access1.finishSetup(
      {
        controllerKey: 'ctrl-restricted',
        mode: 'restricted',
        allowedAppIds: ['com.apple.Safari'],
        fileRoots: [],
        shellEnabled: true,
      },
      testAccountKey
    );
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
            user_id: '@agent:example.org',
            device_id: 'D2',
            ed25519: 'k2',
            allowed_requester_ids: ['@alice:example.org'],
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
    const updated = await access2.updateLimits(
      {
        controllerKey: 'ctrl-gui',
        mode: 'restricted',
        allowedAppIds: ['com.apple.Safari'],
        shellEnabled: false,
        controlDurationSeconds: 300,
      },
      testAccountKey
    );
    expect(updated.ok).toBe(true);
    expect(fake2.calls).toEqual([
      {
        action: 'grant_control',
        parameters: { duration_seconds: 300, controller_key: 'ctrl-gui' },
      },
    ]);

    fake2.calls.length = 0;
    access2.noteGesture();
    const finishGui = await access2.finishSetup(
      {
        controllerKey: 'ctrl-gui',
        mode: 'restricted',
        allowedAppIds: ['com.apple.Safari'],
        shellEnabled: false,
      },
      testAccountKey
    );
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
      controller: { userId: '@mindroom_writer:example.org', deviceId: 'W1', ed25519: 'kw1' },
      allowedRequesterIds: ['@alice:example.org'],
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
    const failedPair = await access.pair(pairReq, testAccountKey);
    expect(failedPair).toEqual({
      ok: false,
      code: 'invalid_code',
      message: 'Pairing code expired.',
    });
    expect(fake.currentStatus().config.controllers).toEqual([]);

    // 2. Successful first-time pair followed by abortSetup removes the newly-added controller and clears setupAuth.
    access.noteGesture();
    const paired1 = await access.pair(pairReq, testAccountKey);
    expect(paired1.ok).toBe(true);
    if (!paired1.ok) return;
    const key = paired1.value.controllerKey;
    expect(fake.currentStatus().config.controllers).toHaveLength(1);

    // Wrong controllerKey is refused and does not clear setupAuth.
    expect(await abortHandler?.(mainEvent, 'wrong-key', testAccountKey)).toEqual({
      ok: false,
      code: 'NO_USER_GESTURE',
    });
    expect(fake.currentStatus().config.controllers).toHaveLength(1);

    // Correct controllerKey removes the newly-added controller and consumes setupAuth.
    const aborted1 = await abortHandler?.(mainEvent, key, testAccountKey);
    expect(aborted1).toMatchObject({ ok: true });
    expect(fake.currentStatus().config.controllers).toEqual([]);
    expect(await access.abortSetup(key, testAccountKey)).toEqual({
      ok: false,
      code: 'NO_USER_GESTURE',
    });
    expect(await access.finishSetup({ controllerKey: key, mode: 'full' }, testAccountKey)).toEqual({
      ok: false,
      code: 'NO_USER_GESTURE',
    });

    // 3. Complete a full pairing so the controller already exists.
    access.noteGesture();
    const paired2 = await access.pair(pairReq, testAccountKey);
    expect(paired2.ok).toBe(true);
    expect(
      (await access.finishSetup({ controllerKey: key, mode: 'full' }, testAccountKey)).ok
    ).toBe(true);
    expect(fake.currentStatus().config.controllers).toHaveLength(1);

    // Re-pair fails at helper pair RPC: existing controller MUST remain intact.
    fake.calls.length = 0;
    failNextPair = true;
    access.noteGesture();
    const failedRepair = await access.pair(pairReq, testAccountKey);
    expect(failedRepair).toMatchObject({ ok: false, code: 'invalid_code' });
    expect(fake.currentStatus().config.controllers).toHaveLength(1);
    expect(fake.calls.some((c) => c.action === 'remove_controller')).toBe(false);

    // Re-pair succeeds at helper pair RPC, then abortSetup clears setupAuth WITHOUT removing existing controller.
    fake.calls.length = 0;
    access.noteGesture();
    expect((await access.pair(pairReq, testAccountKey)).ok).toBe(true);
    const abortedRepair = await access.abortSetup(key, testAccountKey);
    expect(abortedRepair).toMatchObject({ ok: true });
    expect(fake.currentStatus().config.controllers).toHaveLength(1);
    expect(fake.calls.some((c) => c.action === 'remove_controller')).toBe(false);
    expect(await access.finishSetup({ controllerKey: key, mode: 'full' }, testAccountKey)).toEqual({
      ok: false,
      code: 'NO_USER_GESTURE',
    });

    // Expired setupAuth cannot call abortSetup.
    access.noteGesture();
    expect((await access.pair(pairReq, testAccountKey)).ok).toBe(true);
    now += 180_001;
    expect(await access.abortSetup(key, testAccountKey)).toEqual({
      ok: false,
      code: 'NO_USER_GESTURE',
    });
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
            user_id: '@agent:example.org',
            device_id: 'DEV_SH',
            ed25519: 'ed_sh',
            allowed_requester_ids: ['@alice:example.org'],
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
    const updated = await access.updateLimits(
      {
        controllerKey: 'ctrl-shell-only',
        mode: 'restricted',
        allowedAppIds: [],
        shellEnabled: true,
        controlDurationSeconds: 900,
        shellAutoApproveSeconds: 900,
      },
      testAccountKey
    );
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
            user_id: '@agent:example.org',
            device_id: 'DEV_R',
            ed25519: 'ed_r',
            allowed_requester_ids: ['@alice:example.org'],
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
    const preserved = await access.finishSetup(
      {
        controllerKey: 'ctrl-full-roots',
        agentName: 'Code',
        mode: 'full',
      },
      testAccountKey
    );
    expect(preserved.ok).toBe(true);
    expect(fake.currentStatus().config.allowed_app_ids).toEqual([
      'com.apple.Safari',
      'primary-screen',
    ]);
    expect(fake.currentStatus().config.file_roots).toEqual(['/Users/demo/old']);

    // Edit limits replaces both lists instead of unioning with the old ones.
    access.noteGesture();
    const replaced = await access.finishSetup(
      {
        controllerKey: 'ctrl-full-roots',
        agentName: 'Code',
        mode: 'full',
        allowedAppIds: ['primary-screen'],
        fileRoots: ['/Users/demo/new'],
      },
      testAccountKey
    );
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
    expect(
      (await h.access.finishSetup({ controllerKey: 'ctrl-demo', mode: 'full' }, testAccountKey)).ok
    ).toBe(true);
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
    const res2 = await h2.access.finishSetup(
      { controllerKey: 'ctrl-demo', mode: 'full' },
      testAccountKey
    );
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
    const resRelaunch = await hRelaunch.access.finishSetup(
      {
        controllerKey: 'ctrl-demo',
        mode: 'full',
      },
      testAccountKey
    );
    expect(resRelaunch.ok && resRelaunch.value.relaunchRequired).toBe(true);
    expect(hRelaunch.permCalls()).toEqual([]);
    expect(hRelaunch.openExternal).not.toHaveBeenCalled();

    const h3 = makeAutoPermHarness({ axTrusted: true, screenRecording: 'granted' });
    h3.access.noteGesture();
    expect(
      (await h3.access.finishSetup({ controllerKey: 'ctrl-demo', mode: 'full' }, testAccountKey)).ok
    ).toBe(true);
    expect(h3.permCalls()).toEqual([]);
    expect(h3.openExternal).not.toHaveBeenCalled();
  });

  it('handles updateLimits, helper-pushed auto-advance, TTL expiry, cancellations, errors, and platform/testHelper guards', async () => {
    // Shell-only finishSetup skips permissions; enabling GUI apps in updateLimits stages + auto-advances on helper push.
    const h = makeAutoPermHarness({ allowedAppIds: [] });
    h.access.noteGesture();
    expect(
      (
        await h.access.finishSetup(
          {
            controllerKey: 'ctrl-demo',
            mode: 'restricted',
            allowedAppIds: [],
          },
          testAccountKey
        )
      ).ok
    ).toBe(true);
    expect(h.permCalls()).toEqual([]);

    h.access.noteGesture();
    expect(
      (
        await h.access.updateLimits(
          {
            controllerKey: 'ctrl-demo',
            mode: 'restricted',
            allowedAppIds: ['com.example.Browser'],
          },
          testAccountKey
        )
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
        await fullH.access.updateLimits(
          {
            controllerKey: 'ctrl-demo',
            mode: 'full',
            fileRoots: ['/Users/demo/Projects'],
          },
          testAccountKey
        )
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
      (
        await upgradeH.access.updateLimits(
          { controllerKey: 'ctrl-demo', mode: 'full' },
          testAccountKey
        )
      ).ok
    ).toBe(true);
    expect(upgradeH.permCalls().map((c) => c.parameters)).toEqual([
      { permission: 'accessibility' },
    ]);

    // Expiry (180 s), stop(), revokeAll(), removeController(), and clearing GUI apps all cancel auto-advance.
    for (const cancel of ['expire', 'stop', 'revokeAll', 'removeController', 'clearGui'] as const) {
      const c = makeAutoPermHarness();
      c.access.noteGesture();
      expect(
        (await c.access.finishSetup({ controllerKey: 'ctrl-demo', mode: 'full' }, testAccountKey))
          .ok
      ).toBe(true);
      if (cancel === 'expire') c.setNow(1_180_000);
      else if (cancel === 'stop') await c.access.stop();
      else if (cancel === 'revokeAll') {
        c.access.noteGesture();
        await c.access.revokeAll();
      } else if (cancel === 'removeController') {
        c.access.noteGesture();
        await c.access.removeController('ctrl-demo', testAccountKey);
      } else {
        c.access.noteGesture();
        await c.access.updateLimits(
          {
            controllerKey: 'ctrl-demo',
            mode: 'restricted',
            allowedAppIds: [],
          },
          testAccountKey
        );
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
    expect(
      (await errH.access.finishSetup({ controllerKey: 'ctrl-demo', mode: 'full' }, testAccountKey))
        .ok
    ).toBe(true);
    expect(errH.openExternal).not.toHaveBeenCalled();

    // Non-darwin and isTestHelper never auto-request permissions.
    for (const guard of [{ platform: 'linux' as const }, { isTestHelper: true }]) {
      const g = makeAutoPermHarness(guard);
      g.access.noteGesture();
      expect(
        (await g.access.finishSetup({ controllerKey: 'ctrl-demo', mode: 'full' }, testAccountKey))
          .ok
      ).toBe(true);
      expect(g.permCalls()).toEqual([]);
      expect(g.openExternal).not.toHaveBeenCalled();
    }
  });
});

describe('shell decision IPC', () => {
  it('requires a non-blank shell approval ID', () => {
    expect(parseDecideShellRequest({ approvalId: 'opaque', approved: true })).toMatchObject({
      approvalId: 'opaque',
    });
    expect(parseDecideShellRequest({ approvalId: '  ', approved: true })).toBeUndefined();
  });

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
            user_id: '@mindroom_code:example.org',
            device_id: 'DEV1',
            ed25519: 'ed1',
            allowed_requester_ids: ['@alice:example.org'],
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
        allow_loopback: false,
        executable_path: '/Applications/Chromium.app/Contents/MacOS/Chromium',
        user_data_dir: null,
        runtime: 'available',
        extension: 'disabled',
        reconnect_token_configured: false,
        last_error: null,
        stable_targeting: false,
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
    expect(await setHandler?.(mainEvent, { enabled: true, mode: 'cdp' }, testAccountKey)).toEqual({
      ok: false,
      code: 'NO_USER_GESTURE',
    });

    // Invalid payload fails IPC parsing without consuming gesture.
    access.noteGesture();
    expect(
      await setHandler?.(
        mainEvent,
        { enabled: true, mode: 'cdp', cdpUrl: 'javascript:alert(1)' },
        testAccountKey
      )
    ).toEqual({
      ok: false,
      code: 'BAD_ARGUMENTS',
    });

    // Valid setBrowserConfig saves mode and URL with the existing executable, then restores live grants.
    const saved = (await setHandler?.(
      mainEvent,
      {
        enabled: true,
        mode: 'cdp',
        cdpUrl: 'http://127.0.0.1:9222',
      },
      testAccountKey
    )) as { ok: true; value: DesktopAccessSnapshot };
    expect(saved.ok).toBe(true);
    expect(saved.value.accounts[testAccountKey]?.status.browser).toMatchObject({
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
        allow_loopback: false,
      },
    });

    // Connect and disconnect call browser_connect and browser_disconnect with empty params.
    access.noteGesture();
    const connected = (await connectHandler?.(mainEvent, testAccountKey)) as {
      ok: true;
      value: DesktopAccessSnapshot;
    };
    expect(connected.ok).toBe(true);
    expect(connected.value.accounts[testAccountKey]?.status.browser?.extension).toBe('connected');

    access.noteGesture();
    const disconnected = (await disconnectHandler?.(mainEvent, testAccountKey)) as {
      ok: true;
      value: DesktopAccessSnapshot;
    };
    expect(disconnected.ok).toBe(true);
    expect(disconnected.value.accounts[testAccountKey]?.status.browser?.extension).toBe(
      'disconnected'
    );
    expect(fake.calls.slice(-2)).toEqual([
      { action: 'browser_connect', parameters: {} },
      { action: 'browser_disconnect', parameters: {} },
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

  it('preserves browser settings published while stopping the bridge', async () => {
    electronMocks.Tray.mockImplementation(function () {
      return makeFakeTrayInstance();
    });
    const { fake, access } = setupBrowserAccess(5, { mode: 'profile', allow_loopback: false });
    await fake.client.start();
    const before = fake.currentStatus();
    fake.pushStatus({ bridge: { ...before.bridge, state: 'observe_only' } });

    const browser = {
      mode: 'cdp' as const,
      cdp_url: 'http://127.0.0.1:9223',
      executable_path: '/Applications/Chromium.app/Contents/MacOS/Chromium',
      user_data_dir: '/tmp/browser-profile',
      allow_loopback: true,
    };
    const request = vi.mocked(fake.client.request);
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (action, parameters) => {
      const result = await original(action, parameters);
      if (action === 'stop') {
        fake.pushStatus({
          config: { ...fake.currentStatus().config, revision: 6 },
          browser: { ...before.browser!, ...browser },
        });
      }
      return result;
    });

    access.noteGesture();
    expect(await access.setBrowserConfig({ enabled: true }, testAccountKey)).toMatchObject({
      ok: true,
      value: { accounts: { [testAccountKey]: { status: { browser } } } },
    });
    expect(fake.calls).toContainEqual({
      action: 'set_browser_config',
      parameters: { expected_revision: 6, browser: { enabled: true, ...browser } },
    });
  });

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
    expect(
      await setHandler?.(mainEvent, { enabled: true, allowLoopback: 'yes' }, testAccountKey)
    ).toEqual({
      ok: false,
      code: 'BAD_ARGUMENTS',
    });

    const enabledRes = (await setHandler?.(
      mainEvent,
      {
        enabled: true,
        allowLoopback: true,
      },
      testAccountKey
    )) as { ok: true; value: DesktopAccessSnapshot };
    expect(enabledRes.ok).toBe(true);
    expect(enabledRes.value.accounts[testAccountKey]?.status.browser).toMatchObject({
      mode: 'cdp',
      cdp_url: 'http://127.0.0.1:9222',
      allow_loopback: true,
    });

    // Partial update preserves allow_loopback: true.
    access.noteGesture();
    const switchedRes = (await setHandler?.(
      mainEvent,
      {
        enabled: true,
        mode: 'extension',
        cdpUrl: null,
      },
      testAccountKey
    )) as { ok: true; value: DesktopAccessSnapshot };
    expect(switchedRes.ok).toBe(true);
    expect(switchedRes.value.accounts[testAccountKey]?.status.browser).toMatchObject({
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
            user_id: '@mindroom_code:example.org',
            device_id: 'DEV1',
            ed25519: 'ed1',
            allowed_requester_ids: ['@alice:example.org'],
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
    const res = await access.setBrowserConfig(
      { enabled: true, allowLoopback: true },
      testAccountKey
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.accounts[testAccountKey]?.status.bridge.state).toBe('control');
      expect(res.value.accounts[testAccountKey]?.status.browser).toMatchObject({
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
});

describe('desktop access browser extension RPCs', () => {
  const extensionDir = '/fixture-home/browser-extension';
  const extensionId = 'a'.repeat(32);
  const installation = {
    extension_dir: extensionDir,
    extension_id: extensionId,
    installed_extension_id: extensionId,
    id_matches: true,
    installed_version: '1.2.3',
    bundled_version: '1.2.3',
    update_available: false,
    extension_error: null,
    browsers: [],
  };
  const availableBundle = {
    installation: {
      ...installation,
      installed_extension_id: null,
      id_matches: false,
      installed_version: null,
      extension_error: {
        code: 'extension_missing',
        message: 'The unpacked extension is not installed.',
      },
    },
  };
  const notInstalled = { installed: false, installedManifestBrowsers: [], syncError: null };
  const makeHarness = (
    extensionRequest?: Parameters<typeof createFakeBridgeClient>[1],
    { helperMissing = false, saved = false, initial = makeBaseStatus() } = {}
  ) => {
    const storagePath = makeTempDir();
    if (saved) writeSavedAccountConfig(storagePath, testAccountKey);
    const fake = createFakeBridgeClient(initial, extensionRequest);
    electronMocks.Tray.mockImplementation(function () {
      return makeFakeTrayInstance();
    });
    const openPath = vi.fn(async () => '');
    const onStatusChange = vi.fn<(snapshot: DesktopAccessSnapshot) => void>();
    const access = createDesktopAccess({
      platform: 'darwin',
      userDataDir: makeTempDir(),
      storagePath,
      openPath,
      preload: '/fake/preload.js',
      isQuitting: () => false,
      resolution: helperMissing
        ? { availability: 'helper_missing' }
        : { availability: 'available', binaryPath: '/fake/helper' },
      createBridgeProcess: ({ onStatus }) => {
        fake.setOnStatus(onStatus);
        return fake.client;
      },
      onStatusChange,
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });
    return { access, openPath, onStatusChange, fake };
  };

  it('inspects until extension mode opts in, then caches a successful device install', async () => {
    const request = vi.fn(async (action: string) =>
      action === 'inspect_browser_extension' ? availableBundle : { installation }
    );
    const { access } = makeHarness(request, { saved: true });
    await access.start();
    expect(await access.getStatus()).toMatchObject({
      ok: true,
      value: {
        browserExtension: {
          installed: true,
          extensionDir,
          bundledVersion: '1.2.3',
          syncError: null,
        },
      },
    });
    access.noteGesture();
    expect(
      await access.setBrowserConfig({ enabled: true, mode: 'profile' }, testAccountKey)
    ).toMatchObject({ ok: true });
    expect(request.mock.calls).toEqual([['inspect_browser_extension', {}]]);

    access.noteGesture();
    expect(
      await access.setBrowserConfig({ enabled: true, mode: 'extension' }, testAccountKey)
    ).toMatchObject({
      ok: true,
      value: { browserExtension: { installed: true, extensionDir, extensionId } },
    });
    await access.getStatus();
    expect(request.mock.calls).toEqual([
      ['inspect_browser_extension', {}],
      ['inspect_browser_extension', {}],
      ['install_browser_extension', {}],
    ]);
  });

  it('writes extension files under the test helper home, not the inherited home', async () => {
    const userDataDir = makeTempDir();
    const inheritedHome = makeTempDir();
    const inheritedRelay = path.join(inheritedHome, 'existing-relay.sock');
    const testHome = path.join(userDataDir, 'desktop-bridge-test');
    const extensionDir = path.join(testHome, 'browser-extension');
    const helper = path.join(userDataDir, 'extension-helper.mjs');
    const reportedRelay = path.join(userDataDir, 'relay-path');
    fs.writeFileSync(
      helper,
      `#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
const write = (frame) => console.log(JSON.stringify(frame));
const extensionDir = path.join(os.homedir(), 'browser-extension');
write({ type: 'hello', protocol_version: 2 });
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { action, request_id } = JSON.parse(line);
  if (action === 'install_browser_extension') {
    fs.mkdirSync(extensionDir, { recursive: true });
    fs.writeFileSync(${JSON.stringify(reportedRelay)}, process.env.MINDROOM_BROWSER_RELAY_SOCKET ?? '');
  }
  const result = action === 'status'
    ? { status: { device: {}, accounts: {} } }
    : { installation: { ...${JSON.stringify(installation)}, extension_dir: extensionDir } };
  write({ type: 'response', request_id, ok: true, result });
});
`,
      { mode: 0o755 }
    );
    const openPath = vi.fn(async () => '');
    const access = createDesktopAccess({
      platform: 'linux',
      userDataDir,
      isTestHelper: true,
      openPath,
      preload: '/fake/preload.js',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: helper },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    vi.stubEnv('HOME', inheritedHome);
    vi.stubEnv('MINDROOM_BROWSER_RELAY_SOCKET', inheritedRelay);
    try {
      access.noteGesture();
      await expect(access.openBrowserExtensionDir()).resolves.toEqual({
        ok: true,
        value: { ok: true, extensionDir },
      });
      expect(openPath).toHaveBeenCalledWith(extensionDir);
      expect(fs.existsSync(extensionDir)).toBe(true);
      expect(fs.readdirSync(inheritedHome)).toEqual([]);
      expect(fs.readFileSync(reportedRelay, 'utf8')).toBe(path.join(testHome, 'run', 's'));
    } finally {
      await access.stop();
      vi.unstubAllEnvs();
    }
  });

  it.each(['startup', 'configuration restart'])(
    'settles the extension install attempt before account %s',
    async (scenario) => {
      const cold = scenario === 'startup';
      const initial = makeBaseStatus();
      initial.config.enabled = true;
      initial.config.allowed_app_ids = ['com.example.Editor'];
      initial.config.controllers = [
        {
          controller_key: 'controller',
          user_id: '@controller:example.org',
          device_id: 'DEV',
          ed25519: 'key',
          allowed_agent_names: ['code'],
          allowed_requester_ids: ['@alice:example.org'],
        },
      ];
      initial.browser = {
        ...initial.browser!,
        configured: true,
        mode: cold ? 'extension' : 'profile',
      };
      let finishInspection!: () => void;
      const inspecting = new Promise<void>((resolve) => {
        finishInspection = resolve;
      });
      let finishInstall!: () => void;
      const installing = new Promise<void>((resolve) => {
        finishInstall = resolve;
      });
      let blockInspection = cold;
      const request = vi.fn(async (action: string) => {
        if (action === 'inspect_browser_extension') {
          if (blockInspection) await inspecting;
          return availableBundle;
        }
        await installing;
        throw new DesktopHelperError('install_failed', 'Could not stage extension.');
      });
      const { access, fake, onStatusChange } = makeHarness(request, { saved: true, initial });
      if (!cold) {
        await access.start();
        fake.calls.length = 0;
        request.mockClear();
        blockInspection = true;
      }
      access.noteGesture();
      const starting = cold
        ? access.start()
        : access.setBrowserConfig({ enabled: true, mode: 'extension' }, testAccountKey);
      try {
        await vi.waitFor(() =>
          expect(request).toHaveBeenCalledWith('inspect_browser_extension', {})
        );
        expect(fake.calls.map(({ action }) => action)).not.toContain('start');
        finishInspection();
        await vi.waitFor(() =>
          expect(request).toHaveBeenCalledWith('install_browser_extension', {})
        );
        expect(fake.calls.map(({ action }) => action)).not.toContain('start');
        finishInstall();
        await starting;
        // The account start emits a passive status update, which must not retry the writer.
        expect(onStatusChange.mock.lastCall?.[0]).toMatchObject({
          accounts: { [testAccountKey]: { status: { bridge: { state: 'observe_only' } } } },
          browserExtension: { installed: false, syncError: 'Could not stage extension.' },
        });
        expect(
          request.mock.calls.filter(([action]) => action === 'install_browser_extension')
        ).toHaveLength(1);
      } finally {
        finishInspection();
        finishInstall();
        await starting;
        await access.stop();
      }
    }
  );

  it.each(['linked', 'dangling'])(
    'preserves a %s extension directory at startup and on folder clicks',
    async (kind) => {
      const root = makeTempDir();
      const extensionDir = path.join(root, 'browser-extension');
      const source = path.join(root, 'developer-extension');
      if (kind === 'linked') fs.mkdirSync(source);
      fs.symlinkSync(source, extensionDir, 'dir');
      const request = vi.fn(async (action: string) => ({
        installation: {
          ...(action === 'inspect_browser_extension' && kind === 'dangling'
            ? availableBundle.installation
            : installation),
          extension_dir: extensionDir,
        },
      }));
      const initial = makeBaseStatus();
      initial.browser = { ...initial.browser!, configured: true, mode: 'extension' };
      const { access, openPath } = makeHarness(request, { saved: true, initial });

      await access.start();
      expect(request).not.toHaveBeenCalledWith('install_browser_extension', {});
      expect(request).toHaveBeenCalledWith('inspect_browser_extension', {});
      const error = `Extension install directory must not be a symbolic link: ${extensionDir}`;
      await expect(access.getStatus()).resolves.toMatchObject({
        ok: true,
        value: { browserExtension: { installed: false, extensionDir, syncError: error } },
      });
      access.noteGesture();
      await expect(access.openBrowserExtensionDir()).resolves.toEqual({
        ok: true,
        value: { ok: false, extensionDir, error },
      });
      expect(request).not.toHaveBeenCalledWith('install_browser_extension', {});
      expect(openPath).not.toHaveBeenCalled();
      expect(fs.readlinkSync(extensionDir)).toBe(source);
    }
  );

  it('coalesces folder clicks during an inspection and opens only the installed path', async () => {
    let finishInspection!: () => void;
    const inspected = new Promise<void>((resolve) => {
      finishInspection = resolve;
    });
    const request = vi.fn(async (action: string) => {
      if (action === 'inspect_browser_extension') {
        await inspected;
        return availableBundle;
      }
      return { installation };
    });
    const { access, openPath, fake } = makeHarness(request);
    await expect(access.openBrowserExtensionDir()).resolves.toEqual({
      ok: false,
      code: 'NO_USER_GESTURE',
    });
    expect(fake.client.start).not.toHaveBeenCalled();
    access.noteGesture();
    const first = access.openBrowserExtensionDir();
    access.noteGesture();
    const second = access.openBrowserExtensionDir();
    await vi.waitFor(() => expect(request.mock.calls).toEqual([['inspect_browser_extension', {}]]));
    expect(openPath).not.toHaveBeenCalled();
    finishInspection();

    expect(await Promise.all([first, second])).toEqual(
      Array(2).fill({ ok: true, value: { ok: true, extensionDir } })
    );
    expect(request.mock.calls).toEqual([
      ['inspect_browser_extension', {}],
      ['inspect_browser_extension', {}],
      ['install_browser_extension', {}],
    ]);
    expect(openPath).toHaveBeenCalledWith(extensionDir);
    openPath.mockResolvedValueOnce('Finder could not open folder');
    access.noteGesture();
    await expect(access.openBrowserExtensionDir()).resolves.toEqual({
      ok: true,
      value: { ok: false, extensionDir, error: 'Finder could not open folder' },
    });
  });

  it.each(['missing', 'stopped', 'v1', 'unknown_action', 'invalid_request'])(
    'degrades gracefully with %s helper support',
    async (mode) => {
      const request = vi.fn(() =>
        Promise.reject(new DesktopHelperError(mode, 'Native desktop action is unsupported.'))
      );
      const unsupported = mode === 'unknown_action' || mode === 'invalid_request';
      const { access, fake, openPath } = makeHarness(unsupported ? request : undefined, {
        helperMissing: mode === 'missing',
        saved: mode !== 'stopped' && mode !== 'missing',
      });
      const helperRunning = mode !== 'missing' && mode !== 'stopped';
      await access.start();
      await expect(access.getStatus()).resolves.toMatchObject({
        ok: true,
        value: { helperRunning, helperError: null, browserExtension: notInstalled },
      });
      if (mode === 'stopped') {
        expect(fake.client.start).not.toHaveBeenCalled();
        await access.stop();
      }
      access.noteGesture();
      await expect(access.openBrowserExtensionDir()).resolves.toMatchObject({
        ok: true,
        value: {
          ok: false,
          error: 'Bundled browser extension is not available in this Desktop Helper.',
        },
      });
      expect(request).toHaveBeenCalledTimes(unsupported ? 1 : 0);
      expect(openPath).not.toHaveBeenCalled();
    }
  );

  it('retries a failed install on status refresh, not on passive status updates', async () => {
    let busy = true;
    const request = vi.fn(async (action: string) => {
      if (action === 'inspect_browser_extension') return availableBundle;
      if (busy) throw new DesktopHelperError('busy', 'Try again.');
      return { installation };
    });
    const { access, fake, onStatusChange } = makeHarness(request, { saved: true });
    await access.start();
    access.noteGesture();
    await expect(
      access.setBrowserConfig({ enabled: true, mode: 'extension' }, testAccountKey)
    ).resolves.toMatchObject({
      ok: true,
      value: { browserExtension: { installed: false, syncError: 'Try again.' } },
    });
    busy = false;
    request.mockClear();
    fake.pushStatus({});
    expect(onStatusChange.mock.lastCall?.[0]).toMatchObject({
      browserExtension: { installed: false, syncError: 'Try again.' },
    });
    expect(request).not.toHaveBeenCalled();
    await expect(access.getStatus()).resolves.toMatchObject({
      ok: true,
      value: { browserExtension: { installed: true, syncError: null } },
    });
    expect(request.mock.calls).toEqual([
      ['inspect_browser_extension', {}],
      ['install_browser_extension', {}],
    ]);
  });

  it('keeps bundle metadata after an install failure and opens only after a folder retry succeeds', async () => {
    let busy = true;
    const request = vi.fn(async (action: string) => {
      if (action === 'inspect_browser_extension') return availableBundle;
      if (busy) throw new DesktopHelperError('busy', 'Try again.');
      return { installation };
    });
    const { access, openPath } = makeHarness(request, { saved: true });
    await access.start();
    access.noteGesture();
    await expect(
      access.setBrowserConfig({ enabled: true, mode: 'extension' }, testAccountKey)
    ).resolves.toMatchObject({
      ok: true,
      value: {
        browserExtension: {
          installed: false,
          extensionDir,
          bundledVersion: '1.2.3',
          syncError: 'Try again.',
        },
      },
    });
    access.noteGesture();
    await expect(access.openBrowserExtensionDir()).resolves.toEqual({
      ok: true,
      value: { ok: false, extensionDir, error: 'Try again.' },
    });
    expect(openPath).not.toHaveBeenCalled();

    busy = false;
    access.noteGesture();
    await expect(access.openBrowserExtensionDir()).resolves.toEqual({
      ok: true,
      value: { ok: true, extensionDir },
    });
    expect(openPath).toHaveBeenCalledExactlyOnceWith(extensionDir);
    await expect(access.getStatus()).resolves.toMatchObject({
      ok: true,
      value: { browserExtension: { installed: true, syncError: null } },
    });
  });

  it.each(['stop', 'revokeAll', 'revokeAccount'] as const)(
    'discards a late install after %s',
    async (fence) => {
      let finishInstall!: () => void;
      const installing = new Promise<void>((resolve) => {
        finishInstall = resolve;
      });
      const request = vi.fn(async (action: string) => {
        if (action === 'inspect_browser_extension')
          return { installation: { ...availableBundle.installation, bundled_version: null } };
        await installing;
        return { installation };
      });
      const { access, openPath, onStatusChange } = makeHarness(request, { saved: true });
      await access.start();
      access.noteGesture();
      const opening = access.openBrowserExtensionDir();
      await vi.waitFor(() =>
        expect(request).toHaveBeenLastCalledWith('install_browser_extension', {})
      );
      access.noteGesture();
      if (fence === 'stop') await access.stop();
      else if (fence === 'revokeAll') expect(await access.revokeAll()).toMatchObject({ ok: true });
      else expect(await access.revokeAccount(testAccountKey)).toMatchObject({ ok: true });
      onStatusChange.mockClear();
      finishInstall();

      await expect(opening).resolves.toMatchObject({ ok: true, value: { ok: false } });
      expect(openPath).not.toHaveBeenCalled();
      expect(onStatusChange).not.toHaveBeenCalled();
      await expect(access.getStatus()).resolves.toMatchObject({
        ok: true,
        value: { browserExtension: { installed: false } },
      });
    }
  );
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
            user_id: '@mindroom_general:example.org',
            device_id: 'DEV1',
            ed25519: 'key1',
            allowed_requester_ids: ['@alice:example.org'],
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

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const native = { show: vi.fn(), hide: vi.fn(), dispose: vi.fn(), pid: () => 321 };
    const startNativeHud = vi.fn<StartNativeHud>().mockReturnValue(native);
    let stopShortcutHandler: (() => void) | undefined;
    const registerStopShortcut = vi.fn((cb: () => void) => {
      stopShortcutHandler = cb;
      return true;
    });
    const unregisterStopShortcut = vi.fn();

    const access = createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      userDataDir,
      storagePath,
      preload: '/app/preload.cjs',
      enableControlHud: true,
      nativeBinaryPath: '/app/mindroom-control-hud',
      nativeIconPath: '/app/icon.icns',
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
      createControlHud: ({ onStop, platform, appNamesById, nativeBinaryPath, nativeIconPath }) => {
        expect(nativeBinaryPath).toBe('/app/mindroom-control-hud');
        expect(nativeIconPath).toBe('/app/icon.icns');
        return createDesktopControlHud({
          onStop,
          platform,
          appNamesById,
          startNativeHud,
          registerStopShortcut,
          unregisterStopShortcut,
        });
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    await access.listInstalledApps();
    await fake.client.start();

    // Observe-only bridge state keeps HUD hidden and leaves the stop shortcut unregistered.
    expect(native.show).not.toHaveBeenCalled();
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
    expect(native.show).not.toHaveBeenCalled();
    expect(registerStopShortcut).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    // Active action shows HUD with target app display name and registers shortcut once.
    pushControl({ action: 'click', app_id: 'com.tinyspeck.slackmacgap' });
    expect(registerStopShortcut).toHaveBeenCalledTimes(1);
    expect(native.show).toHaveBeenCalledTimes(1);
    expect(native.show).toHaveBeenLastCalledWith(
      expect.objectContaining({ label: 'Controlling Slack', stopHint: '⌘⇧Esc' })
    );
    expect(access.controlHudPid()).toBe(321);

    // Clearing active_action lingers smoothly across rapid back-to-back actions, then hides after lingerMs.
    pushControl(null);
    expect(native.hide).not.toHaveBeenCalled();
    expect(unregisterStopShortcut).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(500);
    pushControl({ action: 'type', app_id: 'com.apple.Safari' });
    expect(vi.getTimerCount()).toBe(0);
    expect(native.hide).not.toHaveBeenCalled();
    expect(registerStopShortcut).toHaveBeenCalledTimes(1);
    expect(native.show).toHaveBeenLastCalledWith(
      expect.objectContaining({ label: 'Controlling Safari' })
    );
    expect(startNativeHud).toHaveBeenCalledOnce();

    pushControl(null);
    vi.advanceTimersByTime(HUD_DEFAULT_LINGER_MS - 1);
    expect(native.hide).not.toHaveBeenCalled();
    expect(unregisterStopShortcut).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(native.hide).toHaveBeenCalledTimes(1);
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(1);

    // Pressing the stop shortcut during linger cancels the timer immediately and revokes control/shell without wiping pairing or consent.
    pushControl({ action: 'click', app_id: 'com.tinyspeck.slackmacgap' });
    expect(registerStopShortcut).toHaveBeenCalledTimes(2);

    vi.mocked(fake.client.request).mockRejectedValueOnce(new Error('Control revoke failed.'));
    await expect(access.stopActiveControl()).rejects.toThrow('Control revoke failed.');
    expect(fake.calls.map((c) => c.action)).toEqual(['revoke_shell']);
    expect(native.hide).toHaveBeenCalledTimes(1);
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(1);
    fake.calls.length = 0;

    pushControl(null);
    expect(vi.getTimerCount()).toBe(1);
    stopShortcutHandler?.();
    expect(vi.getTimerCount()).toBe(0);
    await vi.waitFor(() => {
      expect(fake.calls.map((c) => c.action)).toEqual(['revoke_control', 'revoke_shell']);
    });
    expect(fake.currentStatus().bridge.state).toBe('observe_only');
    expect(fake.currentStatus().authority.control_available).toBe(false);
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(2);
    expect(native.hide).toHaveBeenCalledTimes(2);
    expect(fake.currentStatus().config.controllers).toHaveLength(1);
    expect(fake.currentStatus().config.controllers[0]?.controller_key).toBe('ctrl-hud');
    expect(
      loadConsent(userDataDir).accounts[testAccountKey]?.controllers['ctrl-hud']
    ).toMatchObject({
      mode: 'full',
      agentName: 'General',
    });

    // Clicking the HUD Stop button during linger also cancels the timer immediately and preserves pairing and consent.
    pushControl({ action: 'click', app_id: 'com.tinyspeck.slackmacgap' });
    expect(registerStopShortcut).toHaveBeenCalledTimes(3);
    pushControl(null);
    expect(vi.getTimerCount()).toBe(1);
    startNativeHud.mock.calls[0]?.[0].onEvent('stop');
    expect(vi.getTimerCount()).toBe(0);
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
    expect(loadConsent(userDataDir).accounts[testAccountKey]?.controllers['ctrl-hud']?.mode).toBe(
      'full'
    );

    // Calling access.stop() while lingering cancels the timer, destroys the HUD, and unregisters the shortcut.
    pushControl({ action: 'click', app_id: 'com.tinyspeck.slackmacgap' });
    expect(registerStopShortcut).toHaveBeenCalledTimes(4);
    pushControl(null);
    expect(vi.getTimerCount()).toBe(1);

    await access.stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(native.dispose).toHaveBeenCalledTimes(1);
    expect(access.controlHudPid()).toBeUndefined();
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(4);
    expect(await access.getStatus()).toMatchObject({
      ok: true,
      value: { accounts: {}, helperRunning: false },
    });
  });

  it('swallows HUD update failures so syncUi and onStatus remain resilient', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const userDataDir = makeTempDir();
    const fake = createFakeBridgeClient(makeBaseStatus());
    const onStatusChange = vi.fn();

    createDesktopAccess({
      platform: 'darwin',
      arch: 'arm64',
      enableControlHud: true,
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
        controlHudPid: () => undefined,
      }),
      onStatusChange,
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    await expect(fake.client.start()).resolves.toBeUndefined();
    expect(onStatusChange).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        helperRunning: true,
        accounts: expect.objectContaining({ [testAccountKey]: expect.any(Object) }),
      })
    );
    expect(warn).toHaveBeenCalledWith('[desktop control HUD] Could not update:', expect.any(Error));
    warn.mockRestore();
  });

  it.each(['linux', 'win32'] as const)('does not create a control HUD on %s', (platform) => {
    const createControlHud = vi.fn();
    const access = createDesktopAccess({
      platform,
      userDataDir: makeTempDir(),
      preload: '/app/preload.cjs',
      isQuitting: () => false,
      resolution: { availability: 'unsupported_platform' },
      enableControlHud: true,
      createControlHud,
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });
    expect(createControlHud).not.toHaveBeenCalled();
    expect(access.controlHudPid()).toBeUndefined();
  });
});
describe('multi-account Desktop Access lifecycle', () => {
  const homeserver = 'https://matrix.example.test';
  const alice = '@alice:example.test';
  const bob = '@bob:example.test';
  const aliceKey = desktopAccountKey(homeserver, alice);
  const bobKey = desktopAccountKey(homeserver, bob);
  // The same agent device can be paired to two different Matrix accounts.
  const controllerKey = '@agent:example.test:AGENT';
  const pair = {
    controller: { userId: '@agent:example.test', deviceId: 'AGENT', ed25519: 'example-key' },
    allowedRequesterIds: [bob],
    allowedAgentNames: ['demo'],
    code: 'DEMO',
  };

  const makeHarness = ({
    paired = true,
    pending = false,
    extraAccounts = [],
  }: {
    paired?: boolean;
    pending?: boolean;
    extraAccounts?: string[];
  } = {}) => {
    const userDataDir = makeTempDir();
    const storagePath = makeTempDir();
    const base = (userId: string) =>
      makeBaseStatus({
        pairing: {
          ...makeBaseStatus().pairing,
          session_state: 'ready',
          homeserver: homeserver,
          user_id: userId,
          device_id: 'TEST_DEVICE',
        },
        config: {
          ...makeBaseStatus().config,
          enabled: paired,
          allowed_app_ids: ['primary-screen'],
          shell_enabled: true,
          controllers: paired
            ? [
                {
                  controller_key: controllerKey,
                  pairing_id: `pairing-${userId}`,
                  user_id: pair.controller.userId,
                  device_id: pair.controller.deviceId,
                  ed25519: pair.controller.ed25519,
                  allowed_requester_ids: [userId],
                  allowed_agent_names: pair.allowedAgentNames,
                },
              ]
            : [],
        },
        browser: { ...makeBaseStatus().browser!, allow_loopback: false },
        shell: {
          ...makeBaseStatus().shell,
          enabled: true,
          pending:
            pending && userId === bob
              ? { approval_id: 'pending-1', command: 'pwd', cwd: '/tmp' }
              : null,
        },
      });
    const slots = new Map(
      [alice, ...(paired ? [bob, ...extraAccounts] : [])].map((userId) => [
        desktopAccountKey(homeserver, userId),
        createFakeBridgeClient(base(userId)),
      ])
    );
    for (const key of slots.keys()) writeSavedAccountConfig(storagePath, key);
    const status = (): DesktopAccessDeviceStatus => ({
      device: fakeDeviceStatus(base(alice)),
      accounts: Object.fromEntries([...slots].map(([key, slot]) => [key, slot.currentStatus()])),
    });
    let running = false;
    let emit: (next: DesktopAccessDeviceStatus) => void = () => undefined;
    const calls: CallRecord[] = [];
    const request = vi.fn(async (action: string, parameters: Record<string, unknown> = {}) => {
      calls.push({ action, parameters });
      if (action === 'status') return { status: status() };
      const { account_key: key, ...rest } = parameters;
      let result: Record<string, unknown> | undefined;
      if (action === 'stop' && parameters.all === true) {
        await Promise.all(
          [...slots].map(([account_key, slot]) => slot.client.request('stop', { account_key }))
        );
      } else if (
        action === 'login' &&
        typeof key === 'string' &&
        typeof rest.user_id === 'string'
      ) {
        slots.set(key, createFakeBridgeClient(base(rest.user_id)));
        result = { account_key: key };
      } else {
        const slot = typeof key === 'string' ? slots.get(key) : undefined;
        if (!slot) throw new Error('Missing account_key on scoped test RPC');
        result = await slot.client.request<Record<string, unknown>>(action, parameters);
      }
      const next = status();
      emit(next);
      return { ...result, status: next };
    });
    const tray = makeFakeTrayInstance();
    electronMocks.Tray.mockImplementation(function () {
      return tray;
    });
    const panel = makeFakeBrowserWindow();
    electronMocks.BrowserWindow.mockImplementation(function () {
      return panel;
    });
    const access = createDesktopAccess({
      platform: 'darwin',
      isTestHelper: true,
      userDataDir,
      storagePath,
      preload: '/app/preload.cjs',
      isQuitting: () => false,
      resolution: { availability: 'available', binaryPath: '/fake/helper' },
      createBridgeProcess: ({ onStatus }) => {
        emit = onStatus;
        return {
          start: async () => {
            running = true;
            await Promise.resolve();
          },
          stop: async () => {
            running = false;
            await Promise.resolve();
          },
          isRunning: () => running,
          supportsBrowserExtensionInstall: () => false,
          lastStatus: status,
          request: request as DesktopBridgeClient['request'],
        };
      },
      onStatusChange: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
    });
    return { access, userDataDir, storagePath, calls, request, status, slots, tray, panel, emit };
  };

  it('binds the setup gesture to the selected account through login, pair and finish', async () => {
    const { access, calls, status } = makeHarness({ paired: false });
    await access.start();
    access.noteGesture();
    expect(await access.beginSetup(bobKey)).toMatchObject({ ok: true });
    expect(await access.pair(pair, aliceKey)).toEqual({ ok: false, code: 'NO_USER_GESTURE' });
    const login = await access.login({ homeserver, userId: bob, method: 'sso' }, bobKey);
    expect(login).toMatchObject({ ok: true, value: { accounts: { [bobKey]: { userId: bob } } } });
    expect(await access.pair(pair, aliceKey)).toEqual({ ok: false, code: 'NO_USER_GESTURE' });
    expect(await access.pair(pair, bobKey)).toMatchObject({ ok: true });
    access.noteGesture();
    expect(await access.finishSetup({ controllerKey, mode: 'full' }, aliceKey)).toEqual({
      ok: false,
      code: 'NO_USER_GESTURE',
    });
    expect(await access.abortSetup(controllerKey, aliceKey)).toEqual({
      ok: false,
      code: 'NO_USER_GESTURE',
    });
    expect(await access.finishSetup({ controllerKey, mode: 'full' }, bobKey)).toMatchObject({
      ok: true,
    });
    expect(status().accounts?.[aliceKey]?.config.controllers).toEqual([]);
    expect(
      status().accounts?.[bobKey]?.authority.controllers[controllerKey]?.control_available
    ).toBe(true);
    expect(
      calls
        .filter(({ action }) => action !== 'status')
        .map(({ parameters }) => parameters.account_key)
    ).toEqual(expect.arrayContaining([bobKey]));
    expect(calls.some(({ parameters }) => parameters.account_key === aliceKey)).toBe(false);
    await access.stop();
  });

  it('clears shell auto-approval on an observing slot when Stop is pressed for GUI control elsewhere', async () => {
    const { access, request, calls, status } = makeHarness();
    await access.start();
    await request('grant_control', {
      account_key: aliceKey,
      controller_key: controllerKey,
      until_revoked: true,
    });
    await request('grant_shell', {
      account_key: bobKey,
      controller_key: controllerKey,
      until_revoked: true,
    });
    expect(status().accounts?.[bobKey]).toMatchObject({
      bridge: { state: 'observe_only', active_action: null },
      shell: { auto_approve_until_revoked: true },
    });
    calls.length = 0;
    await access.stopActiveControl();
    expect(calls).toContainEqual({
      action: 'revoke_control',
      parameters: { account_key: aliceKey },
    });
    expect(calls).toContainEqual({ action: 'revoke_shell', parameters: { account_key: bobKey } });
    expect(status().accounts?.[aliceKey]?.authority.control_available).toBe(false);
    expect(status().accounts?.[bobKey]?.shell.auto_approve_until_revoked).toBe(false);
    await access.stop();
  });

  it('starts saved Restricted accounts without any Full Access consent', async () => {
    const { access, calls, status } = makeHarness();
    await access.start();
    expect(calls).toEqual([
      { action: 'status', parameters: {} },
      { action: 'start', parameters: { account_key: aliceKey } },
      { action: 'start', parameters: { account_key: bobKey } },
    ]);
    expect(status().accounts[bobKey]?.bridge.state).toBe('observe_only');
    await access.stop();
  });

  it('starts five enabled slots without running more than two startups at once', async () => {
    const { access, request, status, userDataDir } = makeHarness({
      extraAccounts: ['@third:example.test', '@fourth:example.test', '@fifth:example.test'],
    });
    const slots = Object.values(status().accounts ?? {});
    expect(slots).toHaveLength(5);
    for (const slot of slots) seedFullConsent(userDataDir, slot, controllerKey, 'demo');

    const original = request.getMockImplementation()!;
    let starting = 0;
    let peak = 0;
    request.mockImplementation(async (action, parameters) => {
      if (action !== 'start') return original(action, parameters);
      starting += 1;
      peak = Math.max(peak, starting);
      try {
        if (starting > 4) throw new DesktopHelperError('busy', 'Too many Matrix startups.');
        await Promise.resolve();
        return await original(action, parameters);
      } finally {
        starting -= 1;
      }
    });

    await access.start();
    expect(peak).toBeLessThanOrEqual(2);
    for (const slot of Object.values(status().accounts ?? {})) {
      expect(slot.bridge.state).toBe('control');
      expect(slot.authority.controllers[controllerKey]?.control_available).toBe(true);
    }
    await access.stop();
  });

  it('restores only matching grants in both slots and stops control in both slots', async () => {
    const { access, calls, status, userDataDir } = makeHarness();
    for (const slot of Object.values(status().accounts ?? {})) {
      seedFullConsent(userDataDir, slot, controllerKey, 'demo');
    }
    await access.start();
    for (const accountKey of [aliceKey, bobKey]) {
      const callsForKey = calls.filter(({ parameters }) => parameters.account_key === accountKey);
      expect(callsForKey.map(({ action }) => action)).toEqual([
        'start',
        'grant_control',
        'grant_shell',
      ]);
    }
    await access.stopActiveControl();
    for (const accountKey of [aliceKey, bobKey]) {
      const callsForKey = calls.filter(({ parameters }) => parameters.account_key === accountKey);
      expect(callsForKey.slice(-2).map(({ action }) => action)).toEqual([
        'revoke_control',
        'revoke_shell',
      ]);
      expect(status().accounts?.[accountKey]?.bridge.state).toBe('observe_only');
    }
    await access.stop();
  });

  it.each([
    { pendingAction: 'start', grants: [] },
    { pendingAction: 'grant_control', grants: ['grant_control'] },
    { pendingAction: 'grant_shell', grants: ['grant_control', 'grant_shell'] },
  ])(
    'keeps startup grants paused when another account has a pending $pendingAction request',
    async ({ pendingAction, grants }) => {
      const { access, calls, request, status, userDataDir } = makeHarness();
      for (const slot of Object.values(status().accounts)) {
        seedFullConsent(userDataDir, slot, controllerKey, 'demo');
      }
      let release: () => void = () => undefined;
      const delayed = new Promise<void>((resolve) => {
        release = resolve;
      });
      let started = false;
      let completed = false;
      const original = request.getMockImplementation()!;
      request.mockImplementation(async (action, parameters) => {
        if (!started && action === pendingAction && parameters?.account_key === bobKey) {
          started = true;
          await delayed;
          const result = await original(action, parameters);
          completed = true;
          return result;
        }
        return original(action, parameters);
      });

      const startup = access.start();
      await vi.waitFor(() => {
        expect(started).toBe(true);
        expect(status().accounts[aliceKey]?.shell.auto_approve_until_revoked).toBe(true);
      });
      const pause = access.stopActiveControl().then((snapshot) => ({ snapshot, completed }));
      if (pendingAction === 'start') await pause;
      release();
      const paused = await pause;
      await startup;

      expect(paused.completed).toBe(pendingAction !== 'start');
      for (const key of [aliceKey, bobKey]) {
        expect(status().accounts[key]).toMatchObject({
          bridge: { state: 'observe_only' },
          authority: { control_available: false, controllers: {} },
          shell: { auto_approve_until_revoked: false, controllers: {} },
        });
      }
      expect(paused.snapshot.accounts[bobKey]?.status).toMatchObject({
        authority: { control_available: false },
        shell: { auto_approve_until_revoked: false },
      });
      expect(
        calls
          .filter(
            ({ action, parameters }) =>
              action.startsWith('grant_') && parameters.account_key === bobKey
          )
          .map(({ action }) => action)
      ).toEqual(grants);

      access.noteGesture();
      expect(
        await access.updateLimits({ controllerKey, mode: 'full', resumeOnly: true }, bobKey)
      ).toMatchObject({ ok: true });
      expect(status().accounts[bobKey]).toMatchObject({
        authority: { controllers: { [controllerKey]: { control_available: true } } },
        shell: { controllers: { [controllerKey]: { auto_approve_until_revoked: true } } },
      });
      await access.stop();
    }
  );

  it('only exposes the selected request in approval pushes and reads, and no data in decision replies', async () => {
    const { access, emit, panel, slots, status } = makeHarness();
    const aliceRequest = {
      approval_id: 'alice-approval',
      command: 'pwd',
      cwd: '/alice',
      controller_key: controllerKey,
    };
    const bobRequest = {
      approval_id: 'bob-private-id',
      command: 'bob-private-command',
      cwd: '/bob/private',
    };
    const bobStatus = status().accounts[bobKey]!;
    const bobShell = {
      ...bobStatus.shell,
      handles: [
        { handle: 'bob-private-handle', command: 'bob-private-history', state: 'finished' },
      ],
    };
    slots
      .get(aliceKey)!
      .pushStatus({ shell: { ...status().accounts[aliceKey]!.shell, pending: aliceRequest } });
    slots.get(bobKey)!.pushStatus({
      config: { ...bobStatus.config, file_roots: ['/bob/private-files'] },
      shell: { ...bobShell, pending: bobRequest },
    });
    const wc = panel.webContents;
    const sender = wc as unknown as Electron.WebContents;
    const mainFrame = { url: `${APP_ORIGIN}/`, origin: APP_ORIGIN };
    const mainSender = { mainFrame, isDestroyed: () => false } as unknown as Electron.WebContents;
    registerDesktopAccessHandlers(
      () => [mainSender],
      () => [sender],
      access
    );
    const invoke = (channel: string, ...args: unknown[]) =>
      electronMocks.ipcHandlers.get(channel)!({ sender, senderFrame: wc.mainFrame }, ...args);

    await access.getStatus();
    emit(status());
    wc.emit('did-finish-load');
    const selected = {
      approval_id: aliceRequest.approval_id,
      command: aliceRequest.command,
      cwd: aliceRequest.cwd,
      account_key: aliceKey,
      account_user_id: alice,
      account_homeserver: homeserver,
      controller_user_id: pair.controller.userId,
    };
    expect(wc.mainFrame.send).toHaveBeenCalledExactlyOnceWith('desktop:shell-event', {
      type: 'shell-approval-status',
      pending: selected,
    });
    expect(await invoke('desktop:access-status')).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await invoke('desktop:shell-approval-status')).toEqual({ ok: true, value: selected });
    expect(
      await electronMocks.ipcHandlers.get('desktop:shell-approval-status')!({
        sender: mainSender,
        senderFrame: mainFrame,
      })
    ).toEqual({ ok: false, code: 'FORBIDDEN' });

    wc.emit('input-event', {}, { type: 'mouseUp' });
    expect(
      await invoke(
        'desktop:access-decide-shell',
        { approvalId: bobRequest.approval_id, approved: false },
        bobKey
      )
    ).toMatchObject({ ok: false, code: 'SHELL_APPROVAL_STALE' });
    // After Bob's request is withdrawn, his history and file roots are still present in device state.
    slots.get(bobKey)!.pushStatus({ shell: { ...bobShell, pending: null } });
    wc.emit('input-event', {}, { type: 'mouseUp' });
    expect(
      await invoke(
        'desktop:access-decide-shell',
        { approvalId: aliceRequest.approval_id, approved: false },
        aliceKey
      )
    ).toEqual({ ok: true, value: undefined });
    expect(wc.mainFrame.send.mock.lastCall).toEqual([
      'desktop:shell-event',
      { type: 'shell-approval-status', pending: null },
    ]);
    expect(JSON.stringify(wc.mainFrame.send.mock.calls)).not.toContain('bob-private');
    expect(JSON.stringify(wc.mainFrame.send.mock.calls)).not.toContain('/bob/private');
    expect(await invoke('desktop:shell-approval-status')).toEqual({ ok: true, value: null });
    await access.stop();
  });

  it('routes shell approvals to the window’s pending account and rejects cross-account decisions', async () => {
    const { access, calls } = makeHarness({ pending: true });
    // Reading persisted status does not start the bridge and clear the test's pending approval.
    await access.getStatus();
    const decision = { approvalId: 'pending-1', approved: true };
    access.noteShellApprovalGesture();
    expect(await access.decideShell(decision, aliceKey)).toMatchObject({
      ok: false,
      code: 'SHELL_APPROVAL_STALE',
    });
    access.noteShellApprovalGesture();
    expect(await access.decideShell(decision, bobKey)).toMatchObject({ ok: true });
    expect(calls.filter(({ action }) => action === 'decide_shell')).toEqual([
      {
        action: 'decide_shell',
        parameters: {
          account_key: bobKey,
          approval_id: 'pending-1',
          approved: true,
          auto_approve_seconds: 0,
        },
      },
    ]);
    await access.stop();
  });

  it('revokes one account without changing the other slot, grants or consent', async () => {
    const { access, calls, status, userDataDir } = makeHarness();
    for (const slot of Object.values(status().accounts ?? {}))
      seedFullConsent(userDataDir, slot, controllerKey, 'demo');
    await access.start();
    const before = status().accounts?.[aliceKey];
    calls.length = 0;
    access.noteGesture();
    expect(await access.revokeAccount(bobKey)).toMatchObject({ ok: true });
    expect(calls).toHaveLength(2);
    expect(calls.every(({ parameters }) => parameters.account_key === bobKey)).toBe(true);
    expect(status().accounts?.[aliceKey]).toEqual(before);
    expect(status().accounts?.[bobKey]?.config.controllers).toEqual([]);
    expect(Object.keys(loadConsent(userDataDir).accounts)).toEqual([aliceKey]);
    await access.stop();
  });

  it('removes controllers when a stopped account returns not_running', async () => {
    const { access, request, status } = makeHarness();
    await access.getStatus();
    expect(status().accounts[bobKey]?.bridge.state).toBe('stopped');
    request.mockRejectedValueOnce(new DesktopHelperError('not_running', 'Already stopped.'));
    access.noteGesture();
    expect(await access.revokeAccount(bobKey)).toMatchObject({ ok: true });
    expect(request.mock.calls[1]?.slice(0, 2)).toEqual(['stop', { account_key: bobKey }]);
    expect(status().accounts[bobKey]?.config.controllers).toEqual([]);
    await access.stop();
  });

  it('blocks Revoke All during a scoped removal but lets another account revoke', async () => {
    const { access, request, status } = makeHarness();
    await access.getStatus();
    let release: () => void = () => undefined;
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    let removingBob = false;
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (action, parameters) => {
      if (!removingBob && action === 'remove_controller' && parameters?.account_key === bobKey) {
        removingBob = true;
        await delayed;
      }
      return original(action, parameters);
    });
    access.noteGesture();
    const revokeBob = access.revokeAccount(bobKey);
    try {
      await vi.waitFor(() => expect(removingBob).toBe(true));
      access.noteGesture();
      expect(await access.revokeAccount(aliceKey)).toMatchObject({ ok: true });
      expect(status().accounts[bobKey]?.config.controllers).toHaveLength(1);
      access.noteGesture();
      expect(await access.revokeAll()).toEqual({ ok: false, code: 'REVOKE_IN_PROGRESS' });
    } finally {
      release();
      await revokeBob;
    }
    expect(await revokeBob).toMatchObject({ ok: true });
    expect(status().accounts[bobKey]?.config.controllers).toEqual([]);
    await access.stop();
  });

  it('reads status before revoking all access on a cold helper', async () => {
    const { access, calls } = makeHarness();
    access.noteGesture();
    expect(await access.revokeAll()).toMatchObject({ ok: true });
    expect(calls.slice(0, 2)).toEqual([
      { action: 'status', parameters: {} },
      { action: 'stop', parameters: { all: true } },
    ]);
    await access.stop();
  });

  it('fences all slots at once and removes controllers across slots without waiting on one slot first', async () => {
    const { access, calls, request, status, userDataDir } = makeHarness();
    for (const slot of Object.values(status().accounts ?? {}))
      seedFullConsent(userDataDir, slot, controllerKey, 'demo');
    await access.start();
    calls.length = 0;
    const original = request.getMockImplementation()!;
    let releaseRemovals: () => void = () => undefined;
    const bothRemovalCalls = new Promise<void>((resolve) => {
      releaseRemovals = resolve;
    });
    const removing = new Set<unknown>();
    request.mockImplementation(async (action, parameters) => {
      if (action === 'remove_controller') {
        removing.add(parameters?.account_key);
        if (removing.size === 2) releaseRemovals();
        await bothRemovalCalls;
      }
      return original(action, parameters);
    });
    access.noteGesture();
    expect(await access.revokeAll()).toMatchObject({ ok: true });
    expect(calls[0]).toEqual({ action: 'stop', parameters: { all: true } });
    expect(removing).toEqual(new Set([aliceKey, bobKey]));
    expect(
      Object.values(status().accounts ?? {}).every((slot) => slot.config.controllers.length === 0)
    ).toBe(true);
    expect(loadConsent(userDataDir).accounts).toEqual({});
    await access.stop();
  });
});
