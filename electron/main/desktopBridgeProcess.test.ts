import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { desktopAccountKey } from '../../src/app/lib/desktopAccountKey';
import type { DesktopAccessDeviceStatus } from '../../src/app/lib/desktopBridge';
import {
  DesktopBridgeProcess,
  DesktopHelperError,
  normalizeHelperStatus,
  resolveDesktopHelperBinary,
} from './desktopBridgeProcess';

const tempDirs: string[] = [];
const makeTempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mindroom-bridge-proc-'));
  tempDirs.push(dir);
  return dir;
};

const homeserver = 'https://example.test';
const demoUserId = '@demo:example.test';
const secondUserId = '@second:example.test';
const demoKey = desktopAccountKey(homeserver, demoUserId);
const secondKey = desktopAccountKey(homeserver, secondUserId);
const fixtureSlot = (user_id: string, revision: number) => ({
  account_key: desktopAccountKey(homeserver, user_id),
  pairing: { state: 'paired', session_state: 'ready', homeserver, user_id, device_id: 'DEV1' },
  config: { state: 'ready', revision, controllers: [{ controller_key: 'controller-1' }] },
  bridge: { state: 'control', active_action: { action: 'click' } },
  authority: { control_available: true },
  shell: { pending: { approval_id: 'approval-1', command: 'ls', cwd: '/tmp' } },
  browser: { configured: true, mode: 'extension', extension: 'disconnected' },
});
const demoSlot = fixtureSlot(demoUserId, 1);
const secondSlot = fixtureSlot(secondUserId, 2);

