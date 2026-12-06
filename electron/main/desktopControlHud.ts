import { globalShortcut } from 'electron';
import type { DesktopAccessSnapshot } from '../../src/app/lib/desktopBridge';
import {
  HUD_STOP_ACCELERATOR,
  deriveDesktopControlHudState,
  hasDesktopControlHudAuthority,
  makeHudViewState,
} from './desktopControlHudView';
import { startNativeControlHud, type StartNativeHud } from './nativeControlHud';

export const HUD_DEFAULT_LINGER_MS = 1500;

type DesktopControlHudOptions = {
  onStop: () => void;
  platform?: NodeJS.Platform;
  lingerMs?: number;
  appNamesById?: Readonly<Record<string, string>>;
  nativeBinaryPath?: string;
  nativeIconPath?: string;
  startNativeHud?: StartNativeHud;
  registerStopShortcut?: (handler: () => void) => boolean;
  unregisterStopShortcut?: () => void;
};

export type DesktopControlHudHandle = {
  update(snapshot: DesktopAccessSnapshot): void;
  dispose(): void;
  controlHudPid(): number | undefined;
};

type Connection = { hud?: ReturnType<StartNativeHud> };

export const createDesktopControlHud = ({
  onStop,
  platform = process.platform,
  lingerMs = HUD_DEFAULT_LINGER_MS,
  appNamesById,
  nativeBinaryPath,
  nativeIconPath,
  startNativeHud = nativeBinaryPath
    ? (callbacks) => startNativeControlHud(nativeBinaryPath, nativeIconPath, callbacks)
    : undefined,
  registerStopShortcut = (cb) => globalShortcut.register(HUD_STOP_ACCELERATOR, cb),
  unregisterStopShortcut = () => globalShortcut.unregister(HUD_STOP_ACCELERATOR),
}: DesktopControlHudOptions): DesktopControlHudHandle => {
  let connection: Connection | undefined;
  // The session (including linger) owns the Stop shortcut even if no panel is available.
  let active = false;
  let shortcutRegistered = false;
  let collapsed = false;
  let nativeDragging = false;
  let lingerExpired = false;
  let lingerTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let label = '';
  let stopHint = '';

  const clearLinger = () => {
    clearTimeout(lingerTimer);
    lingerTimer = undefined;
    lingerExpired = false;
  };
  const releaseStopShortcut = () => {
    if (!shortcutRegistered) return;
    shortcutRegistered = false;
    try {
      unregisterStopShortcut();
    } catch {
      // Electron may have already torn down shortcuts during quit.
    }
  };
  const hideAndRelease = () => {
    clearLinger();
    const wasActive = active;
    active = false;
    nativeDragging = false;
    releaseStopShortcut();
    if (wasActive) connection?.hud?.hide();
  };
  const scheduleLingerHide = () => {
    if (lingerTimer !== undefined || lingerExpired) return;
    const expire = () => {
      lingerTimer = undefined;
      if (nativeDragging) lingerExpired = true;
      else hideAndRelease();
    };
    if (Number.isFinite(lingerMs) && lingerMs > 0) lingerTimer = setTimeout(expire, lingerMs);
    else expire();
  };
  const handleStopTrigger = () => {
    if (active) onStop();
  };
  const failNative = (attempt: Connection, error: unknown) => {
    if (connection !== attempt) return;
    connection = undefined;
    nativeDragging = false;
    console.warn('[desktop control HUD] Native HUD unavailable:', error);
    if (lingerExpired) hideAndRelease();
    attempt.hud?.dispose();
  };
  const showNative = (attempt: Connection) => {
    try {
      attempt.hud?.show(makeHudViewState(label, stopHint, collapsed));
    } catch (error) {
      failNative(attempt, error);
    }
  };
  const connectNative = () => {
    if (!startNativeHud) return;
    const attempt: Connection = {};
    connection = attempt;
    try {
      const hud = startNativeHud({
        onFailure: (error) => failNative(attempt, error),
        onEvent: (event) => {
          if (connection !== attempt || !active) return;
          if (event === 'stop') handleStopTrigger();
          if (event === 'toggle-collapse') {
            collapsed = !collapsed;
            showNative(attempt);
          }
          if (event === 'drag-start') nativeDragging = true;
          if (event === 'drag-end' && nativeDragging) {
            nativeDragging = false;
            if (lingerExpired) hideAndRelease();
          }
        },
      });
      if (connection === attempt) attempt.hud = hud;
      else hud.dispose();
    } catch (error) {
      failNative(attempt, error);
    }
  };

  const update = (snapshot: DesktopAccessSnapshot) => {
    if (platform !== 'darwin' || disposed) return;
    const next = deriveDesktopControlHudState(snapshot, { platform, appNamesById });
    if (!next.visible) {
      const hasAuthority = hasDesktopControlHudAuthority(snapshot);
      if (!hasAuthority) collapsed = false;
      if (active && hasAuthority) scheduleLingerHide();
      else hideAndRelease();
      return;
    }
    clearLinger();
    if (!active) {
      active = true;
      try {
        shortcutRegistered = registerStopShortcut(handleStopTrigger);
      } catch {
        shortcutRegistered = false;
      }
      // Try at most once per session; rapid actions/status updates must not cause a crash loop.
      if (!connection) connectNative();
    }
    label = next.label;
    stopHint = shortcutRegistered ? next.stopHint : '';
    if (connection) showNative(connection);
  };

  const dispose = () => {
    disposed = true;
    active = false;
    clearLinger();
    releaseStopShortcut();
    const hud = connection?.hud;
    connection = undefined;
    hud?.dispose();
  };

  return { update, dispose, controlHudPid: () => connection?.hud?.pid() };
};
