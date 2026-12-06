import { withTestAccount } from '../../src/app/lib/desktopAccessTestFixtures';
import type { ScopedDesktopAccess } from '../../src/app/lib/desktopAccessStatus';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopAccountKey } from '../../src/app/lib/desktopAccountKey';
import type {
  DesktopAccessActiveAction,
  DesktopAccessHelperStatus,
  DesktopAccessSnapshot,
} from '../../src/app/lib/desktopBridge';

import { createDesktopControlHud, HUD_DEFAULT_LINGER_MS } from './desktopControlHud';
import { deriveDesktopControlHudState, HUD_STOP_ACCELERATOR } from './desktopControlHudView';
import type { StartNativeHud } from './nativeControlHud';

const globalShortcut = vi.hoisted(() => ({
  register: vi.fn<(accelerator: string, cb: () => void) => boolean>(() => true),
  unregister: vi.fn(),
}));
vi.mock('electron', () => ({ globalShortcut }));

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

const makeNative = (pid = 321) => ({
  show: vi.fn(),
  hide: vi.fn(),
  dispose: vi.fn(),
  pid: () => pid,
});
const makeHud = () => {
  const native = makeNative();
  const startNativeHud = vi.fn<StartNativeHud>().mockReturnValue(native);
  const onStop = vi.fn();
  const hud = createDesktopControlHud({ platform: 'darwin', startNativeHud, onStop });
  const callbacks = (index = 0) => {
    const value = startNativeHud.mock.calls[index]?.[0];
    if (!value) throw new Error('expected native HUD to start');
    return value;
  };
  return { hud, native, startNativeHud, onStop, callbacks };
};

