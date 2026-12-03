import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DesktopAccessHelperStatus } from '../../src/app/lib/desktopBridge';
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

const writeFakeHelper = (dir: string): string => {
  const scriptPath = path.join(dir, 'fake-helper.mjs');
  const script = `#!/usr/bin/env node
import readline from 'node:readline';

const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const args = process.argv.slice(2);
const baseStatus = {
  config: {
    state: 'ready',
    revision: 1,
    enabled: false,
    controllers: [],
    allowed_app_ids: [],
    file_roots: [],
    shell_enabled: false,
  },
  pairing: { state: 'unpaired', session_state: 'missing', homeserver: null, user_id: null, device_id: null },
  helper: { state: 'running', version: '2026.11.568' },
  bridge: { state: 'stopped', active_action: null, last_error: null },
  authority: { control_available: false, lease_remaining_seconds: 0, control_scope: 'saved_apps', controllers: {} },
  permissions: {
    accessibility: { state: 'granted', can_request: true, recovery: null },
    screen_recording: { state: 'missing', can_request: true, recovery: 'Grant Screen Recording.' },
    gui_permissions_ready: false,
  },
  shell: {
    enabled: false,
    ready: false,
    pending: null,
    auto_approve_remaining_seconds: 0,
    auto_approve_until_revoked: false,
    active_request_id: null,
    handles: [],
    controllers: {},
  },
};

write({ v: 1, type: 'hello', helper_version: '2026.11.568' });
write({ v: 1, type: 'status', sequence: 1, status: baseStatus });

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
  if (req.action === 'hang') {
    return;
  }
  if (req.action === 'crash') {
    process.exit(2);
  }
  const grantedStatus = {
    ...baseStatus,
    bridge: { state: 'observe_only', active_action: null, last_error: null },
    permissions: {
      accessibility: { state: 'granted', can_request: false, recovery: null },
      screen_recording: { state: 'granted', can_request: false, recovery: null },
      gui_permissions_ready: true,
    },
  };
  if (req.action === 'status' && req.parameters.unwrapped === true) {
    write({ type: 'response', request_id: req.request_id, ok: true, result: grantedStatus });
    return;
  }
  if (req.action === 'status' || req.action === 'start') {
    write({ type: 'response', request_id: req.request_id, ok: true, result: { status: grantedStatus } });
    return;
  }
  write({ type: 'response', request_id: req.request_id, ok: true, result: { status: baseStatus } });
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
  it('speaks NDJSON over stdio with real args, correlates concurrent requests, normalizes pushed status, and stops cleanly', async () => {
    const dir = makeTempDir();
    const helperBin = writeFakeHelper(dir);
    const configPath = path.join(dir, 'config.yaml');
    const storagePath = path.join(dir, 'mindroom_data');
    const statuses: DesktopAccessHelperStatus[] = [];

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
    expect(statuses[0]?.permissions).toEqual({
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
    const exits: Array<{ code: number | null; unexpected: boolean }> = [];

    const proc = new DesktopBridgeProcess({
      binaryPath: helperBin,
      configPath: path.join(dir, 'config.yaml'),
      storagePath: path.join(dir, 'data'),
      onExit: ({ code, unexpected }) => exits.push({ code, unexpected }),
    });

    await proc.start();
    await proc.request('status');
    expect(proc.lastStatus()).not.toBeNull();
    const pending = proc.request('crash');
    await expect(pending).rejects.toMatchObject({ code: 'helper_exited' });
    expect(proc.isRunning()).toBe(false);
    expect(proc.lastStatus()).toBeNull();
    expect(exits).toEqual([{ code: 2, unexpected: true }]);
  });

  it('normalizes nested native_host.py permissions in request(status) and request(start) replies', async () => {
    const dir = makeTempDir();
    const helperBin = writeFakeHelper(dir);
    const proc = new DesktopBridgeProcess({
      binaryPath: helperBin,
      configPath: path.join(dir, 'config.yaml'),
      storagePath: path.join(dir, 'data'),
    });

    await proc.start();
    try {
      const wrappedStatus = await proc.request<{ status: DesktopAccessHelperStatus }>('status', {});
      expect(wrappedStatus.status.permissions).toEqual({
        accessibility: 'granted',
        screen_recording: 'granted',
        gui_permissions_ready: true,
      });
      expect(proc.lastStatus()?.permissions.screen_recording).toBe('granted');

      const unwrappedStatus = await proc.request<DesktopAccessHelperStatus>('status', {
        unwrapped: true,
      });
      expect(unwrappedStatus.permissions).toEqual({
        accessibility: 'granted',
        screen_recording: 'granted',
        gui_permissions_ready: true,
      });
      expect(proc.lastStatus()?.permissions.screen_recording).toBe('granted');

      const started = await proc.request<{ status: DesktopAccessHelperStatus }>('start', {});
      expect(started.status.permissions).toEqual({
        accessibility: 'granted',
        screen_recording: 'granted',
        gui_permissions_ready: true,
      });
      expect(proc.lastStatus()?.permissions.screen_recording).toBe('granted');
    } finally {
      await proc.stop();
    }
  });
});

describe('normalizeHelperStatus', () => {
  it('prefers the helper approval ID and preserves real shell.py pending and handle fields', () => {
    const normalized = normalizeHelperStatus({
      config: {
        state: 'ready',
        revision: 3,
        enabled: true,
        controllers: [],
        allowed_app_ids: ['primary-screen'],
        file_roots: ['/Users/demo/project'],
        shell_enabled: true,
      },
      pairing: {
        state: 'paired',
        session_state: 'ready',
        homeserver: 'https://example.test',
        user_id: '@demo:example.test',
        device_id: 'DEV1',
      },
      helper: { state: 'running', version: '2026.11.572' },
      bridge: { state: 'control', active_action: null, last_error: null },
      authority: {
        control_available: true,
        lease_remaining_seconds: 0,
        control_scope: 'computer',
        controllers: {},
      },
      permissions: {
        accessibility: { state: 'granted' },
        screen_recording: { state: 'granted' },
        gui_permissions_ready: true,
      },
      shell: {
        enabled: true,
        ready: true,
        pending: {
          approval_id: ' approval-99 ',
          request_id: ' req-shell-99 ',
          command_id: 'legacy-99',
          controller_key: 'controller-1',
          requester_id: '@demo:example.test',
          agent_name: 'calendar',
          command: 'git status --short',
          cwd: '/Users/demo/project',
          expires_at_ms: 1_760_000_000_000,
        },
        auto_approve_remaining_seconds: 0,
        auto_approve_until_revoked: false,
        active_request_id: 'req-shell-99',
        handles: [
          {
            handle: 'sh_01',
            state: 'running',
            command_preview: 'pytest -q',
            cwd: '/Users/demo/project',
            started_at_ms: 1_760_000_000_123,
          },
          {
            handle: 'sh_02',
            state: 'exited',
            command: 'legacy command',
          },
        ],
        controllers: {},
      },
    });

    expect(normalized?.shell.pending).toEqual({
      command_id: ' approval-99 ',
      approval_id: ' approval-99 ',
      request_id: ' req-shell-99 ',
      controller_key: 'controller-1',
      command: 'git status --short',
      cwd: '/Users/demo/project',
      requester_id: '@demo:example.test',
      agent_name: 'calendar',
      expires_at_ms: 1_760_000_000_000,
    });
    expect(normalized?.shell.handles).toEqual([
      {
        handle: 'sh_01',
        command: 'pytest -q',
        state: 'running',
        started_at_ms: 1_760_000_000_123,
      },
      {
        handle: 'sh_02',
        command: 'legacy command',
        state: 'exited',
      },
    ]);
  });

  it('preserves padded legacy IDs and rejects whitespace-only IDs', () => {
    const pending = { command: 'ls', cwd: '/tmp' };
    const prefersRequestId = normalizeHelperStatus({
      shell: {
        pending: { ...pending, request_id: ' demo ', command_id: 'cmd-legacy' },
      },
    });
    expect(prefersRequestId?.shell.pending).toEqual({
      ...pending,
      command_id: ' demo ',
      request_id: ' demo ',
    });
    expect(
      normalizeHelperStatus({
        shell: { pending: { ...pending, request_id: '   ', command_id: ' cmd-legacy ' } },
      })?.shell.pending
    ).toEqual({ ...pending, command_id: ' cmd-legacy ' });
    const missingId = normalizeHelperStatus({
      shell: { pending: { ...pending, approval_id: ' ', request_id: '   ', command_id: '\t' } },
    });
    expect(missingId?.shell.pending).toBeNull();
  });

  it('omits non-finite pending shell expiration timestamps', () => {
    const normalized = normalizeHelperStatus({
      shell: {
        pending: { request_id: 'demo', command: 'ls', cwd: '/tmp', expires_at_ms: Infinity },
      },
    });
    expect(normalized?.shell.pending).not.toHaveProperty('expires_at_ms');
  });

  it('normalizes both WS-6 mode-aware and legacy browser status payloads', () => {
    const modeAware = normalizeHelperStatus({
      browser: {
        configured: true,
        mode: 'cdp',
        cdp_url: 'http://127.0.0.1:9222',
        allow_loopback: true,
        executable_path: null,
        user_data_dir: null,
        runtime: 'available',
        extension: 'connected',
        reconnect_token_configured: true,
        last_error: null,
        stable_targeting: true,
        extension_peer: {
          state: 'connected',
          browser_name: 'Brave',
          extension_version: '0.2.0',
          bundled_extension_version: ' 0.3.0 ',
          outdated: true,
          paused: false,
          attached_tab_count: 3,
          connected_browsers: [
            {
              peer_id: 'peer-1',
              browser_name: 'Brave',
              extension_version: '0.2.0',
              paused: false,
              attached_tab_count: 2,
              active: true,
            },
            {
              peer_id: 'peer-2',
              browser_name: 'Chrome',
              extension_version: '0.2.0',
              paused: false,
              attached_tab_count: 1,
              active: false,
            },
            {
              peer_id: 'peer-3',
              browser_name: 'Brave',
              extension_version: '0.2.0',
              paused: true,
              attached_tab_count: 0,
              active: false,
            },
            {
              peer_id: 'peer-4',
              browser_name: '   ',
              extension_version: '0.2.0',
              paused: false,
              attached_tab_count: 0,
              active: false,
            },
          ],
        },
      },
    });
    expect(modeAware?.browser).toEqual({
      configured: true,
      mode: 'cdp',
      cdp_url: 'http://127.0.0.1:9222',
      allow_loopback: true,
      executable_path: null,
      user_data_dir: null,
      runtime: 'available',
      extension: 'connected',
      reconnect_token_configured: true,
      last_error: null,
      stable_targeting: true,
      extensionPeer: {
        state: 'connected',
        browserName: 'Brave',
        extensionVersion: '0.2.0',
        bundledExtensionVersion: '0.3.0',
        outdated: true,
        paused: false,
        attachedTabCount: 3,
        connectedBrowsers: ['Brave', 'Chrome'],
      },
    });

    const waitingPeer = normalizeHelperStatus({
      browser: {
        configured: true,
        mode: 'extension',
        allow_loopback: false,
        runtime: 'available',
        extension: 'disconnected',
        extension_peer: {
          state: 'waiting',
          browser_name: '',
          extension_version: null,
          paused: true,
          attached_tab_count: -1,
          connected_browsers: ['Brave', 'Brave', { browser_name: 'Edge' }, 42],
        },
      },
    });
    expect(waitingPeer?.browser).toEqual({
      configured: true,
      mode: 'extension',
      cdp_url: null,
      allow_loopback: false,
      executable_path: null,
      user_data_dir: null,
      runtime: 'available',
      extension: 'disconnected',
      reconnect_token_configured: false,
      last_error: null,
      stable_targeting: false,
      extensionPeer: {
        state: 'waiting',
        browserName: null,
        extensionVersion: null,
        bundledExtensionVersion: null,
        outdated: false,
        paused: true,
        attachedTabCount: 0,
        connectedBrowsers: ['Brave', 'Edge'],
      },
    });

    const legacy = normalizeHelperStatus({
      browser: {
        configured: true,
        allow_loopback: 'true',
        executable_path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        user_data_dir: '/Users/alice/ChromeProfile',
        runtime: 'missing',
        extension: 'disconnected',
        reconnect_token_configured: false,
        last_error: { message: 'Extension disconnected' },
      },
    });
    expect(legacy?.browser).toEqual({
      configured: true,
      mode: null,
      cdp_url: null,
      allow_loopback: null,
      executable_path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      user_data_dir: '/Users/alice/ChromeProfile',
      runtime: 'missing',
      extension: 'disconnected',
      reconnect_token_configured: false,
      last_error: 'Extension disconnected',
      stable_targeting: false,
      extensionPeer: null,
    });

    const missing = normalizeHelperStatus({});
    expect(missing?.browser).toEqual({
      configured: false,
      mode: null,
      cdp_url: null,
      allow_loopback: null,
      executable_path: null,
      user_data_dir: null,
      runtime: 'unknown',
      extension: 'disabled',
      reconnect_token_configured: false,
      last_error: null,
      stable_targeting: false,
      extensionPeer: null,
    });
  });

  it('normalizes string and structured bridge.active_action payloads', () => {
    expect(
      normalizeHelperStatus({ bridge: { state: 'control', active_action: '  click  ' } })?.bridge
        .active_action
    ).toBe('click');
    expect(
      normalizeHelperStatus({ bridge: { state: 'control', active_action: '   ' } })?.bridge
        .active_action
    ).toBeNull();
    expect(
      normalizeHelperStatus({
        bridge: {
          state: 'control',
          active_action: { action: 'click', app_id: 'com.apple.Safari', label: 'Safari' },
        },
      })?.bridge.active_action
    ).toEqual({ action: 'click', app_id: 'com.apple.Safari', label: 'Safari' });
    expect(
      normalizeHelperStatus({
        bridge: {
          state: 'control',
          active_action: {
            kind: 'type_text',
            target_app_id: 'com.apple.Notes',
            app_name: 'Notes',
          },
        },
      })?.bridge.active_action
    ).toEqual({ action: 'type_text', app_id: 'com.apple.Notes', label: 'Notes' });
    expect(
      normalizeHelperStatus({
        bridge: { state: 'control', active_action: { request_id: 'req-1' } },
      })?.bridge.active_action
    ).toEqual({});
    expect(
      normalizeHelperStatus({ bridge: { state: 'control', active_action: {} } })?.bridge
        .active_action
    ).toBeNull();
  });
});
