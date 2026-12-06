// @vitest-environment jsdom
import { withTestAccount } from '../../src/app/lib/desktopAccessTestFixtures';
import type { ScopedDesktopAccess } from '../../src/app/lib/desktopAccessStatus';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { desktopAccountKey } from '../../src/app/lib/desktopAccountKey';
import type {
  DesktopAccessActiveAction,
  DesktopAccessHelperStatus,
  DesktopAccessSnapshot,
} from '../../src/app/lib/desktopBridge';

const electronMocks = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events');
  return {
    BrowserWindow: vi.fn(),
    ipcMain: { on: vi.fn(), removeListener: vi.fn() },
    globalShortcut: {
      register: vi.fn(() => true),
      unregister: vi.fn(),
    },
    screen: Object.assign(new EventEmitter(), {
      getCursorScreenPoint: () => ({ x: -1, y: -1 }),
      getPrimaryDisplay: vi.fn(() => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } })),
    }),
  };
});

vi.mock('electron', () => electronMocks);

import { setupHud } from '../hudPreload';
import {
  HUD_DEFAULT_LINGER_MS,
  HUD_STOP_ACCELERATOR,
  createDesktopControlHud,
  type DesktopControlHudBounds,
  type DesktopControlHudTimer,
  type DesktopControlHudWindow,
} from './desktopControlHud';
import {
  HUD_CSP,
  HUD_MARK_BASE_URL,
  HUD_MARK_CORE_URL,
  HUD_STOP_URL,
  HUD_TOGGLE_COLLAPSE_URL,
  buildDesktopControlHudHtml,
  deriveDesktopControlHudState,
  type HudViewState,
} from './desktopControlHudView';

type StatusPatch = Partial<{
  config: Partial<DesktopAccessHelperStatus['config']>;
  bridge: Partial<DesktopAccessHelperStatus['bridge']>;
  authority: Partial<DesktopAccessHelperStatus['authority']>;
}>;

const makeSnapshot = (options?: {
  availability?: DesktopAccessSnapshot['availability'];
  helperRunning?: boolean;
  status?: StatusPatch | null;
  consent?: ScopedDesktopAccess['consent'];
}): ScopedDesktopAccess => {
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

  return withTestAccount({
    availability: options?.availability ?? 'available',
    helperRunning: options?.helperRunning ?? true,
    helperError: null,
    helperVersion: null,
    browserExtensionPeer: null,
    status,
    consent: options?.consent ?? {},
    permissions: {
      accessibility: 'granted',
      screen_recording: 'granted',
      gui_permissions_ready: true,
    },
    relaunchRequired: false,
    browserExtension: null,
  });
};

const makeActiveSnapshot = (
  activeAction: DesktopAccessActiveAction = 'click',
  options?: Parameters<typeof makeSnapshot>[0]
): ScopedDesktopAccess =>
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

