import { systemPreferences } from 'electron';
import type {
  DesktopAccessDeviceStatus,
  DesktopAccessPermissionState,
} from '../../src/app/lib/desktopBridge';
import type { DesktopBridgeClient } from './desktopAccessPolicy';

const AUTO_SCREEN_RECORDING_WINDOW_MS = 180_000;
const ACCESSIBILITY_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility';
const SCREEN_RECORDING_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture';

type PermissionOptions = {
  platform: NodeJS.Platform;
  isTestHelper: boolean;
  now: () => number;
  isTrustedAccessibilityClient?: () => boolean;
  getScreenMediaAccessStatus?: () => string;
  openExternal: (url: string) => Promise<void>;
  getDevice: () => DesktopAccessDeviceStatus['device'] | null;
  hasGuiControllers: () => boolean;
};

export function createDesktopPermissions(options: PermissionOptions) {
  const { platform, isTestHelper, now, openExternal, getDevice, hasGuiControllers } = options;
  const checkAx =
    options.isTrustedAccessibilityClient ??
    (() => systemPreferences.isTrustedAccessibilityClient(false));
  const checkScreen =
    options.getScreenMediaAccessStatus ?? (() => systemPreferences.getMediaAccessStatus('screen'));
  let screenRecordingRequested = false;
  let autoScreenRecordingUntil = -Infinity;

  const readPermissions = () => {
    const raw = getDevice();
    const useDarwinLive = platform === 'darwin' && !isTestHelper;
    let accessibility: DesktopAccessPermissionState = raw?.permissions.accessibility ?? 'unknown';
    let screenRecording: DesktopAccessPermissionState =
      raw?.permissions.screen_recording ?? 'unknown';
    let diskScreenGranted = false;
    if (useDarwinLive) {
      try {
        accessibility = checkAx() ? 'granted' : 'missing';
      } catch {
        // Keep helper permission state if native lookup fails.
      }
      try {
        diskScreenGranted = checkScreen() === 'granted';
        if (raw === null) screenRecording = diskScreenGranted ? 'granted' : 'missing';
      } catch {
        // Ignore screen media check failure.
      }
    }
    if (screenRecording === 'granted') screenRecordingRequested = false;
    const relaunchRequired =
      screenRecording !== 'granted' &&
      (screenRecordingRequested || (useDarwinLive && raw !== null && diskScreenGranted));
    return {
      permissions: {
        accessibility,
        screen_recording: screenRecording,
        gui_permissions_ready: accessibility === 'granted' && screenRecording === 'granted',
      },
      relaunchRequired,
    };
  };

  const requestPermissionInternal = async (
    client: DesktopBridgeClient,
    permission: 'accessibility' | 'screen_recording',
    { markRelaunchOnPending = true } = {}
  ): Promise<void> => {
    if (permission === 'screen_recording') autoScreenRecordingUntil = -Infinity;
    await client.request('request_permission', { permission });
    if (
      markRelaunchOnPending &&
      permission === 'screen_recording' &&
      readPermissions().permissions.screen_recording !== 'granted'
    ) {
      screenRecordingRequested = true;
    }
    if (platform === 'darwin' && !isTestHelper && client.isRunning()) {
      const url =
        permission === 'accessibility' ? ACCESSIBILITY_SETTINGS_URL : SCREEN_RECORDING_SETTINGS_URL;
      await openExternal(url).catch(() => undefined);
    }
  };

  const autoRequestNextPermission = async (
    client: DesktopBridgeClient,
    hasAllowedApps: boolean
  ): Promise<void> => {
    if (platform !== 'darwin' || isTestHelper) return;
    if (!hasAllowedApps) {
      autoScreenRecordingUntil = -Infinity;
      return;
    }
    const { permissions, relaunchRequired } = readPermissions();
    try {
      if (permissions.accessibility !== 'granted') {
        await requestPermissionInternal(client, 'accessibility');
        const nextPermissions = readPermissions();
        if (
          client.isRunning() &&
          hasGuiControllers() &&
          nextPermissions.permissions.screen_recording !== 'granted' &&
          !nextPermissions.relaunchRequired
        ) {
          autoScreenRecordingUntil = now() + AUTO_SCREEN_RECORDING_WINDOW_MS;
        }
        return;
      }
      autoScreenRecordingUntil = -Infinity;
      if (permissions.screen_recording !== 'granted' && !relaunchRequired) {
        await requestPermissionInternal(client, 'screen_recording', {
          markRelaunchOnPending: false,
        });
      }
    } catch {
      // Never fail pairing or setup if requesting macOS permissions fails.
    }
  };

  const maybeAdvance = (bridge: DesktopBridgeClient | undefined, syncUi: () => void): void => {
    if (autoScreenRecordingUntil === -Infinity) return;
    if (
      platform !== 'darwin' ||
      isTestHelper ||
      autoScreenRecordingUntil <= now() ||
      !hasGuiControllers()
    ) {
      autoScreenRecordingUntil = -Infinity;
      return;
    }
    const { permissions, relaunchRequired } = readPermissions();
    if (permissions.accessibility !== 'granted') return;
    autoScreenRecordingUntil = -Infinity;
    if (bridge?.isRunning() && permissions.screen_recording !== 'granted' && !relaunchRequired) {
      void requestPermissionInternal(bridge, 'screen_recording', {
        markRelaunchOnPending: false,
      })
        .then(() => {
          if (bridge.isRunning()) syncUi();
        })
        .catch(() => undefined);
    }
  };

  return {
    read: readPermissions,
    request: requestPermissionInternal,
    requestNext: autoRequestNextPermission,
    maybeAdvance,
    cancelAutoAdvance: () => {
      autoScreenRecordingUntil = -Infinity;
    },
  };
}
