import { SystemBars, SystemBarsStyle, SystemBarType } from '@capacitor/core';
import { StatusBar, Style } from '@capacitor/status-bar';

import { isNativeAndroid, isNativeIOS } from '../native/nativeSso';

const ANDROID_STATUS_BAR_COLORS = {
  dark: '#1A1A1A',
  light: '#FFFFFF',
} as const;

export const syncNativeStatusBarTheme = (scheme: 'light' | 'dark'): void => {
  const style = scheme === 'dark' ? Style.Dark : Style.Light;

  if (isNativeIOS()) {
    // MindRoomBridgeViewController leaves the background to the web safe area.
    // Only the native clock and status icons need to follow the active theme.
    StatusBar.setStyle({ style }).catch(() => undefined);
    return;
  }

  if (isNativeAndroid()) {
    // Only target the status bar so Light mode never flips 3-button navigation icons
    // to dark-on-black on Android versions whose navigation bar background stays black.
    const systemBarsStyle = scheme === 'dark' ? SystemBarsStyle.Dark : SystemBarsStyle.Light;
    SystemBars.setStyle({ style: systemBarsStyle, bar: SystemBarType.StatusBar }).catch(
      () => undefined
    );
    StatusBar.setStyle({ style }).catch(() => undefined);
    // On API 35+ with edge-to-edge this is a deprecated no-op; catch errors silently.
    StatusBar.setBackgroundColor({ color: ANDROID_STATUS_BAR_COLORS[scheme] }).catch(
      () => undefined
    );
  }
};
