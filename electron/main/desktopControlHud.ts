import { BrowserWindow, globalShortcut, ipcMain, screen } from 'electron';
import type { DesktopAccessSnapshot } from '../../src/app/lib/desktopBridge';
import { isPointInsidePill, shadowPadding } from '../hudGeometry';
import {
  HUD_STOP_URL,
  HUD_TOGGLE_COLLAPSE_URL,
  buildDesktopControlHudHtml,
  deriveDesktopControlHudState,
  hasDesktopControlHudAuthority,
  makeHudViewState,
  type HudViewState,
} from './desktopControlHudView';

export {
  HUD_CSP,
  HUD_STOP_URL,
  HUD_TOGGLE_COLLAPSE_URL,
  buildDesktopControlHudHtml,
  deriveDesktopControlHudState,
  type DesktopControlHudState,
} from './desktopControlHudView';

export const HUD_STOP_ACCELERATOR = 'CommandOrControl+Shift+Escape';
export const HUD_DEFAULT_LINGER_MS = 1500;

const EXPANDED_SIZE = { width: 280, height: 34 }; // Hidden until measured by the preload.
const COLLAPSED_SIZE = { width: 90, height: 30 };
const TOP_OFFSET = 18;
export type DesktopControlHudBounds = Electron.Rectangle;
export type DesktopControlHudTimer = ReturnType<typeof globalThis.setTimeout> | number;

export type DesktopControlHudWindow = {
  readonly webContents: {
    send(channel: string, ...args: unknown[]): void;
    setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' }): void;
    on(
      event: 'will-navigate',
      listener: (event: { preventDefault(): void; url?: string }, url: string) => void
    ): unknown;
    on(event: 'render-process-gone', listener: () => void): unknown;
  };
  isDestroyed(): boolean;
  isVisible(): boolean;
  showInactive(): void;
  hide(): void;
  destroy(): void;
  getBounds(): DesktopControlHudBounds;
  setBounds(bounds: DesktopControlHudBounds): void;
  setIgnoreMouseEvents(ignore: boolean, options?: { forward?: boolean }): void;
  setAlwaysOnTop(flag: boolean, level?: 'floating'): void;
  setVisibleOnAllWorkspaces(
    visible: boolean,
    options?: Electron.VisibleOnAllWorkspacesOptions
  ): void;
  loadURL(url: string): Promise<void> | void;
  on(event: 'closed', listener: () => void): unknown;
};

type HudIpcListener = (event: Electron.IpcMainEvent, payload: unknown) => void;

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
  getDisplayWorkAreaForPoint?: (point: Electron.Point) => DesktopControlHudBounds;
  getCursorScreenPoint?: () => Electron.Point;
  ipcMain?: {
    on(channel: string, listener: HudIpcListener): void;
    removeListener(channel: string, listener: HudIpcListener): void;
  };
  preload?: string;
  setTimeout?: (callback: () => void, ms: number) => DesktopControlHudTimer;
  clearTimeout?: (handle: DesktopControlHudTimer) => void;
};

export type DesktopControlHudHandle = {
  update(snapshot: DesktopAccessSnapshot): void;
  dispose(): void;
  isVisible(): boolean;
};

const centerOf = (rect: DesktopControlHudBounds): Electron.Point => ({
  x: Math.round(rect.x + rect.width / 2),
  y: Math.round(rect.y + rect.height / 2),
});
const clamp = (value: number, start: number, end: number) =>
  Math.max(start, Math.min(end, Math.round(value)));