const makeMultiSnapshot = (...slots: ScopedDesktopAccess[]): DesktopAccessSnapshot => ({
  ...makeSnapshot({ status: null }),

  accounts: Object.fromEntries(
    slots.flatMap(({ status, consent }, index) => {
      const homeserver = 'https://matrix.example.org';
      const userId = `@account-${index}:example.org`;
      const accountKey = desktopAccountKey(homeserver, userId);
      if (!status) return [];
      const slotStatus = {
        ...status,
        pairing: { ...status.pairing, homeserver, user_id: userId },
      };
      return [
        [accountKey, { accountKey, homeserver, userId, status: slotStatus, consent }],
      ] as const;
    })
  ),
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
  setIgnoreMouseEvents: ReturnType<typeof vi.fn<DesktopControlHudWindow['setIgnoreMouseEvents']>>;
  setBounds: ReturnType<typeof vi.fn<DesktopControlHudWindow['setBounds']>>;
  setAlwaysOnTop: ReturnType<typeof vi.fn<DesktopControlHudWindow['setAlwaysOnTop']>>;
  setVisibleOnAllWorkspaces: ReturnType<
    typeof vi.fn<DesktopControlHudWindow['setVisibleOnAllWorkspaces']>
  >;
  loadURL: ReturnType<typeof vi.fn<DesktopControlHudWindow['loadURL']>>;
};

const makeFakeHudWindow = (): FakeHudWindow => {
  let bounds = { x: 568, y: 35, width: 304, height: 56 };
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
      send: vi.fn(),
      setWindowOpenHandler: vi.fn((handler: (details: { url: string }) => { action: 'deny' }) => {
        windowOpenHandler = handler;
      }),
      on: webContentsEmitter.on.bind(webContentsEmitter),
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
    getBounds: () => bounds,
    setBounds: vi.fn((next: DesktopControlHudBounds) => {
      bounds = next;
    }),
    setIgnoreMouseEvents: vi.fn<DesktopControlHudWindow['setIgnoreMouseEvents']>(),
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
  electronMocks.screen.removeAllListeners();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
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

  it('requires an active action with control authority per modern slot and summarizes simultaneous targets', () => {
    const inactive = makeActiveSnapshot(
      { label: 'Unrelated' },
      { status: { bridge: { state: 'stopped' }, authority: { control_available: false } } }
    );
    const observing = makeActiveSnapshot(
      { label: 'Read-only' },
      {
        status: { bridge: { state: 'observe_only' } },
      }
    );
    const noAuthority = makeActiveSnapshot(
      { label: 'No authority' },
      {
        status: { authority: { control_available: false } },
      }
    );
    const idleControl = makeSnapshot();
    const safari = makeActiveSnapshot({ app_id: 'com.apple.Safari' });
    const notes = makeActiveSnapshot('click', {
      status: {
        config: { allowed_app_ids: ['com.apple.Notes'] },
        authority: { control_scope: 'saved_apps' },
      },
    });
    const options = { platform: 'darwin' } as const;

    expect(
      deriveDesktopControlHudState(makeMultiSnapshot(inactive, observing), options).visible
    ).toBe(false);
    expect(
      deriveDesktopControlHudState(makeMultiSnapshot(idleControl, noAuthority), options)
    ).toEqual({
      visible: false,
      label: '',
      stopHint: '',
    });
    expect(
      deriveDesktopControlHudState(makeMultiSnapshot(observing, idleControl, notes), options)
    ).toEqual({
      visible: true,
      label: 'Controlling Notes',
      stopHint: '⌘⇧Esc',
    });
    expect(deriveDesktopControlHudState(makeMultiSnapshot(notes, notes), options).label).toBe(
      'Controlling Notes'
    );
    expect(deriveDesktopControlHudState(makeMultiSnapshot(safari, notes), options).label).toBe(
      'Controlling multiple targets'
    );
    expect(
      deriveDesktopControlHudState({ ...makeMultiSnapshot(safari), helperRunning: false }, options)
        .visible
    ).toBe(false);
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
      label: 'Controlling your Mac',
      stopHint: '⌘⇧Esc',
    });
    expect(deriveDesktopControlHudState(active, { platform: 'linux' })).toEqual({
      visible: true,
      label: 'Controlling this computer',
      stopHint: 'Ctrl+Shift+Esc',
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
      label: 'Controlling Safari',
      stopHint: '⌘⇧Esc',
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
      'Controlling Slack'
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
    ).toBe('Controlling Slack');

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
      label: 'Controlling Safari',
      stopHint: '⌘⇧Esc',
    });

    const firefoxSnapshot = makeActiveSnapshot('type_text', {
      status: {
        config: { allowed_app_ids: ['org.mozilla.firefox'] },
        authority: { control_available: true, control_scope: 'saved_apps' },
      },
    });
    expect(deriveDesktopControlHudState(firefoxSnapshot, { platform: 'linux' })).toEqual({
      visible: true,
      label: 'Controlling Firefox',
      stopHint: 'Ctrl+Shift+Esc',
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
      label: 'Controlling Slack',
      stopHint: '⌘⇧Esc',
    });

    const multiAppSnapshot = makeActiveSnapshot('click', {
      status: {
        config: { allowed_app_ids: ['com.apple.Safari', 'com.apple.Notes'] },
        authority: { control_available: true, control_scope: 'saved_apps' },
      },
    });
    expect(deriveDesktopControlHudState(multiAppSnapshot, { platform: 'darwin' }).label).toBe(
      'Controlling your Mac'
    );

    const computerWithSingleApp = makeActiveSnapshot('click', {
      status: {
        config: { allowed_app_ids: ['com.apple.Safari'] },
        authority: { control_available: true, control_scope: 'computer' },
      },
    });
    expect(deriveDesktopControlHudState(computerWithSingleApp, { platform: 'darwin' }).label).toBe(
      'Controlling your Mac'
    );
  });
});

