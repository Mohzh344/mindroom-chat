// @vitest-environment jsdom
import { Capacitor } from '@capacitor/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DesktopBridge, DesktopShellEvent } from './desktopBridge';
import {
  desktopBridge,
  externalOpenProps,
  hasCustomTitlebar,
  isAppWindowFocused,
  isBundledApp,
  isCapacitorApp,
  isNativeMediaShell,
  isDesktopAccessAvailable,
  isDesktopApp,
  markDesktopShell,
} from './nativeShell';

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: vi.fn(),
  },
}));

const setDesktopBridge = (bridge: DesktopBridge | undefined): void => {
  if (bridge === undefined) {
    Reflect.deleteProperty(window, 'mindroomDesktop');
  } else {
    Object.defineProperty(window, 'mindroomDesktop', { configurable: true, value: bridge });
  }
};

const makeBridge = (
  windowFocused = true
): {
  bridge: DesktopBridge;
  onShellEvent: ReturnType<typeof vi.fn>;
  unsubscribe: ReturnType<typeof vi.fn>;
  emit: (event: DesktopShellEvent) => void;
} => {
  let listener: ((event: DesktopShellEvent) => void) | undefined;
  const unsubscribe = vi.fn(() => {
    listener = undefined;
  });
  const onShellEvent = vi.fn((next: (event: DesktopShellEvent) => void) => {
    listener = next;
    return unsubscribe;
  });
  return {
    bridge: {
      onShellEvent,
      startSignIn: vi.fn(async () => ({
        ok: true as const,
        value: 'http://127.0.0.1:4321/auth/rand/login',
      })),
      openSignIn: vi.fn(async () => ({ ok: true as const, value: undefined })),
      showMainWindow: vi.fn(async () => ({ ok: true as const, value: undefined })),
      setBadge: vi.fn(),
      isWindowFocused: () => windowFocused,
      screenShare: false,
      appUrl: {
        addListener: vi.fn(async () => ({ remove: vi.fn() })),
        getLaunchUrl: vi.fn(async () => undefined),
      },
    },
    onShellEvent,
    unsubscribe,
    emit: (event) => listener?.(event),
  };
};

