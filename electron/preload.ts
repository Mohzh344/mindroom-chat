import { contextBridge, ipcRenderer } from 'electron';
import type {
  DesktopBridge,
  DesktopResult,
  DesktopShellEvent,
  DesktopUpdateCheckResult,
} from '../src/app/lib/desktopBridge';

const externalUrlForClick = (event: MouseEvent): string | undefined => {
  if (!event.isTrusted || event.button !== (event.type === 'click' ? 0 : 1)) return undefined;
  const hit = event
    .composedPath()
    .find(
      (node): node is HTMLAnchorElement | HTMLButtonElement =>
        (node instanceof HTMLAnchorElement && node.hasAttribute('href')) ||
        (node instanceof HTMLButtonElement && node.hasAttribute('data-open-external'))
    );
  // A non-editable island inside an editable area (e.g. a mention pill) still opens, as on web.
  if (!hit || hit.isContentEditable) return undefined;
  let target: string;
  if (hit instanceof HTMLButtonElement) {
    if (event.type !== 'click' || hit.disabled) return undefined;
    target = hit.getAttribute('data-open-external') ?? '';
  } else {
    // A link that saves instead of opening (Option-click, `download`) opens nothing.
    if (hit.hasAttribute('download') || (event.type === 'click' && event.altKey)) return undefined;
    target = hit.href;
  }
  try {
    const parsed = new URL(target, window.location.href);
    return parsed.origin !== window.location.origin ? parsed.href : undefined;
  } catch {
    return undefined;
  }
};

const onExternalClick = (event: MouseEvent): void => {
  const url = externalUrlForClick(event);
  if (!url) return;
  setTimeout(() => {
    if (!event.defaultPrevented) {
      void ipcRenderer.invoke('desktop:open-external', url).catch(() => undefined);
    }
  }, 0);
};
window.addEventListener('click', onExternalClick, true);
window.addEventListener('auxclick', onExternalClick, true);

const unwrapVoid = async (channel: string): Promise<void> => {
  const res = (await ipcRenderer.invoke(channel)) as DesktopResult<void>;
  if (!res.ok) throw new Error(res.code);
};

let windowFocused = true;
ipcRenderer.on('desktop:shell-event', (_event, payload: DesktopShellEvent | undefined) => {
  if (payload?.type === 'window-focus' && typeof payload.focused === 'boolean') {
    windowFocused = payload.focused;
  }
});

const titlebarControlsLeftPrefix = '--mindroom-titlebar-controls-left=';
const titlebarControlsLeftArg = process.argv
  .find((arg) => arg.startsWith(titlebarControlsLeftPrefix))
  ?.slice(titlebarControlsLeftPrefix.length);
const titlebarControlsLeft = /^\d+$/.test(titlebarControlsLeftArg ?? '')
  ? Number(titlebarControlsLeftArg)
  : 0;
const hasDesktopAccess = process.argv.includes('--mindroom-desktop-access=1');
const hasShellApproval = process.argv.includes('--mindroom-shell-approval=1');