describe('createDesktopControlHud', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    globalShortcut.register.mockReset().mockReturnValue(true);
    globalShortcut.unregister.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('lazily starts, publishes compact state, defers hiding during a drag, and reuses the child', () => {
    const { hud, native, startNativeHud, onStop, callbacks } = makeHud();
    hud.update(makeSnapshot());
    expect(startNativeHud).not.toHaveBeenCalled();
    expect(hud.controlHudPid()).toBeUndefined();
    const active = makeActiveSnapshot({ label: 'Notes' });
    hud.update(active);
    const { onEvent } = callbacks();
    expect(hud.controlHudPid()).toBe(321);
    expect(native.show).toHaveBeenLastCalledWith({
      label: 'Controlling Notes',
      stopHint: '⌘⇧Esc',
      collapsed: false,
      ariaLabel: 'MindRoom is controlling Notes',
      tooltip: '',
    });
    onEvent('toggle-collapse');
    expect(native.show).toHaveBeenLastCalledWith(
      expect.objectContaining({ collapsed: true, tooltip: 'MindRoom is controlling Notes · ⌘⇧Esc' })
    );
    onEvent('drag-start');
    hud.update(makeSnapshot());
    vi.advanceTimersByTime(HUD_DEFAULT_LINGER_MS);
    expect(native.hide).not.toHaveBeenCalled();
    expect(globalShortcut.unregister).not.toHaveBeenCalled();
    onEvent('stop');
    expect(onStop).toHaveBeenCalledOnce();
    onEvent('drag-end');
    expect(native.hide).toHaveBeenCalledOnce();
    expect(globalShortcut.unregister).toHaveBeenCalledWith(HUD_STOP_ACCELERATOR);
    expect(hud.controlHudPid()).toBe(321);
    onEvent('stop');
    expect(onStop).toHaveBeenCalledOnce();

    hud.update(active);
    expect(native.show).toHaveBeenLastCalledWith(expect.objectContaining({ collapsed: true }));
    onEvent('toggle-collapse');
    expect(native.show).toHaveBeenLastCalledWith(
      expect.objectContaining({ collapsed: false, tooltip: '' })
    );
    onEvent('toggle-collapse');
    hud.update(makeSnapshot({ helperRunning: false }));
    expect(native.hide).toHaveBeenCalledTimes(2);
    hud.update(active);
    expect(native.show).toHaveBeenLastCalledWith(expect.objectContaining({ collapsed: false }));
    expect(startNativeHud).toHaveBeenCalledOnce();
    hud.dispose();
  });

  it('cancels linger when another target starts, without re-registering Stop', () => {
    const { hud, native } = makeHud();
    hud.update(makeActiveSnapshot({ label: 'Notes' }));
    hud.update(makeSnapshot());
    vi.advanceTimersByTime(HUD_DEFAULT_LINGER_MS - 1);
    hud.update(makeActiveSnapshot({ label: 'Safari' }));
    vi.advanceTimersByTime(HUD_DEFAULT_LINGER_MS);
    expect(native.hide).not.toHaveBeenCalled();
    expect(globalShortcut.register).toHaveBeenCalledExactlyOnceWith(
      HUD_STOP_ACCELERATOR,
      expect.any(Function)
    );
    expect(native.show).toHaveBeenLastCalledWith(
      expect.objectContaining({ label: 'Controlling Safari' })
    );
    hud.update(makeSnapshot());
    vi.advanceTimersByTime(HUD_DEFAULT_LINGER_MS);
    expect(native.hide).toHaveBeenCalledOnce();
    expect(globalShortcut.unregister).toHaveBeenCalledOnce();
    hud.dispose();
  });

  it('keeps the global Stop shortcut after helper failure and retries only in the next session', () => {
    const { hud, native, startNativeHud, onStop, callbacks } = makeHud();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const recovered = makeNative(654);
    startNativeHud.mockReturnValueOnce(native).mockReturnValueOnce(recovered);
    const active = makeActiveSnapshot();
    hud.update(active);
    const stop = globalShortcut.register.mock.lastCall?.[1];
    if (!stop) throw new Error('expected the global Stop handler');
    const failed = callbacks();
    failed.onFailure(new Error('helper exited'));
    expect(warn).toHaveBeenCalledOnce();
    expect(native.dispose).toHaveBeenCalledOnce();
    expect(hud.controlHudPid()).toBeUndefined();
    expect(globalShortcut.unregister).not.toHaveBeenCalled();
    stop();
    expect(onStop).toHaveBeenCalledOnce();
    hud.update(active);
    hud.update(makeSnapshot());
    hud.update(active);
    expect(startNativeHud).toHaveBeenCalledOnce();
    expect(globalShortcut.register).toHaveBeenCalledOnce();

    hud.update(makeSnapshot());
    vi.advanceTimersByTime(HUD_DEFAULT_LINGER_MS);
    expect(globalShortcut.unregister).toHaveBeenCalledOnce();
    stop();
    expect(onStop).toHaveBeenCalledOnce();
    hud.update(active);
    expect(startNativeHud).toHaveBeenCalledTimes(2);
    expect(hud.controlHudPid()).toBe(654);
    expect(recovered.show).toHaveBeenCalledOnce();
    failed.onEvent('stop');
    failed.onFailure(new Error('late callback'));
    expect(onStop).toHaveBeenCalledOnce();
    expect(hud.controlHudPid()).toBe(654);
    hud.dispose();
  });

  it('ends an expired drag linger if the helper exits before emitting drag-end', () => {
    const { hud, native, callbacks } = makeHud();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    hud.update(makeActiveSnapshot());
    callbacks().onEvent('drag-start');
    hud.update(makeSnapshot());
    vi.advanceTimersByTime(HUD_DEFAULT_LINGER_MS);
    expect(globalShortcut.unregister).not.toHaveBeenCalled();
    callbacks().onFailure(new Error('helper exited mid-drag'));
    expect(globalShortcut.unregister).toHaveBeenCalledOnce();
    expect(native.hide).not.toHaveBeenCalled();
    expect(hud.controlHudPid()).toBeUndefined();
    hud.dispose();
  });

  it('keeps global Stop usable if there is no native executable', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const onStop = vi.fn();
    const hud = createDesktopControlHud({
      platform: 'darwin',
      onStop,
      nativeBinaryPath: '/nonexistent/mindroom-control-hud',
    });
    hud.update(makeActiveSnapshot());
    expect(warn).toHaveBeenCalledOnce();
    expect(hud.controlHudPid()).toBeUndefined();
    expect(globalShortcut.unregister).not.toHaveBeenCalled();
    const stop = globalShortcut.register.mock.lastCall?.[1];
    stop?.();
    expect(onStop).toHaveBeenCalledOnce();
    hud.dispose();
    expect(globalShortcut.unregister).toHaveBeenCalledOnce();
  });

  it.each([false, 'throws'])(
    'keeps native Stop usable if shortcut registration %s',
    (registration) => {
      globalShortcut.register.mockImplementation(() => {
        if (registration === 'throws') throw new Error('could not register');
        return false;
      });
      const { hud, native, onStop, callbacks } = makeHud();
      hud.update(makeActiveSnapshot({ label: 'Notes' }));
      expect(native.show).toHaveBeenLastCalledWith(expect.objectContaining({ stopHint: '' }));
      callbacks().onEvent('toggle-collapse');
      expect(native.show).toHaveBeenLastCalledWith(
        expect.objectContaining({ tooltip: 'MindRoom is controlling Notes' })
      );
      callbacks().onEvent('stop');
      expect(onStop).toHaveBeenCalledOnce();
      hud.dispose();
      expect(globalShortcut.unregister).not.toHaveBeenCalled();
    }
  );

  it('disposes the child, cancels linger and ignores callbacks or updates after disposal', () => {
    const { hud, native, onStop, callbacks } = makeHud();
    hud.update(makeActiveSnapshot());
    hud.update(makeSnapshot());
    expect(vi.getTimerCount()).toBe(1);
    hud.dispose();
    hud.dispose();
    expect(hud.controlHudPid()).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    expect(native.dispose).toHaveBeenCalledOnce();
    expect(globalShortcut.unregister).toHaveBeenCalledOnce();
    callbacks().onEvent('stop');
    hud.update(makeActiveSnapshot());
    expect(onStop).not.toHaveBeenCalled();
    expect(native.show).toHaveBeenCalledOnce();
  });
});