const writeFakeHelper = (
  dir: string,
  {
    incompatible = false,
    version = 1,
  }: { incompatible?: boolean; version?: number | string | null } = {}
): string => {
  const scriptPath = path.join(dir, 'fake-helper.mjs');
  const script = `#!/usr/bin/env node
import readline from 'node:readline';

const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const args = process.argv.slice(2);
const incompatible = ${JSON.stringify(incompatible)};
const demoSlot = ${JSON.stringify(demoSlot)};
const device = {
  helper: { state: 'running', version: '2026.11.568' },
  permissions: {
    accessibility: { state: 'granted', can_request: true, recovery: null },
    screen_recording: { state: 'missing', can_request: true, recovery: 'Grant Screen Recording.' },
    gui_permissions_ready: false,
  },
};
const deviceStatus = incompatible ? { ...device, pairing: demoSlot.pairing } : {
  device,
  accounts: { [demoSlot.account_key]: demoSlot },
};
const protocol_version = ${JSON.stringify(version)};
write({ v: 1, type: 'hello', helper_version: '2026.11.568', protocol_version: protocol_version ?? undefined });
write({ v: 1, type: 'status', sequence: 1, status: deviceStatus });

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_KEYS = new Set(['v', 'request_id', 'action', 'parameters']);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  const keys = Object.keys(req);
  if (
    keys.some((k) => !ALLOWED_KEYS.has(k)) ||
    req.v !== 1 ||
    typeof req.request_id !== 'string' ||
    !UUID_RE.test(req.request_id) ||
    typeof req.action !== 'string' ||
    typeof req.parameters !== 'object' ||
    req.parameters === null ||
    Array.isArray(req.parameters)
  ) {
    write({
      v: 1,
      type: 'response',
      request_id: typeof req.request_id === 'string' ? req.request_id : null,
      ok: false,
      error: { code: 'invalid_request', message: 'Expected strict v1 UUID request frame.' },
    });
    return;
  }
  if (req.action === 'echo_args') {
    write({
      request_id: req.request_id,
      ok: true,
      result: { args, v: req.v, request_id: req.request_id, parameters: req.parameters },
    });
    return;
  }
  if (req.action === 'delayed') {
    setTimeout(() => {
      write({
        type: 'response',
        request_id: req.request_id,
        ok: true,
        result: { tag: req.parameters.tag },
      });
    }, req.parameters.ms);
    return;
  }
  if (req.action === 'fail_me') {
    write({
      type: 'response',
      request_id: req.request_id,
      ok: false,
      error: { code: 'host_locked', message: 'Another helper holds the lock.', recovery: 'Close MindRoom.app.', retryable: true },
    });
    return;
  }
  if (req.action === 'install_browser_extension') {
    const status = { ...deviceStatus, accounts: {} };
    write({ type: 'response', request_id: req.request_id, ok: true, result: {
      installation: { extension_dir: '/fixture-home/browser-extension' }, status,
    } });
    return;
  }
  if (req.action === 'hang') {
    return;
  }
  if (req.action === 'crash') {
    process.exit(2);
  }
  const status = req.action === 'start' ? {
    ...deviceStatus,
    device: { ...device, permissions: { ...device.permissions, screen_recording: { state: 'granted' }, gui_permissions_ready: true } },
  } : deviceStatus;
  write({ type: 'response', request_id: req.request_id, ok: true, result: { status } });
});
rl.on('close', () => process.exit(0));
`;
  fs.writeFileSync(scriptPath, script, { encoding: 'utf8', mode: 0o755 });
  return scriptPath;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('resolveDesktopHelperBinary', () => {
  it('resolves packaged darwin arm64 helper and rejects unsupported platform, arch, or missing binary', () => {
    const packagedPath =
      '/Applications/MindRoom Chat.app/Contents/Helpers/MindRoom Desktop Helper.app/Contents/MacOS/MindRoom Desktop Helper';
    expect(
      resolveDesktopHelperBinary({
        platform: 'darwin',
        arch: 'arm64',
        isPackaged: true,
        resourcesPath: '/Applications/MindRoom Chat.app/Contents/Resources',
        unpackagedRoot: '/repo',
        envOverride: '/ignored-when-packaged',
        existsSync: (p) => p === packagedPath,
      })
    ).toEqual({ availability: 'available', binaryPath: packagedPath });

    expect(
      resolveDesktopHelperBinary({
        platform: 'linux',
        arch: 'arm64',
        isPackaged: true,
        resourcesPath: '/opt/resources',
        unpackagedRoot: '/repo',
        existsSync: () => true,
      })
    ).toEqual({ availability: 'unsupported_platform' });

    expect(
      resolveDesktopHelperBinary({
        platform: 'darwin',
        arch: 'x64',
        isPackaged: true,
        resourcesPath: '/Applications/MindRoom Chat.app/Contents/Resources',
        unpackagedRoot: '/repo',
        existsSync: () => true,
      })
    ).toEqual({ availability: 'unsupported_arch' });

    expect(
      resolveDesktopHelperBinary({
        platform: 'darwin',
        arch: 'arm64',
        isPackaged: true,
        resourcesPath: '/Applications/MindRoom Chat.app/Contents/Resources',
        unpackagedRoot: '/repo',
        existsSync: () => false,
      })
    ).toEqual({ availability: 'helper_missing' });
  });

  it('supports MINDROOM_DESKTOP_HELPER_BIN override when unpackaged', () => {
    const dir = makeTempDir();
    const bin = path.join(dir, 'helper');
    fs.writeFileSync(bin, '', 'utf8');

    expect(
      resolveDesktopHelperBinary({
        platform: 'linux',
        arch: 'x64',
        isPackaged: false,
        resourcesPath: '/none',
        unpackagedRoot: dir,
        envOverride: bin,
      })
    ).toEqual({ availability: 'available', binaryPath: path.resolve(bin) });

    expect(
      resolveDesktopHelperBinary({
        platform: 'linux',
        arch: 'x64',
        isPackaged: false,
        resourcesPath: '/none',
        unpackagedRoot: dir,
        envOverride: path.join(dir, 'does-not-exist'),
      })
    ).toEqual({ availability: 'helper_missing' });
  });
});

describe('DesktopBridgeProcess', () => {
  it.each([1, 2])('accepts hello with supported protocol version %s', async (version) => {
    const proc = new DesktopBridgeProcess({
      binaryPath: writeFakeHelper(makeTempDir(), { version }),
    });
    try {
      await proc.start();
      expect(proc.isRunning()).toBe(true);
      expect(proc.supportsBrowserExtensionInstall()).toBe(version === 2);
      await expect(proc.request('status')).resolves.toHaveProperty('status');
    } finally {
      await proc.stop();
    }
  });

  it('passes through browser installation data without applying account status from the reply', async () => {
    const onStatus = vi.fn();
    const proc = new DesktopBridgeProcess({
      binaryPath: writeFakeHelper(makeTempDir(), { version: 2 }),
      onStatus,
    });
    try {
      await proc.start();
      await proc.request('status');
      const previous = proc.lastStatus();
      onStatus.mockClear();
      await expect(proc.request('install_browser_extension')).resolves.toMatchObject({
        installation: { extension_dir: '/fixture-home/browser-extension' },
      });
      expect(proc.lastStatus()).toBe(previous);
      expect(onStatus).not.toHaveBeenCalled();
    } finally {
      await proc.stop();
    }
  });

  it.each([3, '1', null])('fails startup for unsupported protocol version %j', async (version) => {
    const onStatus = vi.fn();
    const proc = new DesktopBridgeProcess({
      binaryPath: writeFakeHelper(makeTempDir(), { version }),
      onStatus,
    });
    try {
      await expect(proc.start()).rejects.toMatchObject({
        name: 'DesktopHelperError',
        code: 'unsupported_protocol_version',
        message: expect.stringContaining(
          typeof version === 'number' ? `(${version})` : 'missing or invalid'
        ),
      });
      expect(proc.isRunning()).toBe(false);
      await expect(proc.request('status')).rejects.toMatchObject({ code: 'helper_not_running' });
    } finally {
      await proc.stop();
    }
    expect(onStatus).not.toHaveBeenCalled();
    expect(proc.lastStatus()).toBeNull();
  });

  it('can stop and retry after a spawn failure without an exit event', async () => {
    const dir = makeTempDir();
    const proc = new DesktopBridgeProcess({ binaryPath: path.join(dir, 'fake-helper.mjs') });
    const startup = proc.start();
    const stopped = proc.stop();
    await expect(startup).rejects.toMatchObject({ code: 'spawn_failed' });
    await stopped;

    writeFakeHelper(dir);
    try {
      await proc.start();
      expect(proc.isRunning()).toBe(true);
    } finally {
      await proc.stop();
    }
  });

  it('speaks NDJSON over stdio with real args, correlates concurrent requests, normalizes pushed status, and stops cleanly', async () => {
    const dir = makeTempDir();
    const helperBin = writeFakeHelper(dir);
    const configPath = path.join(dir, 'config.yaml');
    const storagePath = path.join(dir, 'mindroom_data');
    const statuses: DesktopAccessDeviceStatus[] = [];

    const proc = new DesktopBridgeProcess({
      binaryPath: helperBin,
      configPath,
      storagePath,
      onStatus: (status) => statuses.push(status),
    });

    await proc.start();
    expect(proc.isRunning()).toBe(true);

    const echoed = await proc.request<{
      args: string[];
      v: number;
      request_id: string;
      parameters: Record<string, unknown>;
    }>('echo_args', { probe: true });
    expect(echoed.args).toEqual(['--config', configPath, '--storage-path', storagePath]);
    expect(echoed.v).toBe(1);
    expect(echoed.request_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    );
    expect(echoed.parameters).toEqual({ probe: true });

    // Status push normalized Python's object-shaped permissions into flat permission states.
    expect(statuses.length).toBeGreaterThanOrEqual(1);
    expect(statuses[0]?.device.permissions).toEqual({
      accessibility: 'granted',
      screen_recording: 'missing',
      gui_permissions_ready: false,
    });

    const [slow, fast] = await Promise.all([
      proc.request<{ tag: string }>('delayed', { ms: 60, tag: 'slow' }),
      proc.request<{ tag: string }>('delayed', { ms: 5, tag: 'fast' }),
    ]);
    expect(slow.tag).toBe('slow');
    expect(fast.tag).toBe('fast');

    await expect(proc.request('fail_me')).rejects.toMatchObject({
      name: 'DesktopHelperError',
      code: 'host_locked',
      message: 'Another helper holds the lock.',
      recovery: 'Close MindRoom.app.',
      retryable: true,
    });

    await expect(proc.request('hang', {}, 60)).rejects.toBeInstanceOf(DesktopHelperError);
    await expect(proc.request('hang', {}, 60)).rejects.toMatchObject({ code: 'timeout' });

    await proc.stop();
    expect(proc.isRunning()).toBe(false);
  });

  it('rejects in-flight requests and emits unexpected exit when helper crashes', async () => {
    const dir = makeTempDir();
    const helperBin = writeFakeHelper(dir);
    const onExit = vi.fn();

    const proc = new DesktopBridgeProcess({
      binaryPath: helperBin,
      configPath: path.join(dir, 'config.yaml'),
      storagePath: path.join(dir, 'data'),
      onExit,
    });

    await proc.start();
    await proc.request('status');
    expect(proc.lastStatus()).not.toBeNull();
    const pending = proc.request('crash');
    await expect(pending).rejects.toMatchObject({ code: 'helper_exited' });
    expect(proc.isRunning()).toBe(false);
    expect(proc.lastStatus()).toBeNull();
    expect(onExit).toHaveBeenCalledExactlyOnceWith({
      code: 2,
      signal: null,
      unexpected: true,
      wasReady: true,
    });
  });

  it('publishes normalized device status from account RPC replies', async () => {
    const proc = new DesktopBridgeProcess({ binaryPath: writeFakeHelper(makeTempDir()) });
    await proc.start();
    try {
      const { status } = await proc.request<{ status: DesktopAccessDeviceStatus }>('start', {
        account_key: demoKey,
      });
      expect(status.device.permissions).toEqual({
        accessibility: 'granted',
        screen_recording: 'granted',
        gui_permissions_ready: true,
      });
      expect(status.accounts[demoKey]?.pairing.user_id).toBe(demoUserId);
      expect(proc.lastStatus()).toBe(status);
    } finally {
      await proc.stop();
    }
  });

  it('rejects an old helper with an actionable error instead of synthesizing an account', async () => {
    const proc = new DesktopBridgeProcess({
      binaryPath: writeFakeHelper(makeTempDir(), { incompatible: true }),
    });
    await proc.start();
    try {
      await expect(proc.request('status')).rejects.toMatchObject({
        code: 'INCOMPATIBLE_HELPER',
        message: expect.stringContaining('Update MindRoom Desktop Helper'),
      });
      expect(proc.lastStatus()).toBeNull();
    } finally {
      await proc.stop();
    }
  });
});

describe('normalizeHelperStatus', () => {
  it('reads only device fields and keeps account status and shell approval distinct', () => {
    const normalized = normalizeHelperStatus({
      device: {
        extension_peer: {
          state: 'connected',
          browser_name: 'Brave',
          extension_version: '0.2.0',
          bundled_extension_version: '0.3.0',
          outdated: true,
          attached_tab_count: 2,
          connected_browsers: [
            { browser_name: 'Brave' },
            { browser_name: 'Chrome' },
            { browser_name: 'Brave' },
          ],
        },
      },
      accounts: {
        [demoKey]: demoSlot,
        [secondKey]: {
          ...secondSlot,
          shell: {
            pending: {
              approval_id: ' approval-2 ',
              command: 'pwd',
              cwd: '/tmp',
              expires_at_ms: 123,
            },
            handles: [{ handle: 'sh_1', command_preview: 'pwd', state: 'running' }],
          },
        },
        ['a'.repeat(64)]: demoSlot,
        ['b'.repeat(64)]: { account_key: 'b'.repeat(64), pairing: demoSlot.pairing },
      },
    });
    expect(normalized?.device.extensionPeer).toMatchObject({
      state: 'connected',
      browserName: 'Brave',
      bundledExtensionVersion: '0.3.0',
      outdated: true,
      attachedTabCount: 2,
      connectedBrowsers: ['Brave', 'Chrome'],
    });
    expect(normalized?.accounts).toMatchObject({
      [demoKey]: {
        config: { revision: 1 },
        browser: { configured: true, mode: 'extension' },
        shell: { pending: { approval_id: 'approval-1' } },
      },
      [secondKey]: {
        config: { revision: 2 },
        shell: {
          pending: { approval_id: ' approval-2 ', command: 'pwd', expires_at_ms: 123 },
          handles: [{ handle: 'sh_1', command: 'pwd', state: 'running' }],
        },
      },
    });
    expect(Object.keys(normalized?.accounts ?? {})).toEqual([demoKey, secondKey]);
  });

  it('accepts empty accounts but rejects missing or non-object maps', () => {
    expect(normalizeHelperStatus({ device: {}, accounts: {} })?.accounts).toEqual({});
    for (const raw of [{}, { device: {} }, { device: {}, accounts: [] }]) {
      expect(normalizeHelperStatus(raw)).toBeNull();
    }
  });

  it.each([
    [' click ', 'click'],
    [' ', null],
    [
      { action: 'click', app_id: 'com.apple.Safari' },
      { action: 'click', app_id: 'com.apple.Safari' },
    ],
    [{ source: 'agent' }, {}],
    [{}, null],
  ])('normalizes bridge.active_action %j', (active_action, expected) => {
    const status = normalizeHelperStatus({
      device: {},
      accounts: {
        [demoKey]: { ...demoSlot, bridge: { state: 'control', active_action } },
      },
    });
    expect(status?.accounts[demoKey]?.bridge.active_action).toEqual(expected);
  });
});