const bridge = {
  onShellEvent: (listener: (event: DesktopShellEvent) => void): (() => void) => {
    const handle = (_event: Electron.IpcRendererEvent, payload: DesktopShellEvent): void => {
      if (payload.type === 'desktop-access-status' && !hasDesktopAccess) return;
      if (payload.type === 'shell-approval-status' && !hasShellApproval) return;
      listener(payload);
    };
    ipcRenderer.on('desktop:shell-event', handle);
    return () => {
      ipcRenderer.removeListener('desktop:shell-event', handle);
    };
  },
  startSignIn: (request) => ipcRenderer.invoke('desktop:start-sign-in', request),
  openSignIn: (url) => ipcRenderer.invoke('desktop:open-sign-in', url),
  provisioningRequest: (request) => ipcRenderer.invoke('desktop:provisioning-request', request),
  showMainWindow: () => ipcRenderer.invoke('desktop:show-main-window'),
  setBadge: (count) => {
    void ipcRenderer.invoke('desktop:set-badge', count).catch(() => undefined);
  },
  setDebugMode: (enabled) => {
    void ipcRenderer.invoke('desktop:set-debug-mode', enabled).catch(() => undefined);
  },
  isWindowFocused: () => windowFocused,
  screenShare: process.argv.includes('--mindroom-screen-share=1'),
  customTitlebar: process.argv.includes('--mindroom-custom-titlebar=1'),
  ...(Number.isSafeInteger(titlebarControlsLeft) && titlebarControlsLeft > 0
    ? { titlebarControlsLeft }
    : {}),
  appUrl: {
    // A sign-in return never comes this way: main holds it until the listener below takes it.
    getLaunchUrl: () => Promise.resolve(undefined),
    addListener: (_eventName, listener) => {
      const take = (): void => {
        ipcRenderer
          .invoke('desktop:take-app-url')
          .then((res: DesktopResult<string | undefined>) => {
            if (res.ok && res.value) listener({ url: res.value });
          })
          .catch(() => undefined);
      };
      // Subscribe first, then take once: a return that came while no page listened waits in main.
      ipcRenderer.on('desktop:app-url', take);
      take();
      return Promise.resolve();
    },
  },
  ...(process.argv.includes('--mindroom-updater=1')
    ? {
        update: {
          status: async () => {
            const res = (await ipcRenderer.invoke('desktop:update-status')) as DesktopResult<{
              version?: string;
            }>;
            return res.ok ? res.value : {};
          },
          check: async () => {
            const res = (await ipcRenderer.invoke(
              'desktop:update-check'
            )) as DesktopResult<DesktopUpdateCheckResult>;
            return res.ok ? res.value : { outcome: 'error' as const };
          },
          install: () => unwrapVoid('desktop:update-install'),
        },
      }
    : {}),
  ...(process.argv.includes('--mindroom-quick-capture=1')
    ? {
        quickCapture: {
          hide: () => unwrapVoid('desktop:quick-capture-hide'),
          openScreenRecordingSettings: () => unwrapVoid('desktop:open-screen-recording-settings'),
          vibrancy: process.argv.includes('--mindroom-quick-capture-vibrancy=1'),
          ...(process.argv.includes('--mindroom-screenshot-helper=1')
            ? {
                captureScreenshot: (target: 'window' | 'screen') =>
                  ipcRenderer.invoke('desktop:quick-capture-screenshot', target),
              }
            : {}),
        },
      }
    : {}),
  ...(hasDesktopAccess
    ? {
        desktopAccess: {
          status: (...args) => ipcRenderer.invoke('desktop:access-status', ...args),
          beginSetup: (accountKey) => ipcRenderer.invoke('desktop:access-begin-setup', accountKey),
          login: (request, accountKey) =>
            ipcRenderer.invoke('desktop:access-login', request, accountKey),
          pair: (request, accountKey) =>
            ipcRenderer.invoke('desktop:access-pair', request, accountKey),
          abortSetup: (controllerKey, accountKey) =>
            ipcRenderer.invoke('desktop:access-abort-setup', controllerKey, accountKey),
          finishSetup: (request, accountKey) =>
            ipcRenderer.invoke('desktop:access-finish-setup', request, accountKey),
          updateLimits: (request, accountKey) =>
            ipcRenderer.invoke('desktop:access-update-limits', request, accountKey),
          removeController: (controllerKey, accountKey) =>
            ipcRenderer.invoke('desktop:access-remove-controller', controllerKey, accountKey),
          revokeAccount: (accountKey) =>
            ipcRenderer.invoke('desktop:access-revoke-account', accountKey),
          revokeAll: () => ipcRenderer.invoke('desktop:access-revoke-all'),
          requestPermission: (permission) =>
            ipcRenderer.invoke('desktop:access-request-permission', permission),
          relaunch: () => ipcRenderer.invoke('desktop:access-relaunch'),
          listInstalledApps: () => ipcRenderer.invoke('desktop:access-list-apps'),
          pickFolder: () => ipcRenderer.invoke('desktop:access-pick-folder'),
          killShellHandle: (handle, accountKey) =>
            ipcRenderer.invoke('desktop:access-kill-shell', handle, accountKey),
          setBrowserConfig: (request, accountKey) =>
            ipcRenderer.invoke('desktop:access-set-browser-config', request, accountKey),
          browserConnect: (accountKey) =>
            ipcRenderer.invoke('desktop:access-browser-connect', accountKey),
          browserDisconnect: (accountKey) =>
            ipcRenderer.invoke('desktop:access-browser-disconnect', accountKey),
          openBrowserExtensionDir: () => ipcRenderer.invoke('desktop:access-open-extension-dir'),
        },
      }
    : {}),
  ...(hasShellApproval
    ? {
        shellApproval: {
          status: () => ipcRenderer.invoke('desktop:shell-approval-status'),
          decideShell: (request, accountKey) =>
            ipcRenderer.invoke('desktop:access-decide-shell', request, accountKey),
        },
      }
    : {}),
} satisfies DesktopBridge;

contextBridge.exposeInMainWorld('mindroomDesktop', bridge);