describe('buildDesktopControlHudHtml', () => {
  it('renders a script-free expanded pill with an escaped label, brand, and quiet motion', () => {
    const html = buildDesktopControlHudHtml('Controlling <App & "Test">', '⌘⇧Esc', false, 'darwin');
    expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="${HUD_CSP}">`);
    expect(HUD_CSP).toBe(
      "default-src 'none'; img-src capacitor://localhost; style-src 'unsafe-inline'; script-src 'none'"
    );
    expect(html).not.toContain('<script');
    expect(html).toContain(
      'aria-label="MindRoom is controlling &lt;App &amp; &quot;Test&quot;&gt;"'
    );
    expect(html).toContain(
      'class="label expanded-only">Controlling &lt;App &amp; &quot;Test&quot;&gt;'
    );
    expect(html).toContain('class="hint expanded-only">⌘⇧Esc');
    expect(html).toContain(`class="stop expanded-only" href="${HUD_STOP_URL}"`);
    expect(html).toContain('aria-label="Minimize control pill"');
    expect(html).toContain(
      `<img class="mr-mark" src="${HUD_MARK_BASE_URL}" alt="" draggable="false">`
    );
    expect(html).toContain(
      `<img class="mr-mark mr-cube" src="${HUD_MARK_CORE_URL}" alt="" draggable="false">`
    );
    expect(html).not.toContain('<svg class="mr-mark"');
    expect(html).not.toContain('<linearGradient');
    expect(html).toContain('class="rec-dot"');
    expect(html).toContain('hum 5.6s ease-in-out infinite');
    expect(html).toContain('breathe 3.8s ease-in-out infinite');
    expect(html).toContain(
      '@media (prefers-reduced-motion: reduce){.mr-cube,.rec-dot{animation:none}}'
    );
    expect(html).toContain('body{padding:8px 12px 14px 12px}');
    expect(html).toContain('@media (prefers-color-scheme: light)');
  });

  it('shows only compact controls with descriptive tooltips in micro mode', () => {
    const html = buildDesktopControlHudHtml('Controlling Safari', 'Ctrl+Shift+Esc', true, 'linux');
    expect(html).toContain('class="pill collapsed"');
    expect(html).toContain('title="MindRoom is controlling Safari · Ctrl+Shift+Esc"');
    expect(html).toContain(`class="stop-mini compact-only" href="${HUD_STOP_URL}"`);
    expect(html).toContain('aria-label="Stop MindRoom control" title="Stop (Ctrl+Shift+Esc)"');
    expect(html).toContain(`href="${HUD_TOGGLE_COLLAPSE_URL}"`);
    expect(html).toContain('aria-label="Expand control pill"');
    expect(html).toContain('.pill.collapsed .expanded-only');
    expect(html).toContain('.pill.collapsed .compact-only{display:inline-flex}');
    expect(html).not.toContain('<script');
    expect(html).toContain('body{padding:0px 0px 0px 0px}');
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
      width: 304,
      height: 56,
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
    expect(capturedOptions?.y).toBe(workArea.y + 10);
    expect(capturedOptions?.x).toBe(
      Math.round(workArea.x + (workArea.width - (capturedOptions?.width ?? 0)) / 2)
    );
    expect(fakeWin.setAlwaysOnTop).toHaveBeenCalledWith(true, 'floating');
    expect(fakeWin.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });

    const loadedHtml = decodeDataUrlHtml(fakeWin.loadURL.mock.calls[0]?.[0] as string);
    expect(loadedHtml).toContain('Controlling Safari');
    expect(loadedHtml).toContain('⌘⇧Esc');

    // Updating the active target refreshes label without re-registering the shortcut.
    hud.update(makeActiveSnapshot('screenshot'));
    expect(registerStopShortcut).toHaveBeenCalledTimes(1);
    expect(fakeWin.setBounds).not.toHaveBeenCalled();
    expect(fakeWin.loadURL).toHaveBeenCalledOnce();
    expect(fakeWin.webContents.send).toHaveBeenLastCalledWith(
      'desktop-hud:state',
      expect.objectContaining({ label: 'Controlling your Mac' })
    );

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
    expect(fakeWin.webContents.send).toHaveBeenLastCalledWith(
      'desktop-hud:state',
      expect.objectContaining({ label: 'Controlling Notes' })
    );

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

  it('registers the Stop shortcut only during active control and linger outside the top projection', () => {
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
    const observing = makeActiveSnapshot('observe', {
      status: { bridge: { state: 'observe_only' } },
    });
    const idle = makeSnapshot();
    const offProjection = (other: ScopedDesktopAccess) => makeMultiSnapshot(observing, other);
    hud.update(offProjection(idle));
    expect(hud.isVisible()).toBe(false);
    expect(registerStopShortcut).not.toHaveBeenCalled();

    hud.update(offProjection(makeActiveSnapshot()));
    expect(hud.isVisible()).toBe(true);
    expect(registerStopShortcut).toHaveBeenCalledTimes(1);
    hud.update(offProjection(idle));
    expect(hud.isVisible()).toBe(true);
    expect(timers.pendingCount()).toBe(1);
    expect(unregisterStopShortcut).not.toHaveBeenCalled();

    timers.advanceBy(HUD_DEFAULT_LINGER_MS);
    expect(hud.isVisible()).toBe(false);
    expect(timers.pendingCount()).toBe(0);
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(1);
    hud.dispose();
  });

  it('keeps the HUD until acknowledged revocation and hides immediately on revoke, exit, or dispose', () => {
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
    const revoked = makeSnapshot({
      status: { bridge: { state: 'observe_only' }, authority: { control_available: false } },
    });

    hud.update(active);
    const linuxOptions = createWindow.mock.calls[0]?.[0];
    expect(linuxOptions?.hasShadow).toBe(false);
    expect(linuxOptions?.type).toBeUndefined();
    expect(linuxOptions?.roundedCorners).toBeUndefined();
    expect(fakeWin.setAlwaysOnTop).toHaveBeenCalledWith(true);
    expect(fakeWin.setIgnoreMouseEvents).not.toHaveBeenCalled();
    const linuxHtml = decodeDataUrlHtml(fakeWin.loadURL.mock.calls[0]?.[0] as string);
    expect(linuxHtml).toContain('Controlling this computer');
    expect(linuxHtml).toContain('Ctrl+Shift+Esc');

    // The shortcut asks the helper to revoke authority; only the status update hides the HUD.
    hud.update(idleControl);
    expect(timers.pendingCount()).toBe(1);
    registeredCb?.();
    expect(hud.isVisible()).toBe(true);
    expect(unregisterStopShortcut).not.toHaveBeenCalled();
    hud.update(revoked);
    registeredCb?.();
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(timers.clearTimeout).toHaveBeenCalledTimes(1);
    expect(timers.pendingCount()).toBe(0);
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(1);
    expect(fakeWin.hide).toHaveBeenCalledTimes(1);
    expect(hud.isVisible()).toBe(false);

    // Stop navigation also waits for a status update.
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
    expect(hud.isVisible()).toBe(true);
    hud.update(revoked);
    expect(timers.clearTimeout).toHaveBeenCalledTimes(2);
    expect(timers.pendingCount()).toBe(0);
    expect(unregisterStopShortcut).toHaveBeenCalledTimes(2);
    expect(hud.isVisible()).toBe(false);

    // Control revoked during linger cancels linger immediately (0ms).
    hud.update(active);
    hud.update(idleControl);
    expect(timers.pendingCount()).toBe(1);
    hud.update(revoked);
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

  const makeInteractiveHud = (platform: NodeJS.Platform = 'darwin') => {
    const panel = makeFakeHudWindow();
    const ipc = new EventEmitter();
    const timers = makeFakeTimers();
    const onStop = vi.fn();
    const secondary = { x: 1440, y: -100, width: 1100, height: 800 };
    const primary = vi.fn(() => workArea);
    const nearest = vi.fn((p: Electron.Point) => (p.x >= secondary.x ? secondary : workArea));
    const cursor = { x: -1, y: -1 };
    const createWindow = vi.fn((_options: Electron.BrowserWindowConstructorOptions) => panel);
    const hud = createDesktopControlHud({
      onStop,
      platform,
      createWindow,
      ipcMain: ipc,
      preload: '/app/hudPreload.cjs',
      registerStopShortcut: () => true,
      unregisterStopShortcut: vi.fn(),
      getPrimaryDisplayWorkArea: primary,
      getDisplayWorkAreaForPoint: nearest,
      getCursorScreenPoint: () => cursor,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });
    const send = (name: string, payload?: unknown, sender: unknown = panel.webContents) => {
      ipc.emit(`desktop-hud:${name}`, { sender }, payload);
    };
    const expectState = (state: Partial<HudViewState>) => {
      expect(panel.webContents.send).toHaveBeenLastCalledWith(
        'desktop-hud:state',
        expect.objectContaining(state)
      );
    };
    const navigate = (url: string) => {
      const event = { preventDefault: vi.fn() };
      panel.webContentsEmitter.emit('will-navigate', event, url);
      expect(event.preventDefault).toHaveBeenCalledOnce();
    };
    hud.update(makeActiveSnapshot());
    return {
      hud,
      panel,
      ipc,
      timers,
      onStop,
      primary,
      nearest,
      createWindow,
      send,
      expectState,
      navigate,
      cursor,
    };
  };

  it('trusts only HUD IPC with valid payloads and stays interactive only over the pill or during capture', () => {
    const { hud, panel, ipc, createWindow, send, cursor } = makeInteractiveHud();
    const start = { screenX: 720, screenY: 52 };
    expect(createWindow.mock.lastCall?.[0].webPreferences?.preload).toBe('/app/hudPreload.cjs');
    expect(panel.setIgnoreMouseEvents.mock.calls).toEqual([[true, { forward: true }]]);
    expect(panel.showInactive).not.toHaveBeenCalled();
    send('size', { width: 200, height: 34 }, {});
    send('size', { width: Number.NaN, height: 34 });
    expect(panel.setBounds).not.toHaveBeenCalled();
    send('size', { width: 200, height: 34 });
    expect(panel.getBounds()).toEqual({ x: 608, y: 35, width: 224, height: 56 });
    expect(panel.showInactive).toHaveBeenCalledOnce();
    Object.assign(cursor, { x: 720, y: 52 });
    send('interactive', true, {});
    send('interactive', 'true');
    send('drag-start', start, {});
    send('drag-start', { ...start, screenY: Infinity });
    send('drag-move', { dx: 30, dy: 60 });
    expect(panel.setIgnoreMouseEvents).toHaveBeenCalledOnce();
    expect(panel.setBounds).toHaveBeenCalledOnce();

    send('interactive', true);
    send('drag-start', start);
    cursor.y = 10;
    send('interactive', false);
    send('drag-move', { dx: 30, dy: 60 }, {});
    send('drag-move', { dx: Infinity, dy: 60 });
    send('drag-end', undefined, {});
    expect(panel.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
    expect(panel.setBounds).toHaveBeenCalledOnce();
    send('drag-end');
    expect(panel.setIgnoreMouseEvents.mock.calls).toEqual([
      [true, { forward: true }],
      [false],
      [true, { forward: true }],
    ]);
    expect(ipc.eventNames()).toHaveLength(5);
    hud.dispose();
    expect(ipc.eventNames()).toEqual([]);
  });

  it('uses the current bounds when a new drag starts after a stale capture', () => {
    const { hud, panel, send } = makeInteractiveHud();
    send('size', { width: 200, height: 34 });
    send('drag-start', { screenX: 720, screenY: 52 });
    send('drag-move', { dx: 100, dy: 50 });
    const moved = panel.getBounds();
    send('drag-start', { screenX: 820, screenY: 102 });
    send('drag-move', { dx: 20, dy: 10 });
    expect(panel.getBounds()).toEqual({ ...moved, x: moved.x + 20, y: moved.y + 10 });
    hud.dispose();
  });

  it('handles hit-testing, input IPC, and linger when Electron reports a shown panel as occluded', () => {
    const { hud, panel, send, cursor, timers, navigate } = makeInteractiveHud();
    vi.spyOn(panel, 'isVisible').mockReturnValue(false);
    Object.assign(cursor, { x: 798, y: 58 });
    send('size', { width: 200, height: 34 });
    expect(panel.showInactive).toHaveBeenCalledOnce();
    expect(panel.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);

    navigate(HUD_TOGGLE_COLLAPSE_URL);
    expect(panel.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true });
    cursor.x = 716;
    send('interactive', true);
    expect(panel.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
    hud.update(makeActiveSnapshot({ label: 'Safari' }));
    expect(panel.showInactive).toHaveBeenCalledOnce();

    hud.update(makeSnapshot());
    timers.advanceBy(HUD_DEFAULT_LINGER_MS);
    expect(panel.hide).toHaveBeenCalledOnce();
    expect(hud.isVisible()).toBe(false);
    hud.dispose();
  });

  it('keeps Stop clickable for a stationary cursor when the compact target changes', () => {
    const { hud, panel, send, cursor, navigate, expectState } = makeInteractiveHud();
    Object.assign(cursor, { x: 716, y: 58 }); // Over compact Stop after minimizing.
    send('size', { width: 200, height: 34 });
    navigate(HUD_TOGGLE_COLLAPSE_URL);
    expect(panel.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
    panel.setIgnoreMouseEvents.mockClear();

    hud.update(makeActiveSnapshot({ label: 'Safari' }));
    expectState({ label: 'Controlling Safari', collapsed: true });
    expect(panel.setIgnoreMouseEvents).not.toHaveBeenCalled();
    expect(panel.loadURL).toHaveBeenCalledOnce();
    hud.dispose();
  });

  it('passes clicks through immediately when collapsing moves the pill away from a stationary cursor', () => {
    const { hud, panel, send, cursor, navigate } = makeInteractiveHud();
    Object.assign(cursor, { x: 798, y: 58 }); // Over expanded Stop but beyond the compact edge.
    send('size', { width: 200, height: 34 });
    expect(panel.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
    navigate(HUD_TOGGLE_COLLAPSE_URL);
    expect(panel.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true });
    expect(panel.loadURL).toHaveBeenCalledOnce();
    hud.dispose();
  });

  it('flushes the latest target once measured and re-shows the same app without another size report', () => {
    const { hud, panel, send, timers, expectState, primary } = makeInteractiveHud();
    const action = makeActiveSnapshot({ label: 'Safari' });
    hud.update(action);
    primary.mockReturnValue({ ...workArea, y: 50 });
    electronMocks.screen.emit('display-metrics-changed');
    expect(panel.getBounds().y).toBe(60);
    expect(panel.showInactive).not.toHaveBeenCalled();
    expect(panel.webContents.send).not.toHaveBeenCalled();
    send('size', { width: 200, height: 34 });
    expectState({ label: 'Controlling Safari' });
    expect(panel.showInactive).toHaveBeenCalledOnce();
    hud.update(makeSnapshot());
    timers.advanceBy(HUD_DEFAULT_LINGER_MS);
    expect(panel.isVisible()).toBe(false);
    hud.update(action);
    expect(panel.showInactive).toHaveBeenCalledTimes(2);
    expect(panel.loadURL).toHaveBeenCalledOnce();
    hud.dispose();
  });

  it('sizes the Linux window to exactly the measured pill without using ignore-mouse-events', () => {
    const { hud, panel, send } = makeInteractiveHud('linux');
    send('size', { width: 245, height: 34 });
    send('interactive', true);
    expect(panel.getBounds()).toEqual({ x: 598, y: 43, width: 245, height: 34 });
    expect(panel.setIgnoreMouseEvents).not.toHaveBeenCalled();
    hud.dispose();
  });

  it('clamps only the visible pill across displays, finishes the drag before hiding, and reclamps on show', () => {
    const { hud, panel, timers, nearest, send, expectState } = makeInteractiveHud();
    send('size', { width: 200, height: 34 });
    send('drag-start', { screenX: 720, screenY: 52 });
    send('drag-move', { dx: 1900, dy: 950 });
    expect(nearest).toHaveBeenLastCalledWith({ x: 2620, y: 1010 });
    expect(panel.getBounds()).toEqual({ x: 2328, y: 658, width: 224, height: 56 });
    hud.update(makeActiveSnapshot({ label: 'Safari' }));
    expectState({ label: 'Controlling Safari' }); // The update is sent while capture is still active.
    expect(panel.loadURL).toHaveBeenCalledOnce();
    hud.update(makeSnapshot());
    timers.advanceBy(HUD_DEFAULT_LINGER_MS);
    expect(hud.isVisible()).toBe(true);
    send('drag-end');
    expect(hud.isVisible()).toBe(false);
    hud.update(makeActiveSnapshot());
    send('size', { width: 200, height: 34 });
    expect(panel.getBounds()).toEqual({ x: 2328, y: 658, width: 224, height: 56 });
    hud.update(makeSnapshot());
    timers.advanceBy(HUD_DEFAULT_LINGER_MS);
    nearest.mockReturnValue(workArea);
    panel.setBounds.mockClear();
    electronMocks.screen.emit('display-removed');
    electronMocks.screen.emit('display-metrics-changed');
    expect(panel.setBounds).not.toHaveBeenCalled();
    hud.update(makeActiveSnapshot());
    expect(panel.getBounds()).toEqual({ x: 1228, y: 658, width: 224, height: 56 });
    hud.dispose();
  });

  it('refreshes hit-testing when display removal moves the HUD or warps the cursor', () => {
    const { hud, panel, nearest, ipc, send, cursor, expectState } = makeInteractiveHud();
    document.body.innerHTML = decodeDataUrlHtml(panel.loadURL.mock.lastCall?.[0] ?? '');
    const pill = document.querySelector<HTMLElement>('.pill');
    const stop = pill?.querySelector('.stop');
    if (!pill || !stop) throw new Error('Missing HUD controls');
    vi.spyOn(pill, 'getBoundingClientRect').mockReturnValue(new DOMRect(12, 8, 200, 34));
    vi.stubGlobal('requestAnimationFrame', vi.fn());
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
      }
    );
    const sendToPreload = vi.mocked(panel.webContents.send);
    setupHud(
      pill,
      {
        send: (channel, payload) => {
          ipc.emit(channel, { sender: panel.webContents }, payload);
        },
        onState: (listener) => {
          sendToPreload.mockImplementation((channel, state) => {
            if (channel === 'desktop-hud:state') listener(state as HudViewState);
          });
        },
      },
      true
    );
    const movePointer = (clientX: number, target: EventTarget = window) => {
      const { x, y } = panel.getBounds();
      Object.assign(cursor, { x: x + clientX, y: y + 25 });
      target.dispatchEvent(
        new PointerEvent('pointermove', { bubbles: true, clientX, clientY: 25 })
      );
    };
    send('drag-start', { screenX: 720, screenY: 52 });
    send('drag-move', { dx: 1900, dy: 950 });
    send('drag-end');
    expect(panel.getBounds()).toMatchObject({ x: 2328, y: 658 });
    movePointer(190, stop);
    expect(panel.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
    sendToPreload.mockClear();

    nearest.mockReturnValue(workArea);
    electronMocks.screen.emit('display-removed');

    expect(panel.getBounds()).toEqual({ x: 1228, y: 658, width: 224, height: 56 });
    expect(panel.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true });
    movePointer(190, stop);
    expect(panel.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
    expectState({ collapsed: false });
    expect(sendToPreload).toHaveBeenCalledOnce();

    electronMocks.screen.emit('display-metrics-changed');
    expect(sendToPreload).toHaveBeenCalledOnce();

    movePointer(1); // Shadow padding, outside the pill.
    expect(panel.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true });
    const bounds = panel.getBounds();
    // macOS can warp the cursor onto the pill without a pointermove.
    Object.assign(cursor, { x: bounds.x + 190, y: bounds.y + 25 });
    electronMocks.screen.emit('display-removed');
    expect(panel.getBounds()).toEqual(bounds);
    expect(panel.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);

    movePointer(1);
    expect(panel.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true });
    expect(sendToPreload).toHaveBeenCalledTimes(2);
    hud.dispose();
  });

  it('reclamps to the updated work area without interrupting an active drag', () => {
    const { hud, panel, nearest, send } = makeInteractiveHud();
    send('size', { width: 200, height: 34 });
    send('drag-start', { screenX: 720, screenY: 52 });
    send('drag-move', { dx: 0, dy: 600 });

    nearest.mockReturnValue({ ...workArea, height: 500 });
    electronMocks.screen.emit('display-metrics-changed');
    expect(panel.getBounds()).toEqual({ x: 608, y: 483, width: 224, height: 56 });
    expect(panel.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);

    send('drag-move', { dx: 100, dy: 100 });
    expect(panel.getBounds()).toEqual({ x: 708, y: 135, width: 224, height: 56 });
    send('drag-end');
    hud.dispose();
  });

  it('unsubscribes from both display events on dispose', () => {
    const { hud, panel } = makeInteractiveHud();
    const { screen } = electronMocks;
    expect(screen.listenerCount('display-removed')).toBe(1);
    expect(screen.listenerCount('display-metrics-changed')).toBe(1);

    hud.dispose();
    expect(screen.emit('display-removed')).toBe(false);
    expect(screen.emit('display-metrics-changed')).toBe(false);
    expect(panel.setBounds).not.toHaveBeenCalled();
  });

  it.each([
    [100, 100],
    [720, 775],
    [1200, 1310],
  ])(
    'keeps the appropriate horizontal anchor and top while collapsing and expanding at x=%s',
    (expandedX, collapsedX) => {
      const { hud, panel, send, navigate } = makeInteractiveHud();
      send('size', { width: 200, height: 34 });
      send('drag-start', { screenX: 720, screenY: 52 });
      send('drag-move', { dx: expandedX - 620, dy: 100 });
      send('drag-end');
      const expanded = panel.getBounds();
      navigate(HUD_TOGGLE_COLLAPSE_URL);
      expect(panel.getBounds()).toEqual({
        x: collapsedX - 12,
        y: expanded.y,
        width: 114,
        height: 52,
      });
      expect(panel.windowOpenHandler?.({ url: HUD_TOGGLE_COLLAPSE_URL })).toEqual({
        action: 'deny',
      });
      expect(panel.getBounds()).toEqual(expanded);
      hud.dispose();
    }
  );

  it('remembers micro mode during linger and between actions, but resets it on Stop and revocation', () => {
    const { hud, timers, onStop, send, expectState, navigate } = makeInteractiveHud();
    const active = makeActiveSnapshot();
    send('size', { width: 200, height: 34 });
    hud.update(makeSnapshot());
    navigate(HUD_TOGGLE_COLLAPSE_URL);
    expectState({ collapsed: true });
    hud.update(makeActiveSnapshot({ label: 'Safari' }));
    expectState({ tooltip: 'MindRoom is controlling Safari · ⌘⇧Esc' });
    hud.update(makeSnapshot());
    timers.advanceBy(HUD_DEFAULT_LINGER_MS);
    hud.update(active);
    send('size', { width: 90, height: 30 });
    expectState({ collapsed: true });
    navigate(HUD_STOP_URL);
    expect(onStop).toHaveBeenCalledOnce();
    hud.update(makeSnapshot({ status: { bridge: { state: 'observe_only' } } }));
    hud.update(active);
    expectState({ collapsed: false });
    navigate(HUD_TOGGLE_COLLAPSE_URL);
    hud.update(makeSnapshot({ helperRunning: false }));
    hud.update(active);
    expectState({ collapsed: false });
    hud.dispose();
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
    expect(html).toContain('Controlling your Mac');
    expect(html).not.toContain('⌘⇧Esc');
    expect(html).toContain(`href="${HUD_STOP_URL}"`);

    const stopNav = { preventDefault: vi.fn() };
    fakeWin.webContentsEmitter.emit('will-navigate', stopNav, HUD_STOP_URL);
    expect(stopNav.preventDefault).toHaveBeenCalledTimes(1);
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(unregisterStopShortcut).not.toHaveBeenCalled();
  });

  it.each([
    [`${'a'.repeat(36)}📱abcd`, `${'a'.repeat(36)}📱...`],
    ['Bad\uD800 name\uDC00', 'Bad� name�'],
  ])('loads a valid HUD data URL for a target named %s', (label, expected) => {
    const panel = makeFakeHudWindow();
    const hud = createDesktopControlHud({
      onStop: vi.fn(),
      createWindow: () => panel,
      platform: 'darwin',
    });
    hud.update(makeActiveSnapshot({ label }));
    const html = decodeDataUrlHtml(panel.loadURL.mock.lastCall?.[0] ?? '');
    expect(html).toContain(`>Controlling ${expected}</span>`);
    hud.dispose();
  });

  it.each(['reject', 'throw'] as const)(
    'recreates the HUD when initial loadURL fails (%s)',
    async (mode) => {
      const failed = makeFakeHudWindow();
      const recovery = makeFakeHudWindow();
      const ipc = new EventEmitter();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const error = new Error('HUD load failed');
      failed.loadURL.mockImplementationOnce(() => {
        if (mode === 'throw') throw error;
        return Promise.reject(error);
      });
      const createWindow = vi.fn(() => recovery).mockReturnValueOnce(failed);
      const registerStopShortcut = vi.fn(() => true);
      const unregisterStopShortcut = vi.fn();
      const hud = createDesktopControlHud({
        onStop: vi.fn(),
        createWindow,
        ipcMain: ipc,
        preload: '/app/hudPreload.cjs',
        platform: 'darwin',
        registerStopShortcut,
        unregisterStopShortcut,
      });
      try {
        const action = makeActiveSnapshot();
        hud.update(action);
        await vi.waitFor(() => expect(failed.destroy).toHaveBeenCalledOnce());
        expect(failed.showInactive).not.toHaveBeenCalled();
        expect(unregisterStopShortcut).toHaveBeenCalledOnce();
        expect(hud.isVisible()).toBe(false);
        expect(warn).toHaveBeenCalledWith('[desktop control HUD] Could not load:', error);

        hud.update(action);
        ipc.emit('desktop-hud:size', { sender: recovery.webContents }, { width: 200, height: 34 });
        expect(createWindow).toHaveBeenCalledTimes(2);
        expect(registerStopShortcut).toHaveBeenCalledTimes(2);
        expect(recovery.loadURL).toHaveBeenCalledOnce();
        expect(recovery.showInactive).toHaveBeenCalledOnce();
        expect(hud.isVisible()).toBe(true);
      } finally {
        hud.dispose();
        warn.mockRestore();
      }
    }
  );

  it('destroys the panel after renderer loss and shows a fresh one on the next active update', () => {
    const dead = makeFakeHudWindow();
    const replacement = makeFakeHudWindow();
    const createWindow = vi.fn(() => replacement).mockReturnValueOnce(dead);
    const unregisterStopShortcut = vi.fn();
    const ipc = new EventEmitter();
    const hud = createDesktopControlHud({
      onStop: vi.fn(),
      createWindow,
      platform: 'darwin',
      registerStopShortcut: () => true,
      unregisterStopShortcut,
      preload: '/app/hudPreload.cjs',
      ipcMain: ipc,
    });
    const action = makeActiveSnapshot();
    const measure = (panel: DesktopControlHudWindow) =>
      ipc.emit('desktop-hud:size', { sender: panel.webContents }, { width: 200, height: 34 });
    hud.update(action);
    measure(dead);
    expect(dead.showInactive).toHaveBeenCalledOnce();
    dead.webContentsEmitter.emit('render-process-gone');
    expect(dead.destroy).toHaveBeenCalledOnce();
    expect(unregisterStopShortcut).toHaveBeenCalledOnce();
    expect(hud.isVisible()).toBe(false);

    hud.update(action);
    expect(createWindow).toHaveBeenCalledTimes(2);
    expect(replacement.loadURL).toHaveBeenCalledOnce();
    measure(replacement);
    dead.webContentsEmitter.emit('render-process-gone');
    expect(replacement.destroy).not.toHaveBeenCalled();
    expect(replacement.showInactive).toHaveBeenCalledOnce();
    expect(hud.isVisible()).toBe(true);
    hud.dispose();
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
