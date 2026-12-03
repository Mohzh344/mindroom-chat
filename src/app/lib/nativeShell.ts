import { Capacitor } from '@capacitor/core';
import type { DesktopBridge } from './desktopBridge';

/** The Electron preload bridge on `window.mindroomDesktop`, if running in the desktop app. */
export const desktopBridge = (): DesktopBridge | undefined =>
  typeof window === 'undefined' ? undefined : window.mindroomDesktop;

/** Whether the page runs inside the Electron desktop shell. */
export const isDesktopApp = (): boolean => desktopBridge() !== undefined;

/** Whether the Electron desktop window uses a custom hidden title bar (macOS). */
export const hasCustomTitlebar = (): boolean => Boolean(desktopBridge()?.customTitlebar);

/** Whether native Mac Computer Access is exposed by the Electron desktop shell. */
export const isDesktopAccessAvailable = (): boolean => Boolean(desktopBridge()?.desktopAccess);

/** Whether the page runs inside a Capacitor native shell (iOS or Android). */
export const isCapacitorApp = (): boolean => Capacitor.isNativePlatform();

/**
 * Whether the bundled shell authenticates media with renderer fetches instead of a service worker.
 */
export const isNativeMediaShell = (): boolean => {
  if (isDesktopApp()) return true;
  const protocol = typeof window === 'undefined' ? undefined : window.location?.protocol;
  if (protocol && protocol !== 'http:' && protocol !== 'https:') return true;
  try {
    return isCapacitorApp();
  } catch {
    return false;
  }
};

/** Whether the page runs inside any bundled app shell (Capacitor or Electron). */
export const isBundledApp = (): boolean => isDesktopApp() || isCapacitorApp();

/** Whether the app window is both visible in the DOM and focused by the desktop shell. */
export const isAppWindowFocused = (): boolean =>
  typeof document !== 'undefined' &&
  document.visibilityState !== 'hidden' &&
  document.hasFocus() &&
  (desktopBridge()?.isWindowFocused() ?? true);

/** Props that mark a button for the Electron preload's trusted-click external opener. */
export const externalOpenProps = (url: string): { 'data-open-external'?: string } =>
  isDesktopApp() ? { 'data-open-external': url } : {};

let subscribedBridge: DesktopBridge | undefined;
let stopShellEvents: (() => void) | undefined;

/**
 * Marks `<html>` as desktop, applies custom titlebar layout, and tracks `data-fullscreen` from
 * shell events. Idempotent for the active bridge; no-op outside the Electron desktop app.
 */
export const markDesktopShell = (): void => {
  const bridge = desktopBridge();
  if (!bridge || typeof document === 'undefined') return;
  const root = document.documentElement;
  root.dataset.shell = 'desktop';
  const { customTitlebar, titlebarControlsLeft } = bridge;
  if (customTitlebar) root.setAttribute('data-custom-titlebar', '');
  else root.removeAttribute('data-custom-titlebar');
  if (
    customTitlebar &&
    typeof titlebarControlsLeft === 'number' &&
    Number.isFinite(titlebarControlsLeft) &&
    titlebarControlsLeft > 0
  ) {
    root.style.setProperty('--app-titlebar-controls-left', `${titlebarControlsLeft}px`);
  } else {
    root.style.removeProperty('--app-titlebar-controls-left');
  }
  if (subscribedBridge === bridge) return;
  stopShellEvents?.();
  subscribedBridge = bridge;
  stopShellEvents = bridge.onShellEvent((event) => {
    if (event.type !== 'fullscreen') return;
    if (event.value) root.setAttribute('data-fullscreen', '');
    else root.removeAttribute('data-fullscreen');
  });
};
