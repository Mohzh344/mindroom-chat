import { BrowserWindow, screen } from 'electron';
import type { DesktopShellApprovalRequest } from '../../src/app/lib/desktopBridge';
import { APP_ORIGIN, isShellApprovalUrl } from './bundleProtocol';
import { sendDesktopStatusEvent } from './ipc';
import { guardWebContents } from './security';

const WINDOW_WIDTH = 640;
const MIN_WINDOW_WIDTH = 460;
const COMPACT_WINDOW_HEIGHT = 340;
const ACCOUNT_METADATA_HEIGHT = 32;
const MAX_WINDOW_HEIGHT = 540;
const MIN_WINDOW_HEIGHT = 300;
const EDGE_MARGIN = 20;

const fitWindowDimension = (available: number, preferred: number, minimum: number) => {
  const min = Math.min(minimum, available);
  const size = Math.max(min, Math.min(preferred, available - 2 * EDGE_MARGIN));
  return { size, min, margin: Math.min(EDGE_MARGIN, (available - size) / 2) };
};

export const computeShellApprovalWindowBounds = (
  workArea: Electron.Rectangle,
  pending: DesktopShellApprovalRequest | null,
  currentBounds?: Electron.Rectangle
) => {
  const command = pending?.command ?? '';
  const visualLines = command
    .split('\n')
    .reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / 72)), 0);
  // Command bodies show interior tabs and newlines without a warning; metadata is single-line.
  // eslint-disable-next-line no-control-regex -- detect control characters for the height estimate.
  const commandNeedsExtra = /[^\x09\x0a\x20-\x7e]|[ \t](?:\n|$)/.test(command);
  const metadataNeedsExtra = [pending?.cwd, pending?.agent_name, pending?.requester_id].some(
    (field) => field && (/[^ -~]/.test(field) || field.endsWith(' '))
  );
  const extraHeight = commandNeedsExtra || metadataNeedsExtra ? 140 : 0;
  // Keep short commands readable without scrolling when the account row is present.
  const accountHeight = pending?.account_user_id ? ACCOUNT_METADATA_HEIGHT : 0;
  const preferredHeight = Math.min(
    MAX_WINDOW_HEIGHT,
    Math.max(COMPACT_WINDOW_HEIGHT, 300 + visualLines * 20 + extraHeight) + accountHeight
  );
  if (currentBounds) {
    const width = Math.min(currentBounds.width, workArea.width);
    const height = Math.min(preferredHeight, workArea.height);
    return {
      x: Math.max(workArea.x, Math.min(currentBounds.x, workArea.x + workArea.width - width)),
      y: Math.max(workArea.y, Math.min(currentBounds.y, workArea.y + workArea.height - height)),
      width,
      height,
      minWidth: Math.min(MIN_WINDOW_WIDTH, width),
      minHeight: Math.min(MIN_WINDOW_HEIGHT, height),
    };
  }
  const width = fitWindowDimension(workArea.width, WINDOW_WIDTH, MIN_WINDOW_WIDTH);
  const height = fitWindowDimension(workArea.height, preferredHeight, MIN_WINDOW_HEIGHT);
  return {
    x: Math.round(workArea.x + workArea.width - width.size - width.margin),
    y: Math.round(workArea.y + height.margin),
    width: width.size,
    height: height.size,
    minWidth: width.min,
    minHeight: height.min,
  };
};

export type ShellApprovalWindowOptions = {
  preload: string;
  isQuitting: () => boolean;
  url?: string;
  onGesture?: () => void;
};

export type ShellApprovalWindowHandle = {
  syncPending(pending: DesktopShellApprovalRequest | null): void;
  pending(): DesktopShellApprovalRequest | null;
  hide(): void;
  destroy(): void;
  contents(): Electron.WebContents | undefined;
};

export const createShellApprovalWindow = (
  options: ShellApprovalWindowOptions
): ShellApprovalWindowHandle => {
  const targetUrl = options.url ?? `${APP_ORIGIN}/shell-approval/`;
  let win: BrowserWindow | undefined;
  let ready = false;
  let pendingShow = false;
  let pending: DesktopShellApprovalRequest | null = null;

  const getWindow = (): BrowserWindow | undefined => (win && !win.isDestroyed() ? win : undefined);

  const publish = () => {
    if (ready)
      sendDesktopStatusEvent(getWindow()?.webContents, { type: 'shell-approval-status', pending });
  };

  const presentInactive = (panel: BrowserWindow): void => {
    if (panel.isDestroyed()) return;
    panel.showInactive();
  };

  const hide = (): void => {
    pendingShow = false;
    const panel = getWindow();
    if (!panel) return;
    if (panel.isVisible()) panel.hide();
  };

  const createWindow = (request: DesktopShellApprovalRequest): BrowserWindow => {
    const panel = new BrowserWindow({
      ...computeShellApprovalWindowBounds(screen.getPrimaryDisplay().workArea, request),
      resizable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      frame: false,
      backgroundColor: '#1A1A1A',
      show: false,
      // Keep the renderer's visibility state hidden until the window is presented.
      paintWhenInitiallyHidden: false,
      webPreferences: {
        preload: options.preload,
        additionalArguments: ['--mindroom-shell-approval=1'],
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webviewTag: false,
      },
    });
    win = panel;
    ready = false;

    panel.setAlwaysOnTop(true, 'floating');
    panel.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
    guardWebContents(panel.webContents, isShellApprovalUrl);
    panel.webContents.on('input-event', (_event, { type }) => {
      if (type === 'mouseUp' || type === 'keyDown' || type === 'rawKeyDown') {
        options.onGesture?.();
      }
    });

    panel.webContents.once('did-finish-load', () => {
      ready = true;
      if (pendingShow && !panel.isDestroyed()) {
        pendingShow = false;
        presentInactive(panel);
      }
      publish();
    });
    panel.on('close', (event) => {
      if (!options.isQuitting()) {
        event.preventDefault();
        hide();
      }
    });
    panel.on('closed', () => {
      if (win === panel) {
        win = undefined;
        ready = false;
        pendingShow = false;
      }
    });

    void panel.loadURL(targetUrl);
    return panel;
  };

  const showInactive = (request: DesktopShellApprovalRequest): void => {
    const existing = getWindow();
    if (!existing) {
      pendingShow = true;
      createWindow(request);
      return;
    }
    if (existing.isVisible()) return;
    const currentBounds = existing.getBounds();
    const { minWidth, minHeight, ...bounds } = computeShellApprovalWindowBounds(
      screen.getDisplayMatching(currentBounds).workArea,
      request,
      currentBounds
    );
    existing.setMinimumSize(minWidth, minHeight);
    existing.setBounds(bounds);
    if (ready) presentInactive(existing);
    else pendingShow = true;
  };

  const syncPending = (next: DesktopShellApprovalRequest | null): void => {
    pending = next;
    if (pending) showInactive(pending);
    else hide();
    publish();
  };

  const destroy = (): void => {
    pending = null;
    pendingShow = false;
    const panel = getWindow();
    if (panel) panel.destroy();
    win = undefined;
    ready = false;
  };

  return {
    syncPending,
    pending: () => pending,
    hide,
    destroy,
    contents: () => getWindow()?.webContents,
  };
};