const isCoordinate = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1_000_000;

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
  getDisplayWorkAreaForPoint = (point) => screen.getDisplayNearestPoint(point).workArea,
  getCursorScreenPoint = () => screen.getCursorScreenPoint(),
  ipcMain: ipc = ipcMain,
  preload,
  setTimeout: scheduleTimeout = (cb, ms) => globalThis.setTimeout(cb, ms),
  clearTimeout: cancelTimeout = (handle) => globalThis.clearTimeout(handle),
}: DesktopControlHudOptions): DesktopControlHudHandle => {
  const effectiveLingerMs = Number.isFinite(lingerMs) && lingerMs > 0 ? lingerMs : 0;
  const pad = shadowPadding(platform);
  let win: DesktopControlHudWindow | undefined;
  let collapsed = false;
  let expandedSize = EXPANDED_SIZE;
  let collapsedSize = COLLAPSED_SIZE;
  let pillSize = EXPANDED_SIZE;
  let customPillRect: (Electron.Point & { anchor: number }) | undefined;
  let dragOriginBounds: DesktopControlHudBounds | undefined;
  let interactive: boolean | undefined;
  let label = '';
  let stopHint = '';
  let windowReady = false;
  // macOS can report a drawn floating panel as occluded, so track our own show/hide calls.
  let panelShown = false;
  let publishedState: HudViewState | undefined;
  let visible = false;
  let shortcutRegistered = false;
  let disposed = false;
  let lastBoundsKey = '';
  let lingerTimer: DesktopControlHudTimer | undefined;
  let lingerExpired = false;
  const removeListeners: (() => void)[] = [];

  const getWindow = () => (win && !win.isDestroyed() ? win : undefined);
  const resetWindowState = (): void => {
    win = undefined;
    windowReady = false;
    panelShown = false;
    publishedState = undefined;
    lastBoundsKey = '';
    interactive = undefined;
  };

  const clearLingerTimer = (): void => {
    lingerExpired = false;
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

  const setInteractive = (panel: DesktopControlHudWindow, next: boolean): void => {
    if (platform !== 'darwin' || next === interactive) return;
    interactive = next;
    if (next) panel.setIgnoreMouseEvents(false);
    else panel.setIgnoreMouseEvents(true, { forward: true });
  };

  const syncCursorInteractive = (panel: DesktopControlHudWindow): void => {
    if (platform !== 'darwin' || !panelShown) return;
    const { x, y } = panel.getBounds();
    const pointerInside = isPointInsidePill(getCursorScreenPoint(), {
      x: x + pad.left,
      y: y + pad.top,
      ...pillSize,
    });
    setInteractive(panel, pointerInside || Boolean(dragOriginBounds));
  };

  const showIfReady = (panel: DesktopControlHudWindow): void => {
    if (!visible || !windowReady || panelShown) return;
    panel.showInactive();
    panelShown = true;
    syncCursorInteractive(panel);
  };

  const hideAndRelease = (): void => {
    clearLingerTimer();
    visible = false;
    releaseStopShortcut();
    const panel = getWindow();
    const wasShown = panelShown;
    panelShown = false;
    if (panel && (wasShown || panel.isVisible())) panel.hide();
    if (panel) setInteractive(panel, false);
    dragOriginBounds = undefined;
  };

  const failPanel = (panel: DesktopControlHudWindow): void => {
    if (win !== panel) return;
    resetWindowState();
    hideAndRelease();
    if (!panel.isDestroyed()) panel.destroy();
  };

  const scheduleLingerHide = (): void => {
    if (lingerTimer !== undefined || lingerExpired) return;
    const expire = () => {
      if (dragOriginBounds) lingerExpired = true;
      else hideAndRelease();
    };
    if (effectiveLingerMs <= 0) {
      expire();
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
      if (!disposed && visible) expire();
    }, effectiveLingerMs);
    scheduled = true;
    if (!firedSynchronously) {
      lingerTimer = timerHandle;
    }
  };

  const handleStopTrigger = (): void => {
    if (disposed || !visible) return;
    onStop();
  };

  const placePill = (rect: DesktopControlHudBounds, area: DesktopControlHudBounds) => {
    const x = clamp(rect.x, area.x, area.x + area.width - rect.width);
    const y = clamp(rect.y, area.y, area.y + area.height - rect.height);
    if (customPillRect) customPillRect = { x, y, anchor: customPillRect.anchor };
    const bounds = {
      x: x - pad.left,
      y: y - pad.top,
      width: rect.width + pad.left + pad.right,
      height: rect.height + pad.top + pad.bottom,
    };
    const key = boundsKeyOf(bounds);
    const panel = getWindow();
    if (panel && key !== lastBoundsKey) {
      panel.setBounds(bounds);
      lastBoundsKey = key;
    }
    return bounds;
  };

  const resizePill = (size: Electron.Size): DesktopControlHudBounds => {
    const area = customPillRect
      ? getDisplayWorkAreaForPoint(centerOf({ ...customPillRect, ...pillSize }))
      : getPrimaryDisplayWorkArea();
    const anchorShift = (pillSize.width - size.width) * (customPillRect?.anchor ?? 0.5);
    const x = customPillRect
      ? customPillRect.x + anchorShift
      : area.x + (area.width - size.width) / 2;
    if (dragOriginBounds) dragOriginBounds.x += anchorShift;
    const y = customPillRect?.y ?? area.y + TOP_OFFSET;
    pillSize = size;
    const bounds = placePill({ x, y, ...size }, area);
    const panel = getWindow();
    if (panel) syncCursorInteractive(panel);
    return bounds;
  };

  const publish = (panel: DesktopControlHudWindow, refreshHitTest = false): void => {
    if (!windowReady) return;
    if (
      !refreshHitTest &&
      publishedState?.label === label &&
      publishedState.stopHint === stopHint &&
      publishedState.collapsed === collapsed
    )
      return;
    publishedState = makeHudViewState(label, stopHint, collapsed);
    panel.webContents.send('desktop-hud:state', publishedState);
    syncCursorInteractive(panel);
  };

  const createPanel = (bounds: DesktopControlHudBounds): DesktopControlHudWindow | undefined => {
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
        ...(preload ? { preload } : {}),
      },
    });
    win = panel;
    windowReady = !preload;
    publishedState = makeHudViewState(label, stopHint, collapsed);
    lastBoundsKey = boundsKeyOf(bounds);

    interactive = undefined;
    setInteractive(panel, false);
    if (platform === 'darwin') panel.setAlwaysOnTop(true, 'floating');
    else panel.setAlwaysOnTop(true);
    panel.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });

    const handleNavigation = (url: string): void => {
      if (!visible || getWindow() !== panel) return;
      if (url === HUD_STOP_URL) handleStopTrigger();
      if (url === HUD_TOGGLE_COLLAPSE_URL && windowReady) {
        collapsed = !collapsed;
        resizePill(collapsed ? collapsedSize : expandedSize);
        publish(panel);
      }
    };
    panel.webContents.setWindowOpenHandler(({ url }) => {
      handleNavigation(url);
      return { action: 'deny' };
    });
    panel.webContents.on('will-navigate', (event, url) => {
      event.preventDefault();
      handleNavigation(typeof url === 'string' ? url : (event.url ?? ''));
    });
    panel.webContents.on('render-process-gone', () => failPanel(panel));
    panel.on('closed', () => {
      if (win !== panel) return;
      resetWindowState();
      if (visible || lingerTimer !== undefined) hideAndRelease();
    });
    const onLoadFailure = (error: unknown): void => {
      if (win !== panel || (preload && windowReady)) return;
      console.warn('[desktop control HUD] Could not load:', error);
      failPanel(panel);
    };
    try {
      const html = buildDesktopControlHudHtml(label, stopHint, collapsed, platform);
      void Promise.resolve(
        panel.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
      ).catch(onLoadFailure);
      return panel;
    } catch (error) {
      onLoadFailure(error);
      return undefined;
    }
  };

  const update = (snapshot: DesktopAccessSnapshot): void => {
    if (!enabled || disposed) return;
    const next = deriveDesktopControlHudState(snapshot, { platform, appNamesById });
    if (!next.visible) {
      const hasAuthority = hasDesktopControlHudAuthority(snapshot);
      if (!hasAuthority) collapsed = false;
      if (visible && hasAuthority) scheduleLingerHide();
      else hideAndRelease();
      return;
    }
    clearLingerTimer();
    const wasVisible = visible;
    if (!wasVisible) {
      try {
        shortcutRegistered = registerStopShortcut(handleStopTrigger);
      } catch {
        shortcutRegistered = false;
      }
      visible = true;
    }
    label = next.label;
    stopHint = shortcutRegistered ? next.stopHint : '';
    try {
      const existing = getWindow();
      const panel = existing ?? createPanel(resizePill(collapsed ? collapsedSize : expandedSize));
      if (existing) {
        if (!wasVisible) resizePill(collapsed ? collapsedSize : expandedSize);
        // Reset the preload's pointer deduplication when re-showing the same state.
        publish(existing, !wasVisible);
      }
      if (panel) showIfReady(panel);
    } catch (error) {
      console.warn('[desktop control HUD] Could not display:', error);
      hideAndRelease();
    }
  };

  // Size also acknowledges the initial document, even if the action ended before it loaded.
  const listen = (
    channel: string,
    handle: (panel: DesktopControlHudWindow, payload: unknown) => void
  ): void => {
    if (!enabled) return;
    const listener: HudIpcListener = (event, payload) => {
      const panel = getWindow();
      if (panel && event.sender === panel.webContents && (channel === 'size' || panelShown))
        handle(panel, payload);
    };
    ipc.on(`desktop-hud:${channel}`, listener);
    removeListeners.push(() => {
      ipc.removeListener(`desktop-hud:${channel}`, listener);
    });
  };
  listen('interactive', (panel, value) => {
    if (typeof value === 'boolean') syncCursorInteractive(panel);
  });
  listen('size', (panel, value) => {
    if (!value || typeof value !== 'object') return;
    const { width, height } = value as Partial<Electron.Size>;
    if (
      !isCoordinate(width) ||
      !Number.isInteger(width) ||
      width <= 0 ||
      width > 640 ||
      height !== (publishedState?.collapsed ? COLLAPSED_SIZE.height : EXPANDED_SIZE.height)
    )
      return;
    const size = { width, height };
    if (height === EXPANDED_SIZE.height) expandedSize = size;
    else collapsedSize = size;
    const targetSize = collapsed ? collapsedSize : expandedSize;
    if (targetSize.width !== pillSize.width || targetSize.height !== pillSize.height)
      resizePill(targetSize);
    windowReady = true;
    publish(panel);
    showIfReady(panel);
  });
  listen('drag-start', (panel, value) => {
    if (!value || typeof value !== 'object') return;
    const { screenX, screenY } = value as { screenX?: unknown; screenY?: unknown };
    if (!isCoordinate(screenX) || !isCoordinate(screenY)) return;
    dragOriginBounds = panel.getBounds();
    setInteractive(panel, true);
  });
  listen('drag-move', (_panel, value) => {
    if (!dragOriginBounds || !value || typeof value !== 'object') return;
    const { dx, dy } = value as { dx?: unknown; dy?: unknown };
    if (!isCoordinate(dx) || !isCoordinate(dy)) return;
    const x = dragOriginBounds.x + pad.left + dx;
    const y = dragOriginBounds.y + pad.top + dy;
    const rect = { x, y, ...pillSize };
    const center = centerOf(rect);
    const area = getDisplayWorkAreaForPoint(center);
    const fraction = (center.x - area.x) / area.width;
    customPillRect = { x, y, anchor: fraction < 1 / 3 ? 0 : fraction > 2 / 3 ? 1 : 0.5 };
    placePill(rect, area);
  });
  listen('drag-end', (panel) => {
    if (!dragOriginBounds) return;
    dragOriginBounds = undefined;
    if (lingerExpired) hideAndRelease();
    else syncCursorInteractive(panel);
  });

  if (enabled) {
    const reclamp = () => {
      if (disposed || !visible) return;
      const panel = getWindow();
      if (!panel) return;
      const beforeBoundsKey = lastBoundsKey;
      const beforeInteractive = interactive;
      // Using the current size leaves the drag origin unchanged.
      resizePill(pillSize);
      if (lastBoundsKey !== beforeBoundsKey || interactive !== beforeInteractive)
        publish(panel, true);
    };
    screen.on('display-removed', reclamp);
    screen.on('display-metrics-changed', reclamp);
    removeListeners.push(() => {
      screen.removeListener('display-removed', reclamp);
      screen.removeListener('display-metrics-changed', reclamp);
    });
  }

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    collapsed = false;
    for (const remove of removeListeners.splice(0)) remove();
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
