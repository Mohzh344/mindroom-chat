import { BrowserWindow, globalShortcut, screen } from 'electron';
import type {
  DesktopAccessActiveAction,
  DesktopAccessSnapshot,
} from '../../src/app/lib/desktopBridge';

export const HUD_STOP_URL = 'https://stop.mindroom-hud.invalid/';
export const HUD_STOP_ACCELERATOR = 'CommandOrControl+Shift+Escape';
export const HUD_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'";
export const HUD_DEFAULT_LINGER_MS = 1500;

const PRIMARY_SCREEN = 'primary-screen';
const HIDDEN_STATE = { visible: false, label: '', stopHint: '' } as const;
// Keep the 36px pill 18px below the work area's top edge, with room for its CSS shadow.
const HUD_LAYOUT = { height: 74, minWidth: 304, maxWidth: 664, topOffset: 4, maxAppLen: 40 };

export type DesktopControlHudState = { visible: boolean; label: string; stopHint: string };
export type DesktopControlHudBounds = Electron.Rectangle;
export type DesktopControlHudTimer = ReturnType<typeof globalThis.setTimeout> | number;

export type DesktopControlHudWindow = {
  readonly webContents: {
    setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' }): void;
    on(
      event: 'will-navigate',
      listener: (event: { preventDefault(): void; url?: string }, url: string) => void
    ): unknown;
  };
  isDestroyed(): boolean;
  isVisible(): boolean;
  showInactive(): void;
  hide(): void;
  destroy(): void;
  setBounds(bounds: DesktopControlHudBounds): void;
  setAlwaysOnTop(flag: boolean, level?: 'floating'): void;
  setVisibleOnAllWorkspaces(
    visible: boolean,
    options?: Electron.VisibleOnAllWorkspacesOptions
  ): void;
  loadURL(url: string): Promise<void> | void;
  on(event: 'closed', listener: () => void): unknown;
};

export type DesktopControlHudOptions = {
  onStop: () => void;
  platform?: NodeJS.Platform;
  enabled?: boolean;
  lingerMs?: number;
  appNamesById?: Readonly<Record<string, string>>;
  createWindow?: (options: Electron.BrowserWindowConstructorOptions) => DesktopControlHudWindow;
  registerStopShortcut?: (callback: () => void) => boolean;
  unregisterStopShortcut?: () => void;
  getPrimaryDisplayWorkArea?: () => DesktopControlHudBounds;
  setTimeout?: (callback: () => void, ms: number) => DesktopControlHudTimer;
  clearTimeout?: (handle: DesktopControlHudTimer) => void;
};

export type DesktopControlHudHandle = {
  update(snapshot: DesktopAccessSnapshot): void;
  dispose(): void;
  isVisible(): boolean;
};

const HTML_ESCAPE: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (ch) => HTML_ESCAPE[ch] ?? ch);

const clampName = (name: string): string =>
  name.length > HUD_LAYOUT.maxAppLen
    ? `${name.slice(0, HUD_LAYOUT.maxAppLen - 3).trimEnd()}...`
    : name;

const formatAppTargetName = (
  appId: string,
  appNamesById?: Readonly<Record<string, string>>
): string | undefined => {
  const trimmed = appId.trim();
  if (!trimmed || trimmed === PRIMARY_SCREEN) return undefined;
  const known = appNamesById?.[trimmed]?.trim();
  if (known) return clampName(known);
  const withoutExt = (trimmed.split(/[/\\]/).pop() ?? trimmed).replace(/\.app$/i, '');
  const segment = withoutExt.includes('.')
    ? withoutExt.split('.').filter(Boolean).pop()
    : withoutExt;
  const cleaned = segment?.trim() ?? '';
  if (!cleaned) return undefined;
  const display = /^[a-z][a-z0-9-]*$/.test(cleaned)
    ? `${cleaned.charAt(0).toUpperCase()}${cleaned.slice(1)}`
    : cleaned;
  return clampName(display);
};

const stopHintForPlatform = (platform: NodeJS.Platform): string =>
  platform === 'darwin' ? '⌘⇧Esc to stop' : 'Ctrl+Shift+Esc to stop';