describe('nativeShell', () => {
  afterEach(() => {
    setDesktopBridge(undefined);
    delete document.documentElement.dataset.shell;
    document.documentElement.removeAttribute('data-custom-titlebar');
    document.documentElement.removeAttribute('data-fullscreen');
    document.documentElement.style.removeProperty('--app-titlebar-controls-left');
    vi.mocked(Capacitor.isNativePlatform).mockReset();
  });

  it('follows Capacitor when the desktop bridge is absent', () => {
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(false);
    expect(desktopBridge()).toBeUndefined();
    expect(isDesktopApp()).toBe(false);
    expect(isCapacitorApp()).toBe(false);
    expect(isBundledApp()).toBe(false);

    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(true);
    expect(isDesktopApp()).toBe(false);
    expect(isCapacitorApp()).toBe(true);
    expect(isBundledApp()).toBe(true);
  });

  it('propagates Capacitor detection errors from isCapacitorApp', () => {
    vi.mocked(Capacitor.isNativePlatform).mockImplementation(() => {
      throw new Error('capacitor failed');
    });

    expect(() => isCapacitorApp()).toThrow('capacitor failed');
  });

  it('treats the Electron bridge as a bundled desktop app while Capacitor reports web', () => {
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(false);
    const { bridge } = makeBridge();
    setDesktopBridge(bridge);

    expect(desktopBridge()).toBe(bridge);
    expect(isDesktopApp()).toBe(true);
    expect(isBundledApp()).toBe(true);
    expect(isCapacitorApp()).toBe(false);
  });

  it('detects Capacitor and Electron media shells but not standard web', () => {
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(false);
    expect(isNativeMediaShell()).toBe(false);

    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(true);
    expect(isNativeMediaShell()).toBe(true);

    setDesktopBridge(makeBridge().bridge);
    expect(isNativeMediaShell()).toBe(true);
    setDesktopBridge(undefined);

    vi.mocked(Capacitor.isNativePlatform).mockImplementation(() => {
      throw new Error('capacitor failed');
    });
    expect(isNativeMediaShell()).toBe(false);
  });

  it('marks the document shell, tracks fullscreen events, and stays idempotent', () => {
    markDesktopShell();
    expect(document.documentElement.dataset.shell).toBeUndefined();
    expect(document.documentElement.hasAttribute('data-fullscreen')).toBe(false);

    const first = makeBridge();
    setDesktopBridge(first.bridge);

    markDesktopShell();
    markDesktopShell();
    expect(first.onShellEvent).toHaveBeenCalledTimes(1);
    expect(document.documentElement.dataset.shell).toBe('desktop');
    expect(document.documentElement.hasAttribute('data-fullscreen')).toBe(false);

    first.emit({ type: 'fullscreen', value: true });
    expect(document.documentElement.hasAttribute('data-fullscreen')).toBe(true);

    first.emit({ type: 'fullscreen', value: false });
    expect(document.documentElement.hasAttribute('data-fullscreen')).toBe(false);

    const second = makeBridge();
    setDesktopBridge(second.bridge);
    markDesktopShell();
    expect(first.unsubscribe).toHaveBeenCalledTimes(1);
    expect(second.onShellEvent).toHaveBeenCalledTimes(1);
  });

  it.each([
    [false, 86],
    [true, undefined],
    [true, 0],
    [true, -1],
    [true, Number.NaN],
    [true, Number.POSITIVE_INFINITY],
  ])(
    'sets the titlebar inset and clears it for an ineligible bridge (%s, %s)',
    (customTitlebar, titlebarControlsLeft) => {
      const { bridge } = makeBridge();
      const { style } = document.documentElement;
      setDesktopBridge({ ...bridge, customTitlebar: true, titlebarControlsLeft: 86 });
      markDesktopShell();
      expect(style.getPropertyValue('--app-titlebar-controls-left')).toBe('86px');

      setDesktopBridge({ ...bridge, customTitlebar, titlebarControlsLeft });
      markDesktopShell();
      expect(style.getPropertyValue('--app-titlebar-controls-left')).toBe('');
    }
  );

  it('returns data-open-external props only inside the Electron desktop app', () => {
    expect(externalOpenProps('https://example.org')).toEqual({});
    setDesktopBridge(makeBridge().bridge);
    expect(externalOpenProps('https://example.org')).toEqual({
      'data-open-external': 'https://example.org',
    });
  });

  it('reports unfocused when the desktop bridge says the window is not focused even if the DOM looks visible and focused', () => {
    const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
    const hasFocusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    try {
      expect(isAppWindowFocused()).toBe(true);

      setDesktopBridge(makeBridge(true).bridge);
      expect(isAppWindowFocused()).toBe(true);

      setDesktopBridge(makeBridge(false).bridge);
      expect(isAppWindowFocused()).toBe(false);

      setDesktopBridge(makeBridge(true).bridge);
      hasFocusSpy.mockReturnValue(false);
      expect(isAppWindowFocused()).toBe(false);

      hasFocusSpy.mockReturnValue(true);
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'hidden',
      });
      expect(isAppWindowFocused()).toBe(false);

      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: undefined,
      });
      expect(isAppWindowFocused()).toBe(true);
    } finally {
      hasFocusSpy.mockRestore();
      if (originalVisibility) {
        Object.defineProperty(document, 'visibilityState', originalVisibility);
      } else {
        Reflect.deleteProperty(document, 'visibilityState');
      }
    }
  });
  it('reports isDesktopAccessAvailable only when desktopAccess is exposed on the bridge', () => {
    expect(isDesktopAccessAvailable()).toBe(false);

    const { bridge } = makeBridge();
    setDesktopBridge(bridge);
    expect(isDesktopAccessAvailable()).toBe(false);

    setDesktopBridge({
      ...bridge,
      desktopAccess: {} as NonNullable<DesktopBridge['desktopAccess']>,
    });
    expect(isDesktopAccessAvailable()).toBe(true);
  });

  it('reports hasCustomTitlebar and toggles data-custom-titlebar in markDesktopShell', () => {
    expect(hasCustomTitlebar()).toBe(false);

    const linux = makeBridge();
    setDesktopBridge(linux.bridge);
    expect(hasCustomTitlebar()).toBe(false);
    markDesktopShell();
    expect(document.documentElement.dataset.shell).toBe('desktop');
    expect(document.documentElement.hasAttribute('data-custom-titlebar')).toBe(false);

    const mac = makeBridge();
    setDesktopBridge({ ...mac.bridge, customTitlebar: true });
    expect(hasCustomTitlebar()).toBe(true);
    markDesktopShell();
    expect(document.documentElement.hasAttribute('data-custom-titlebar')).toBe(true);

    setDesktopBridge({ ...linux.bridge, customTitlebar: false });
    expect(hasCustomTitlebar()).toBe(false);
    markDesktopShell();
    expect(document.documentElement.hasAttribute('data-custom-titlebar')).toBe(false);
  });
});
