import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DesktopAccessActiveAction,
  DesktopAccessHelperStatus,
  DesktopAccessSnapshot,
} from '../../src/app/lib/desktopBridge';

const electronMocks = vi.hoisted(() => ({
  BrowserWindow: vi.fn(),
  globalShortcut: {
    register: vi.fn(() => true),
    unregister: vi.fn(),
  },
  screen: {
    getPrimaryDisplay: vi.fn(() => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } })),
  },
}));

vi.mock('electron', () => electronMocks);

import {
  HUD_CSP,
  HUD_DEFAULT_LINGER_MS,
  HUD_STOP_ACCELERATOR,
  HUD_STOP_URL,
  buildDesktopControlHudHtml,
  createDesktopControlHud,
  deriveDesktopControlHudState,
  type DesktopControlHudBounds,
  type DesktopControlHudTimer,
  type DesktopControlHudWindow,
} from './desktopControlHud';

type StatusPatch = Partial<{
  config: Partial<DesktopAccessHelperStatus['config']>;
  bridge: Partial<DesktopAccessHelperStatus['bridge']>;
  authority: Partial<DesktopAccessHelperStatus['authority']>;
}>;

const makeSnapshot = (options?: {
  availability?: DesktopAccessSnapshot['availability'];
  helperRunning?: boolean;
  status?: StatusPatch | null;
  consent?: DesktopAccessSnapshot['consent'];
}): DesktopAccessSnapshot => {
  const statusPatch = options?.status;
  const status: DesktopAccessHelperStatus | null =
    statusPatch === null
      ? null
      : {
          config: {
            state: 'ready',
            revision: 1,
            enabled: true,
            controllers: [],
            allowed_app_ids: ['primary-screen'],
            file_roots: [],
            shell_enabled: false,
            ...statusPatch?.config,
          },
          pairing: {
            state: 'paired',
            session_state: 'ready',
            homeserver: 'https://mindroom.chat',
            user_id: '@alice:mindroom.chat',
            device_id: 'DEV1',
          },
          helper: { state: 'running', version: '2026.11.572' },
          bridge: {
            state: 'control',
            active_action: null,
            last_error: null,
            ...statusPatch?.bridge,
          },
          authority: {
            control_available: true,
            lease_remaining_seconds: 900,
            control_scope: 'computer',
            controllers: {},
            ...statusPatch?.authority,
          },
          permissions: {
            accessibility: 'granted',
            screen_recording: 'granted',
            gui_permissions_ready: true,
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

  return {
    availability: options?.availability ?? 'available',
    helperRunning: options?.helperRunning ?? true,
    helperError: null,
    status,
    consent: options?.consent ?? {},
    permissions: {
      accessibility: 'granted',
      screen_recording: 'granted',
      gui_permissions_ready: true,
    },
    relaunchRequired: false,
    browserExtension: null,
  };
};

const makeActiveSnapshot = (
  activeAction: DesktopAccessActiveAction = 'click',
  options?: Parameters<typeof makeSnapshot>[0]
): DesktopAccessSnapshot =>
  makeSnapshot({
    ...options,
    status:
      options?.status === null
        ? null
        : {
            ...options?.status,
            bridge: {
              active_action: activeAction,
              ...options?.status?.bridge,
            },
          },
  });

const makeFakeTimers = () => {
  let now = 0;
  let nextId = 1;
  const tasks = new Map<number, { due: number; callback: () => void }>();
  const setTimeout = vi.fn((callback: () => void, ms: number): DesktopControlHudTimer => {
    const id = nextId++;
    tasks.set(id, { due: now + ms, callback });
    return id;
  });
  const clearTimeout = vi.fn((handle: DesktopControlHudTimer) => {
    tasks.delete(handle as number);
  });
  const pickDue = (): [number, { due: number; callback: () => void }] | undefined => {
    let earliest: [number, { due: number; callback: () => void }] | undefined;
    for (const entry of tasks.entries()) {
      if (entry[1].due <= now && (!earliest || entry[1].due < earliest[1].due)) {
        earliest = entry;
      }
    }
    return earliest;
  };
  const advanceBy = (ms: number): void => {
    now += ms;
    for (let nextEntry = pickDue(); nextEntry; nextEntry = pickDue()) {
      tasks.delete(nextEntry[0]);
      nextEntry[1].callback();
    }
  };
  return { setTimeout, clearTimeout, advanceBy, pendingCount: () => tasks.size };
};

type FakeHudWindow = DesktopControlHudWindow & {
  emitter: EventEmitter;
  webContentsEmitter: EventEmitter;
  windowOpenHandler: ((details: { url: string }) => { action: 'deny' }) | undefined;
  showInactive: ReturnType<typeof vi.fn<DesktopControlHudWindow['showInactive']>>;
  hide: ReturnType<typeof vi.fn<DesktopControlHudWindow['hide']>>;
  destroy: ReturnType<typeof vi.fn<DesktopControlHudWindow['destroy']>>;
  setBounds: ReturnType<typeof vi.fn<DesktopControlHudWindow['setBounds']>>;
  setAlwaysOnTop: ReturnType<typeof vi.fn<DesktopControlHudWindow['setAlwaysOnTop']>>;
  setVisibleOnAllWorkspaces: ReturnType<
    typeof vi.fn<DesktopControlHudWindow['setVisibleOnAllWorkspaces']>
  >;
  loadURL: ReturnType<typeof vi.fn<DesktopControlHudWindow['loadURL']>>;
};

const makeFakeHudWindow = (): FakeHudWindow => {
  let visible = false;
  let destroyed = false;
  let windowOpenHandler: ((details: { url: string }) => { action: 'deny' }) | undefined;
  const emitter = new EventEmitter();
  const webContentsEmitter = new EventEmitter();

  return {
    emitter,
    webContentsEmitter,
    get windowOpenHandler() {
      return windowOpenHandler;
    },
    webContents: {
      setWindowOpenHandler: vi.fn((handler: (details: { url: string }) => { action: 'deny' }) => {
        windowOpenHandler = handler;
      }),
      on: (event, listener) => webContentsEmitter.on(event, listener),
    },
    isDestroyed: () => destroyed,
    isVisible: () => visible,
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
    setBounds: vi.fn<DesktopControlHudWindow['setBounds']>(),
    setAlwaysOnTop: vi.fn<DesktopControlHudWindow['setAlwaysOnTop']>(),
    setVisibleOnAllWorkspaces: vi.fn<DesktopControlHudWindow['setVisibleOnAllWorkspaces']>(),
    loadURL: vi.fn<DesktopControlHudWindow['loadURL']>(() => Promise.resolve()),
    on: (event, listener) => emitter.on(event, listener),
  };
};

const decodeDataUrlHtml = (url: string): string => {
  const prefix = 'data:text/html;charset=utf-8,';
  expect(url.startsWith(prefix)).toBe(true);
  return decodeURIComponent(url.slice(prefix.length));
};

afterEach(() => {
  vi.clearAllMocks();
});

describe('deriveDesktopControlHudState', () => {
  it('stays hidden when idle under Full Access or when unavailable, disconnected, disabled, observe_only, or lacking control authority', () => {
    const hiddenCases: DesktopAccessSnapshot[] = [
      // Full Access with active_action: null must remain hidden while no agent is acting.
      makeSnapshot({
        status: {
          bridge: { state: 'control', active_action: null },
          authority: {
            control_available: true,
            lease_remaining_seconds: 0,
            control_scope: 'computer',
          },
        },
        consent: { ctrl1: { mode: 'full', grantedAt: 1 } },
      }),
      makeSnapshot({ status: { bridge: { state: 'control', active_action: '   ' } } }),
      makeActiveSnapshot('click', { availability: 'helper_missing' }),
      makeActiveSnapshot('click', { availability: 'unsupported_platform' }),
      makeActiveSnapshot('click', { helperRunning: false }),
      makeSnapshot({ status: null }),
      makeActiveSnapshot('click', { status: { config: { enabled: false } } }),
      makeActiveSnapshot('click', { status: { bridge: { state: 'stopped' } } }),
      makeActiveSnapshot('click', {
        status: { bridge: { state: 'observe_only' }, authority: { control_available: false } },
      }),
      makeActiveSnapshot('click', {
        status: { bridge: { state: 'observe_only' }, authority: { control_available: true } },
        consent: { ctrl1: { mode: 'full', grantedAt: 1 } },
      }),
      makeActiveSnapshot('click', { status: { bridge: { state: 'stopping' } } }),
      makeActiveSnapshot('click', { status: { bridge: { state: 'faulted' } } }),
      makeActiveSnapshot('click', {
        status: {
          bridge: { state: 'control' },
          authority: { control_available: false, lease_remaining_seconds: 0, controllers: {} },
        },
      }),
    ];

    for (const snapshot of hiddenCases) {
      expect(deriveDesktopControlHudState(snapshot, { platform: 'darwin' })).toEqual({
        visible: false,
        label: '',
        stopHint: '',
      });
    }
  });

  it('returns computer-scope labels and platform shortcut hints for macOS and Linux while acting', () => {
    const active = makeActiveSnapshot('click', {
      status: {
        bridge: { state: 'control' },
        authority: {
          control_available: true,
          lease_remaining_seconds: 0,
          control_scope: 'computer',
        },
      },
    });

    expect(deriveDesktopControlHudState(active, { platform: 'darwin' })).toEqual({
      visible: true,
      label: 'MindRoom is controlling your Mac',
      stopHint: '⌘⇧Esc to stop',
    });
    expect(deriveDesktopControlHudState(active, { platform: 'linux' })).toEqual({
      visible: true,
      label: 'MindRoom is controlling this computer',
      stopHint: 'Ctrl+Shift+Esc to stop',
    });
  });

  it('prefers the active action target app and falls back to single allowlisted app or computer scope', () => {
    const activeAppUnderFullAccess = makeActiveSnapshot(
      { action: 'click', app_id: 'com.apple.Safari' },
      {
        status: {
          config: { allowed_app_ids: ['primary-screen'] },
          authority: { control_available: true, control_scope: 'computer' },
        },
      }
    );
    expect(deriveDesktopControlHudState(activeAppUnderFullAccess, { platform: 'darwin' })).toEqual({
      visible: true,
      label: 'MindRoom is controlling Safari',
      stopHint: '⌘⇧Esc to stop',
    });

    const activeLabelSnapshot = makeActiveSnapshot(
      { action: 'type', app_id: 'com.tinyspeck.slackmacgap', label: 'Slack' },
      {
        status: {
          authority: { control_available: true, control_scope: 'computer' },
        },
      }
    );
    expect(deriveDesktopControlHudState(activeLabelSnapshot, { platform: 'darwin' }).label).toBe(
      'MindRoom is controlling Slack'
    );

    const activeMappedAppId = makeActiveSnapshot(
      { action: 'click', app_id: 'com.tinyspeck.slackmacgap' },
      {
        status: {
          authority: { control_available: true, control_scope: 'computer' },
        },
      }
    );
    expect(
      deriveDesktopControlHudState(activeMappedAppId, {
        platform: 'darwin',
        appNamesById: { 'com.tinyspeck.slackmacgap': 'Slack' },
      }).label
    ).toBe('MindRoom is controlling Slack');

    const safariSnapshot = makeActiveSnapshot(
      { action: 'click', app_id: 'primary-screen' },
      {
        status: {
          config: { allowed_app_ids: ['com.apple.Safari'] },
          authority: { control_available: true, control_scope: 'saved_apps' },
        },
      }
    );
    expect(deriveDesktopControlHudState(safariSnapshot, { platform: 'darwin' })).toEqual({
      visible: true,
      label: 'MindRoom is controlling Safari',
      stopHint: '⌘⇧Esc to stop',
    });

    const firefoxSnapshot = makeActiveSnapshot('type_text', {
      status: {
        config: { allowed_app_ids: ['org.mozilla.firefox'] },
        authority: { control_available: true, control_scope: 'saved_apps' },
      },
    });
    expect(deriveDesktopControlHudState(firefoxSnapshot, { platform: 'linux' })).toEqual({
      visible: true,
      label: 'MindRoom is controlling Firefox',
      stopHint: 'Ctrl+Shift+Esc to stop',
    });

    const mappedAppSnapshot = makeActiveSnapshot('click', {
      status: {
        config: { allowed_app_ids: ['com.tinyspeck.slackmacgap'] },
        authority: {
          control_available: false,
          control_scope: 'saved_apps',
          controllers: {
            ctrl1: {
              control_available: true,
              lease_remaining_seconds: 600,
              control_scope: 'saved_apps',
            },
          },
        },
      },
    });
    expect(
      deriveDesktopControlHudState(mappedAppSnapshot, {
        platform: 'darwin',
        appNamesById: { 'com.tinyspeck.slackmacgap': 'Slack' },
      })
    ).toEqual({
      visible: true,
      label: 'MindRoom is controlling Slack',
      stopHint: '⌘⇧Esc to stop',
    });

    const multiAppSnapshot = makeActiveSnapshot('click', {
      status: {
        config: { allowed_app_ids: ['com.apple.Safari', 'com.apple.Notes'] },
        authority: { control_available: true, control_scope: 'saved_apps' },
      },
    });
    expect(deriveDesktopControlHudState(multiAppSnapshot, { platform: 'darwin' }).label).toBe(
      'MindRoom is controlling your Mac'
    );

    const computerWithSingleApp = makeActiveSnapshot('click', {
      status: {
        config: { allowed_app_ids: ['com.apple.Safari'] },
        authority: { control_available: true, control_scope: 'computer' },
      },
    });
    expect(deriveDesktopControlHudState(computerWithSingleApp, { platform: 'darwin' }).label).toBe(
      'MindRoom is controlling your Mac'
    );
  });
});

describe('buildDesktopControlHudHtml', () => {
  it('enforces strict CSP, escapes label text, omits hint when empty, and links Stop to HUD_STOP_URL', () => {
    const htmlWithHint = buildDesktopControlHudHtml(
      'MindRoom is controlling <App & "Test">',
      '⌘⇧Esc to stop'
    );
    expect(htmlWithHint).toContain(
      `<meta http-equiv="Content-Security-Policy" content="${HUD_CSP}">`
    );
    expect(htmlWithHint).not.toContain('<script');
    expect(htmlWithHint).toContain('MindRoom is controlling &lt;App &amp; &quot;Test&quot;&gt;');
    expect(htmlWithHint).toContain('⌘⇧Esc to stop');
    expect(htmlWithHint).toContain(`href="${HUD_STOP_URL}"`);

    const htmlWithoutHint = buildDesktopControlHudHtml('MindRoom is controlling Safari', '');
    expect(htmlWithoutHint).not.toContain('to stop');
    expect(htmlWithoutHint).not.toContain('class="hint"');
    expect(htmlWithoutHint).toContain(`href="${HUD_STOP_URL}"`);
  });

  it('leaves room for the pill shadow inside the transparent window', () => {
    const html = buildDesktopControlHudHtml('MindRoom is controlling Safari', '');
    expect(html).toContain('html{margin:0;padding:0;');
    expect(html).toContain('body{margin:0;padding:14px 20px 24px;');
    expect(html).toContain('align-items:flex-start');
    expect(html).toContain('max-width:100%');
    expect(html).toContain('box-shadow:0 4px 12px rgba(0,0,0,.28)');
    expect(html).toContain('box-shadow:0 4px 12px rgba(15,23,42,.14)');
  });
});

describe('createDesktopControlHud', () => {
  const workArea: DesktopControlHudBounds = { x: 0, y: 25, width: 1440, height: 875 };

  it('stays hidden under Full Access with active_action: null, creates hardened pill when acting, and hides immediately on revoke', () => {
    let capturedOptions: Electron.BrowserWindowConstructorOptions | undefined;
    const fakeWin = makeFakeHudWindow();
    const timers = makeFakeTimers();
    const createWindow = vi.fn((opts: Electron.BrowserWindowConstructorOptions) => {
      capturedOptions = opts;
      return fakeWin;
    });
    const registerStopShortcut = vi.fn(() => true);
    const unregisterStopShortcut = vi.fn();
    const onStop = vi.fn();

    const hud = createDesktopControlHud({
      onStop,
      platform: 'darwin',
      createWindow,
      registerStopShortcut,
      unregisterStopShortcut,
      getPrimaryDisplayWorkArea: () => workArea,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });

    // Stopped, observe-only, and idle Full Access (active_action: null) stay hidden with no shortcut.
    hud.update(makeSnapshot({ status: { bridge: { state: 'stopped' } } }));
    hud.update(
      makeSnapshot({
        status: { bridge: { state: 'observe_only' }, authority: { control_available: false } },
      })
    );
    hud.update(
      makeSnapshot({
        status: {
          bridge: { state: 'control', active_action: null },
          authority: {
            control_available: true,
            lease_remaining_seconds: 0,
            control_scope: 'computer',
          },
        },
        consent: { ctrl1: { mode: 'full', grantedAt: 1 } },
      })
    );
    expect(createWindow).not.toHaveBeenCalled();
    expect(registerStopShortcut).not.toHaveBeenCalled();
    expect(timers.setTimeout).not.toHaveBeenCalled();
    expect(hud.isVisible()).toBe(false);

    // Transition to an active action creates hardened top-center pill and registers shortcut once.
    const active = makeActiveSnapshot(
      { action: 'click', app_id: 'com.apple.Safari' },
      {
        status: {
          config: { allowed_app_ids: ['com.apple.Safari'] },
          authority: { control_available: true, control_scope: 'saved_apps' },
        },
      }
    );
    hud.update(active);
    hud.update(active);

    expect(createWindow).toHaveBeenCalledTimes(1);
    expect(registerStopShortcut).toHaveBeenCalledTimes(1);
    expect(unregisterStopShortcut).not.toHaveBeenCalled();
    expect(fakeWin.showInactive).toHaveBeenCalledTimes(1);
    expect(fakeWin.loadURL).toHaveBeenCalledTimes(1);
    expect(hud.isVisible()).toBe(true);

    // Security and floating window assertions.
    expect(capturedOptions).toMatchObject({
      width: 487,
      height: 74,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      focusable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: true,
      show: false,
      type: 'panel',
      roundedCorners: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
      },
    });
    expect(capturedOptions?.webPreferences?.preload).toBeUndefined();
    expect(capturedOptions?.y).toBe(workArea.y + 4);
    expect(capturedOptions?.x).toBe(
      Math.round(workArea.x + (workArea.width - (capturedOptions?.width ?? 0)) / 2)
    );
    expect(fakeWin.setAlwaysOnTop).toHaveBeenCalledWith(true, 'floating');
    expect(fakeWin.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });

    const loadedHtml = decodeDataUrlHtml(fakeWin.loadURL.mock.calls[0]?.[0] as string);
    expect(loadedHtml).toContain('MindRoom is controlling Safari');
    expect(loadedHtml).toContain('⌘⇧Esc to stop');

    // Updating the active target refreshes label and bounds without re-registering the shortcut.
    hud.update(makeActiveSnapshot('screenshot'));
    expect(registerStopShortcut).toHaveBeenCalledTimes(1);
    expect(fakeWin.setBounds).toHaveBeenCalledTimes(1);
    expect(fakeWin.loadURL).toHaveBeenCalledTimes(2);
    const updatedHtml = decodeDataUrlHtml(fakeWin.loadURL.mock.calls[1]?.[0] as string);
    expect(updatedHtml).toContain('MindRoom is controlling your Mac');

    // Revoking control hides the window and unregisters the shortcut immediately (0ms).
    hud.update(
      makeSnapshot({
        status: { bridge: { state: 'observe_only' }, authority: { control_available: false } },
      })
    );
    expect(hud.isVisible()).toBe(false);
    expect(fakeWin.hide).toHaveBeenCalledTimes(1);
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(1);
    expect(timers.pendingCount()).toBe(0);
  });

  it('lingers smoothly across rapid back-to-back actions and hides + unregisters after lingerMs', () => {
    const fakeWin = makeFakeHudWindow();
    const timers = makeFakeTimers();
    const registerStopShortcut = vi.fn(() => true);
    const unregisterStopShortcut = vi.fn();

    const hud = createDesktopControlHud({
      onStop: vi.fn(),
      platform: 'darwin',
      createWindow: () => fakeWin,
      registerStopShortcut,
      unregisterStopShortcut,
      getPrimaryDisplayWorkArea: () => workArea,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });

    const idleControl = makeSnapshot({
      status: {
        bridge: { state: 'control', active_action: null },
        authority: { control_available: true, control_scope: 'computer' },
      },
      consent: { ctrl1: { mode: 'full', grantedAt: 1 } },
    });

    // Action 1 shows pill and registers shortcut.
    hud.update(makeActiveSnapshot({ action: 'click', app_id: 'com.apple.Safari' }));
    expect(hud.isVisible()).toBe(true);
    expect(registerStopShortcut).toHaveBeenCalledTimes(1);

    // Clearing active_action starts the default 1500ms linger while keeping the pill visible.
    hud.update(idleControl);
    expect(timers.setTimeout).toHaveBeenCalledTimes(1);
    expect(timers.setTimeout).toHaveBeenLastCalledWith(expect.any(Function), HUD_DEFAULT_LINGER_MS);
    expect(hud.isVisible()).toBe(true);
    expect(fakeWin.hide).not.toHaveBeenCalled();
    expect(unregisterStopShortcut).not.toHaveBeenCalled();

    // Another idle status tick during linger must not reset or extend the linger deadline.
    timers.advanceBy(600);
    hud.update(idleControl);
    expect(timers.setTimeout).toHaveBeenCalledTimes(1);
    expect(hud.isVisible()).toBe(true);

    // Back-to-back action 2 arrives before linger expires: cancels timer and updates in place with no flicker.
    hud.update(makeActiveSnapshot({ action: 'type', app_id: 'com.apple.Notes' }));
    expect(timers.clearTimeout).toHaveBeenCalledTimes(1);
    expect(timers.pendingCount()).toBe(0);
    expect(hud.isVisible()).toBe(true);
    expect(fakeWin.hide).not.toHaveBeenCalled();
    expect(registerStopShortcut).toHaveBeenCalledTimes(1);
    const notesHtml = decodeDataUrlHtml(fakeWin.loadURL.mock.calls[1]?.[0] as string);
    expect(notesHtml).toContain('MindRoom is controlling Notes');

    // Action 2 completes -> fresh linger starts; stays visible until full lingerMs elapses.
    hud.update(idleControl);
    expect(timers.setTimeout).toHaveBeenCalledTimes(2);
    timers.advanceBy(HUD_DEFAULT_LINGER_MS - 1);
    expect(hud.isVisible()).toBe(true);
    expect(fakeWin.hide).not.toHaveBeenCalled();
    expect(unregisterStopShortcut).not.toHaveBeenCalled();

    timers.advanceBy(1);
    expect(hud.isVisible()).toBe(false);
    expect(fakeWin.hide).toHaveBeenCalledTimes(1);
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(1);
    expect(timers.pendingCount()).toBe(0);

    // A later action after idle re-shows the pill and re-registers the shortcut.
    hud.update(makeActiveSnapshot('click'));
    expect(hud.isVisible()).toBe(true);
    expect(registerStopShortcut).toHaveBeenCalledTimes(2);
    expect(fakeWin.showInactive).toHaveBeenCalledTimes(2);
  });

  it('cancels linger timer and hides/unregisters immediately on Stop click, shortcut, revoke, helper exit, or dispose', () => {
    const fakeWin = makeFakeHudWindow();
    const createWindow = vi.fn((_opts: Electron.BrowserWindowConstructorOptions) => fakeWin);
    const timers = makeFakeTimers();
    let registeredCb: (() => void) | undefined;
    const registerStopShortcut = vi.fn((cb: () => void) => {
      registeredCb = cb;
      return true;
    });
    const unregisterStopShortcut = vi.fn();
    const onStop = vi.fn();

    const hud = createDesktopControlHud({
      onStop,
      platform: 'linux',
      lingerMs: 1200,
      createWindow,
      registerStopShortcut,
      unregisterStopShortcut,
      getPrimaryDisplayWorkArea: () => ({ x: 0, y: 0, width: 1920, height: 1080 }),
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });

    const active = makeActiveSnapshot('click');
    const idleControl = makeSnapshot();

    hud.update(active);
    const linuxOptions = createWindow.mock.calls[0]?.[0];
    expect(linuxOptions?.hasShadow).toBe(false);
    expect(linuxOptions?.type).toBeUndefined();
    expect(linuxOptions?.roundedCorners).toBeUndefined();
    expect(fakeWin.setAlwaysOnTop).toHaveBeenCalledWith(true);
    const linuxHtml = decodeDataUrlHtml(fakeWin.loadURL.mock.calls[0]?.[0] as string);
    expect(linuxHtml).toContain('MindRoom is controlling this computer');
    expect(linuxHtml).toContain('Ctrl+Shift+Esc to stop');

    // Enter linger, then press the stop shortcut -> cancels linger immediately and stops once.
    hud.update(idleControl);
    expect(timers.pendingCount()).toBe(1);
    registeredCb?.();
    registeredCb?.();
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(timers.clearTimeout).toHaveBeenCalledTimes(1);
    expect(timers.pendingCount()).toBe(0);
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(1);
    expect(fakeWin.hide).toHaveBeenCalledTimes(1);
    expect(hud.isVisible()).toBe(false);

    // Re-show, enter linger, block unrelated navigation/popups, then click Stop -> cancels linger immediately.
    hud.update(active);
    expect(registerStopShortcut).toHaveBeenCalledTimes(2);
    hud.update(idleControl);
    expect(timers.pendingCount()).toBe(1);

    const otherNav = { preventDefault: vi.fn() };
    fakeWin.webContentsEmitter.emit('will-navigate', otherNav, 'https://example.com/');
    expect(otherNav.preventDefault).toHaveBeenCalledTimes(1);
    expect(onStop).toHaveBeenCalledTimes(1);

    expect(fakeWin.windowOpenHandler?.({ url: 'https://example.com/' })).toEqual({
      action: 'deny',
    });
    expect(onStop).toHaveBeenCalledTimes(1);

    const stopNav = { preventDefault: vi.fn() };
    fakeWin.webContentsEmitter.emit('will-navigate', stopNav, HUD_STOP_URL);
    expect(stopNav.preventDefault).toHaveBeenCalledTimes(1);
    expect(onStop).toHaveBeenCalledTimes(2);
    expect(timers.clearTimeout).toHaveBeenCalledTimes(2);
    expect(timers.pendingCount()).toBe(0);
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(2);
    expect(hud.isVisible()).toBe(false);

    // Control revoked during linger cancels linger immediately (0ms).
    hud.update(active);
    hud.update(idleControl);
    expect(timers.pendingCount()).toBe(1);
    hud.update(
      makeSnapshot({
        status: { bridge: { state: 'observe_only' }, authority: { control_available: false } },
      })
    );
    expect(timers.clearTimeout).toHaveBeenCalledTimes(3);
    expect(timers.pendingCount()).toBe(0);
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(3);
    expect(hud.isVisible()).toBe(false);

    // Helper exit during linger cancels linger immediately (0ms).
    hud.update(active);
    hud.update(idleControl);
    expect(timers.pendingCount()).toBe(1);
    hud.update(makeSnapshot({ helperRunning: false }));
    expect(timers.clearTimeout).toHaveBeenCalledTimes(4);
    expect(timers.pendingCount()).toBe(0);
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(4);
    expect(hud.isVisible()).toBe(false);

    // Dispose during linger cancels linger timer and destroys window immediately.
    hud.update(active);
    hud.update(idleControl);
    expect(timers.pendingCount()).toBe(1);
    hud.dispose();
    expect(timers.clearTimeout).toHaveBeenCalledTimes(5);
    expect(timers.pendingCount()).toBe(0);
    expect(fakeWin.destroy).toHaveBeenCalledTimes(1);
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(5);
    expect(hud.isVisible()).toBe(false);
  });

  it('hides immediately without scheduling a timer when lingerMs is 0', () => {
    const fakeWin = makeFakeHudWindow();
    const timers = makeFakeTimers();
    const unregisterStopShortcut = vi.fn();

    const hud = createDesktopControlHud({
      onStop: vi.fn(),
      platform: 'darwin',
      lingerMs: 0,
      createWindow: () => fakeWin,
      registerStopShortcut: () => true,
      unregisterStopShortcut,
      getPrimaryDisplayWorkArea: () => workArea,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });

    hud.update(makeActiveSnapshot('click'));
    expect(hud.isVisible()).toBe(true);
    hud.update(makeSnapshot());
    expect(hud.isVisible()).toBe(false);
    expect(timers.setTimeout).not.toHaveBeenCalled();
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(1);
  });

  it('degrades cleanly when registerStopShortcut returns false, omitting shortcut hint while keeping Stop working', () => {
    const fakeWin = makeFakeHudWindow();
    const registerStopShortcut = vi.fn(() => false);
    const unregisterStopShortcut = vi.fn();
    const onStop = vi.fn();

    const hud = createDesktopControlHud({
      onStop,
      platform: 'darwin',
      createWindow: () => fakeWin,
      registerStopShortcut,
      unregisterStopShortcut,
      getPrimaryDisplayWorkArea: () => workArea,
    });

    hud.update(makeActiveSnapshot('click'));
    expect(registerStopShortcut).toHaveBeenCalledTimes(1);
    expect(fakeWin.showInactive).toHaveBeenCalledTimes(1);

    const html = decodeDataUrlHtml(fakeWin.loadURL.mock.calls[0]?.[0] as string);
    expect(html).toContain('MindRoom is controlling your Mac');
    expect(html).not.toContain('⌘⇧Esc to stop');
    expect(html).toContain(`href="${HUD_STOP_URL}"`);

    const stopNav = { preventDefault: vi.fn() };
    fakeWin.webContentsEmitter.emit('will-navigate', stopNav, HUD_STOP_URL);
    expect(stopNav.preventDefault).toHaveBeenCalledTimes(1);
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(unregisterStopShortcut).not.toHaveBeenCalled();
  });

  it('logs and swallows window creation failures while releasing the stop shortcut', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const unregisterStopShortcut = vi.fn();
    const hud = createDesktopControlHud({
      onStop: vi.fn(),
      platform: 'linux',
      createWindow: () => {
        throw new Error('display unavailable');
      },
      registerStopShortcut: () => true,
      unregisterStopShortcut,
      getPrimaryDisplayWorkArea: () => workArea,
    });

    expect(() => hud.update(makeActiveSnapshot('click'))).not.toThrow();
    expect(warn).toHaveBeenCalledWith(
      '[desktop control HUD] Could not display:',
      expect.any(Error)
    );
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(1);
    expect(hud.isVisible()).toBe(false);
    warn.mockRestore();
  });

  it('destroys the window and guarantees unregisterStopShortcut on dispose even if destroy throws', () => {
    const fakeWin = makeFakeHudWindow();
    fakeWin.destroy.mockImplementation(() => {
      throw new Error('window already gone');
    });
    const unregisterStopShortcut = vi.fn();

    const hud = createDesktopControlHud({
      onStop: vi.fn(),
      platform: 'darwin',
      createWindow: () => fakeWin,
      registerStopShortcut: () => true,
      unregisterStopShortcut,
      getPrimaryDisplayWorkArea: () => workArea,
    });

    hud.update(makeActiveSnapshot('click'));
    expect(() => hud.dispose()).toThrow('window already gone');
    expect(fakeWin.destroy).toHaveBeenCalledTimes(1);
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(1);
    expect(hud.isVisible()).toBe(false);

    // Further updates or dispose calls after disposal are safe no-ops.
    hud.update(makeActiveSnapshot('click'));
    hud.dispose();
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(1);
  });

  it('registers and unregisters CommandOrControl+Shift+Escape via Electron globalShortcut by default', () => {
    const fakeWin = makeFakeHudWindow();
    electronMocks.BrowserWindow.mockImplementation(function () {
      return fakeWin;
    });
    const onStop = vi.fn();

    const hud = createDesktopControlHud({ onStop, platform: 'darwin' });
    hud.update(makeActiveSnapshot('click'));

    expect(electronMocks.BrowserWindow).toHaveBeenCalledTimes(1);
    expect(electronMocks.screen.getPrimaryDisplay).toHaveBeenCalledTimes(1);
    expect(electronMocks.globalShortcut.register).toHaveBeenCalledWith(
      HUD_STOP_ACCELERATOR,
      expect.any(Function)
    );
    expect(HUD_STOP_ACCELERATOR).toBe('CommandOrControl+Shift+Escape');

    hud.dispose();
    expect(fakeWin.destroy).toHaveBeenCalledTimes(1);
    expect(electronMocks.globalShortcut.unregister).toHaveBeenCalledWith(HUD_STOP_ACCELERATOR);
  });
});