const hasActiveControlAuthority = (snapshot: DesktopAccessSnapshot): boolean => {
  const status = snapshot.status;
  if (
    snapshot.availability !== 'available' ||
    !snapshot.helperRunning ||
    !status?.config.enabled ||
    status.bridge.state !== 'control'
  ) {
    return false;
  }
  if (status.authority.control_available) return true;
  return Object.values(status.authority.controllers).some((entry) => entry.control_available);
};

const hasActiveAction = (
  activeAction: DesktopAccessActiveAction | null | undefined
): activeAction is DesktopAccessActiveAction => {
  if (activeAction === null || activeAction === undefined) return false;
  if (typeof activeAction === 'string') return activeAction.trim().length > 0;
  return typeof activeAction === 'object' && !Array.isArray(activeAction);
};

const extractActiveActionTarget = (
  activeAction: DesktopAccessActiveAction,
  appNamesById?: Readonly<Record<string, string>>
): string | undefined => {
  if (typeof activeAction !== 'object') return undefined;
  const label = typeof activeAction.label === 'string' ? activeAction.label.trim() : '';
  if (label && label !== PRIMARY_SCREEN) return clampName(label);
  const appId = typeof activeAction.app_id === 'string' ? activeAction.app_id : '';
  return appId ? formatAppTargetName(appId, appNamesById) : undefined;
};

export const deriveDesktopControlHudState = (
  snapshot: DesktopAccessSnapshot,
  options?: { platform?: NodeJS.Platform; appNamesById?: Readonly<Record<string, string>> }
): DesktopControlHudState => {
  const status = snapshot.status;
  if (!status || !hasActiveControlAuthority(snapshot)) {
    return { ...HIDDEN_STATE };
  }
  const activeAction = status.bridge.active_action;
  if (!hasActiveAction(activeAction)) {
    return { ...HIDDEN_STATE };
  }
  const platform = options?.platform ?? process.platform;
  const activeControllers = Object.values(status.authority.controllers).filter(
    (entry) => entry.control_available
  );
  const isComputerScope =
    activeControllers.length > 0
      ? activeControllers.some((entry) => entry.control_scope === 'computer')
      : status.authority.control_scope === 'computer';
  const allowedApps = [
    ...new Set(status.config.allowed_app_ids.map((id) => id.trim()).filter(Boolean)),
  ];
  const singleAppId =
    !isComputerScope && allowedApps.length === 1 && allowedApps[0] !== PRIMARY_SCREEN
      ? allowedApps[0]
      : undefined;
  const target =
    extractActiveActionTarget(activeAction, options?.appNamesById) ??
    (singleAppId ? formatAppTargetName(singleAppId, options?.appNamesById) : undefined) ??
    (platform === 'darwin' ? 'your Mac' : 'this computer');
  return {
    visible: true,
    label: `MindRoom is controlling ${target}`,
    stopHint: stopHintForPlatform(platform),
  };
};

const HUD_STYLES = `*{box-sizing:border-box;-webkit-app-region:no-drag}html{margin:0;padding:0;width:100%;height:100%;background:transparent;overflow:hidden}body{margin:0;padding:14px 20px 24px;width:100%;height:100%;background:transparent;overflow:hidden;display:flex;align-items:flex-start;justify-content:center;user-select:none;-webkit-user-select:none;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",system-ui,sans-serif}.pill{display:inline-flex;align-items:center;gap:8px;max-width:100%;padding-block:5px;padding-inline:12px 6px;border-radius:999px;background:rgba(22,24,29,.84);color:rgba(248,250,252,.96);border:1px solid rgba(255,255,255,.15);backdrop-filter:blur(18px) saturate(160%);-webkit-backdrop-filter:blur(18px) saturate(160%);box-shadow:0 4px 12px rgba(0,0,0,.28),0 1px 2px rgba(0,0,0,.2)}.dot{width:8px;height:8px;border-radius:50%;flex-shrink:0;background:#ef4444;box-shadow:0 0 0 3px rgba(239,68,68,.26);animation:pulse 1.8s ease-in-out infinite}.label{font-size:12.5px;font-weight:550;line-height:16px;letter-spacing:-.01em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.sep,.hint{font-size:12px;font-weight:500;line-height:16px;white-space:nowrap;flex-shrink:0;color:rgba(203,213,225,.78)}.stop{display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;margin-inline-start:2px;padding-block:4px;padding-inline:11px;border-radius:999px;background:#dc2626;color:#fff;font-size:12px;font-weight:600;line-height:16px;text-decoration:none;cursor:pointer;transition:background-color .12s ease}.stop:hover{background:#ef4444}.stop:active{background:#b91c1c}@keyframes pulse{0%,100%{opacity:1}50%{opacity:.55}}@media (prefers-color-scheme:light){.pill{background:rgba(255,255,255,.88);color:rgba(15,23,42,.94);border-color:rgba(15,23,42,.12);box-shadow:0 4px 12px rgba(15,23,42,.14),0 1px 2px rgba(15,23,42,.08)}.sep,.hint{color:rgba(51,65,85,.78)}}@media (prefers-reduced-motion:reduce){.dot{animation:none}}`;

export const buildDesktopControlHudHtml = (label: string, stopHint: string): string => {
  const hint = stopHint
    ? `<span class="sep" aria-hidden="true">&#183;</span><span class="hint">${escapeHtml(stopHint)}</span>`
    : '';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="${HUD_CSP}"><style>${HUD_STYLES}</style></head><body><div class="pill" role="status" aria-live="polite"><span class="dot" aria-hidden="true"></span><span class="label">${escapeHtml(label)}</span>${hint}<a class="stop" href="${HUD_STOP_URL}" role="button" draggable="false">Stop</a></div></body></html>`;
};

const computeHudBounds = (
  workArea: DesktopControlHudBounds,
  label: string,
  stopHint: string
): DesktopControlHudBounds => {
  const chars = label.length + (stopHint ? stopHint.length + 3 : 0);
  const maxWidth = Math.max(200, Math.min(HUD_LAYOUT.maxWidth, workArea.width - 24));
  const width = Math.min(maxWidth, Math.max(HUD_LAYOUT.minWidth, Math.round(156 + chars * 7.2)));
  return {
    x: Math.round(workArea.x + Math.max(0, (workArea.width - width) / 2)),
    y: Math.round(workArea.y + HUD_LAYOUT.topOffset),
    width,
    height: HUD_LAYOUT.height,
  };
};

const boundsKeyOf = (b: DesktopControlHudBounds): string => `${b.x},${b.y},${b.width},${b.height}`;

export const createDesktopControlHud = ({
  onStop,
  platform = process.platform,
  enabled = true,
  lingerMs = HUD_DEFAULT_LINGER_MS,
  appNamesById,
  createWindow = (opts) => new BrowserWindow(opts),
  registerStopShortcut = (cb) => globalShortcut.register(HUD_STOP_ACCELERATOR, cb),
  unregisterStopShortcut = () => globalShortcut.unregister(HUD_STOP_ACCELERATOR),
  getPrimaryDisplayWorkArea = () => screen.getPrimaryDisplay().workArea,
  setTimeout: scheduleTimeout = (cb, ms) => globalThis.setTimeout(cb, ms),
  clearTimeout: cancelTimeout = (handle) => globalThis.clearTimeout(handle),
}: DesktopControlHudOptions): DesktopControlHudHandle => {
  const effectiveLingerMs = Number.isFinite(lingerMs) && lingerMs > 0 ? lingerMs : 0;
  let win: DesktopControlHudWindow | undefined;
  let visible = false;
  let shortcutRegistered = false;
  let disposed = false;
  let lastRenderKey = '';
  let lastBoundsKey = '';
  let lingerTimer: DesktopControlHudTimer | undefined;

  const getWindow = () => (win && !win.isDestroyed() ? win : undefined);
  const resetWindowState = (): void => {
    win = undefined;
    lastRenderKey = '';
    lastBoundsKey = '';
  };

  const clearLingerTimer = (): void => {
    if (lingerTimer === undefined) return;
    const handle = lingerTimer;
    lingerTimer = undefined;
    try {
      cancelTimeout(handle);
    } catch {
      // Ignore timer teardown errors during cleanup.
    }
  };

  const releaseStopShortcut = (): void => {
    if (!shortcutRegistered) return;
    shortcutRegistered = false;
    try {
      unregisterStopShortcut();
    } catch {
      // Ignore shortcut teardown errors during quit or headless cleanup.
    }
  };

  const hideAndRelease = (): void => {
    clearLingerTimer();
    visible = false;
    releaseStopShortcut();
    const panel = getWindow();
    if (panel?.isVisible()) panel.hide();
  };

  const scheduleLingerHide = (): void => {
    if (lingerTimer !== undefined) return;
    if (effectiveLingerMs <= 0) {
      hideAndRelease();
      return;
    }
    let firedSynchronously = false;
    let scheduled = false;
    const timerHandle = scheduleTimeout(() => {
      if (!scheduled) {
        firedSynchronously = true;
      } else if (lingerTimer !== timerHandle) {
        return;
      }
      lingerTimer = undefined;
      if (!disposed && visible) {
        hideAndRelease();
      }
    }, effectiveLingerMs);
    scheduled = true;
    if (!firedSynchronously) {
      lingerTimer = timerHandle;
    }
  };

  const handleStopTrigger = (): void => {
    if (disposed || !visible) return;
    hideAndRelease();
    onStop();
  };

  const ensureWindow = (bounds: DesktopControlHudBounds): DesktopControlHudWindow => {
    const existing = getWindow();
    if (existing) return existing;
    const panel = createWindow({
      ...bounds,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      focusable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: true,
      acceptFirstMouse: true,
      show: false,
      ...(platform === 'darwin' ? { type: 'panel' as const, roundedCorners: false } : {}),
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
      },
    });
    win = panel;
    lastRenderKey = '';
    lastBoundsKey = boundsKeyOf(bounds);

    if (platform === 'darwin') panel.setAlwaysOnTop(true, 'floating');
    else panel.setAlwaysOnTop(true);
    panel.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });

    const triggerIfStop = (url: string): void => {
      if (!panel.isDestroyed() && url === HUD_STOP_URL) handleStopTrigger();
    };
    panel.webContents.setWindowOpenHandler(({ url }) => {
      triggerIfStop(url);
      return { action: 'deny' };
    });
    panel.webContents.on('will-navigate', (event, url) => {
      event.preventDefault();
      triggerIfStop(typeof url === 'string' ? url : (event.url ?? ''));
    });
    panel.on('closed', () => {
      if (win !== panel) return;
      resetWindowState();
      if (visible || lingerTimer !== undefined) hideAndRelease();
    });
    return panel;
  };

  const update = (snapshot: DesktopAccessSnapshot): void => {
    if (!enabled || disposed) return;
    const next = deriveDesktopControlHudState(snapshot, { platform, appNamesById });
    if (!next.visible) {
      if (visible && hasActiveControlAuthority(snapshot)) {
        scheduleLingerHide();
      } else {
        hideAndRelease();
      }
      return;
    }
    clearLingerTimer();
    if (!visible) {
      try {
        shortcutRegistered = registerStopShortcut(handleStopTrigger);
      } catch {
        shortcutRegistered = false;
      }
      visible = true;
    }
    const stopHint = shortcutRegistered ? next.stopHint : '';
    try {
      const bounds = computeHudBounds(getPrimaryDisplayWorkArea(), next.label, stopHint);
      const panel = ensureWindow(bounds);
      const nextBoundsKey = boundsKeyOf(bounds);
      if (nextBoundsKey !== lastBoundsKey) {
        panel.setBounds(bounds);
        lastBoundsKey = nextBoundsKey;
      }
      const nextRenderKey = `${next.label}\0${stopHint}`;
      if (nextRenderKey !== lastRenderKey) {
        lastRenderKey = nextRenderKey;
        const html = buildDesktopControlHudHtml(next.label, stopHint);
        const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
        void Promise.resolve(panel.loadURL(dataUrl)).catch(() => undefined);
      }
      if (!panel.isVisible()) panel.showInactive();
    } catch (error) {
      console.warn('[desktop control HUD] Could not display:', error);
      hideAndRelease();
    }
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    clearLingerTimer();
    visible = false;
    try {
      getWindow()?.destroy();
    } finally {
      resetWindowState();
      releaseStopShortcut();
    }
  };

  return { update, dispose, isVisible: () => visible };
};
