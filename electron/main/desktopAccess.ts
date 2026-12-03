import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, dialog, shell, systemPreferences } from 'electron';
import type {
  DesktopAccessBrowserExtensionInstall,
  DesktopAccessFinishSetupRequest,
  DesktopAccessHelperStatus,
  DesktopAccessLoginRequest,
  DesktopAccessOpenExtensionDirResult,
  DesktopAccessPairRequest,
  DesktopAccessPairResult,
  DesktopAccessPermissionState,
  DesktopAccessSetBrowserConfigRequest,
  DesktopAccessSnapshot,
  DesktopAccessUpdateLimitsRequest,
  DesktopResult,
  DesktopShellDecisionRequest,
  InstalledMacApp,
} from '../../src/app/lib/desktopBridge';
import {
  ensureBrowserExtensionInstalled,
  inspectBrowserExtensionAvailability,
  resolveExtensionInstallDir,
  type BrowserExtensionInstallStatus,
} from './browserExtensionInstall';
import {
  MINDROOM_APP_IDS,
  normalizeInstalledApps,
  scanInstalledMacApps,
} from './desktopAccessApps';
import {
  clearAllConsent,
  clearControllerConsent,
  isControllerFullAccessForStatus,
  loadConsent,
  pruneStaleConsent,
  setControllerFullAccess,
  setManagedLoginItem,
  toPublicConsentMap,
} from './desktopAccessConsent';
import { registerDesktopAccessHandlers, type DesktopAccessOperations } from './desktopAccessIpc';
import {
  applyFinishSetup,
  applySetBrowserConfig,
  applyUpdateLimits,
  hasLocalCapability,
  isBridgeRunning,
  reapplyConsentedGrants,
  requireConsentBinding,
  type DesktopBridgeClient,
  type PolicyContext,
} from './desktopAccessPolicy';
import { createDesktopAccessTray } from './desktopAccessTray';
import { createDesktopControlHud, type DesktopControlHudHandle } from './desktopControlHud';
import {
  DesktopBridgeProcess,
  DesktopHelperError,
  type DesktopHelperResolution,
} from './desktopBridgeProcess';
import { createShellApprovalWindow } from './shellApprovalWindow';

export { MINDROOM_APP_IDS, registerDesktopAccessHandlers };
export type { DesktopBridgeClient };

const GESTURE_WINDOW_MS = 10_000;
const SETUP_AUTH_TTL_MS = 180_000;
const AUTO_SCREEN_RECORDING_WINDOW_MS = 180_000;
const LOGIN_TIMEOUT_MS = 120_000;
const ACCESSIBILITY_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility';
const SCREEN_RECORDING_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture';

/**
 * What one consent click still authorizes, in the order a setup runs. It only moves forward:
 * a sign-in or a pairing, then a pairing, then finishing the setup of the controller that paired.
 */
type SetupAuth = { expiresAt: number } & (
  | { stage: 'login_or_pair' | 'pair_only' }
  | { stage: 'finish'; controllerKey: string; newlyAdded: boolean }
);

export type DesktopAccessOptions = {
  platform?: NodeJS.Platform;
  arch?: string;
  userDataDir: string;
  configPath?: string;
  storagePath?: string;
  preload: string;
  hudPreload?: string;
  isQuitting: () => boolean;
  onBeforeRelaunch?: () => void;
  getMainWindow?: () => Electron.BrowserWindow | undefined;
  resolution: DesktopHelperResolution;
  isTestHelper?: boolean;
  enableLoginItem?: boolean;
  now?: () => number;
  isTrustedAccessibilityClient?: () => boolean;
  getScreenMediaAccessStatus?: () => string;
  homeDir?: string;
  applicationsDir?: string;
  openExternal?: (url: string) => Promise<void>;
  openPath?: (targetPath: string) => Promise<string>;
  inspectBrowserExtension?: (helperPath: string | null) => BrowserExtensionInstallStatus;
  ensureBrowserExtension?: (helperPath: string | null) => BrowserExtensionInstallStatus;
  readInstalledApps?: () => Promise<InstalledMacApp[]>;
  createBridgeProcess?: (callbacks: {
    onStatus: (status: DesktopAccessHelperStatus) => void;
    onExit: (info: {
      code: number | null;
      signal: NodeJS.Signals | null;
      unexpected: boolean;
    }) => void;
  }) => DesktopBridgeClient;
  createControlHud?: (options: {
    onStop: () => void;
    platform: NodeJS.Platform;
    appNamesById: Readonly<Record<string, string>>;
    preload?: string;
  }) => DesktopControlHudHandle;
  enableControlHud?: boolean;
  onStatusChange: () => void;
  onOpenMainWindow: () => void;
  onOpenSettings: () => void;
};

export type DesktopAccessHandle = DesktopAccessOperations & {
  isAvailable(): boolean;
  noteGesture(): void;
  noteShellApprovalGesture(): void;
  start(): Promise<void>;
  stop(): Promise<void>;
  stopActiveControl(): Promise<DesktopAccessSnapshot>;
  shellApprovalContents(): Electron.WebContents | undefined;
};

const toError = <T>(error: unknown): DesktopResult<T> =>
  error instanceof DesktopHelperError
    ? { ok: false, code: error.code, message: error.message }
    : {
        ok: false,
        code: 'INTERNAL_ERROR',
        message: error instanceof Error ? error.message : String(error),
      };

export const createDesktopAccess = (options: DesktopAccessOptions): DesktopAccessHandle => {
  const platform = options.platform ?? process.platform;
  const isTestHelper = Boolean(options.isTestHelper);
  const testBridgeDir = path.join(options.userDataDir, 'desktop-bridge-test');
  const storagePath =
    options.storagePath ??
    (isTestHelper
      ? path.join(testBridgeDir, 'mindroom_data')
      : path.join(os.homedir(), '.mindroom', 'mindroom_data'));
  const configPath =
    options.configPath ??
    (isTestHelper
      ? path.join(testBridgeDir, 'config.yaml')
      : path.join(os.homedir(), '.mindroom', 'config.yaml'));
  const enableLoginItem = options.enableLoginItem ?? false;
  const now = options.now ?? Date.now;
  const checkAx =
    options.isTrustedAccessibilityClient ??
    (() => systemPreferences.isTrustedAccessibilityClient(false));
  const checkScreen =
    options.getScreenMediaAccessStatus ?? (() => systemPreferences.getMediaAccessStatus('screen'));
  const extensionHomeDir = options.homeDir ?? (isTestHelper ? testBridgeDir : os.homedir());
  const extensionAppsDir =
    options.applicationsDir ??
    (isTestHelper ? path.join(testBridgeDir, 'Applications') : undefined);
  const openExternal = options.openExternal ?? ((url) => shell.openExternal(url));
  const openPath = options.openPath ?? ((targetPath) => shell.openPath(targetPath));
  const extensionInstallOpts = {
    platform,
    homeDir: extensionHomeDir,
    applicationsDir: extensionAppsDir,
  };
  const inspectExtension =
    options.inspectBrowserExtension ??
    ((helperPath) => inspectBrowserExtensionAvailability(helperPath, extensionInstallOpts));
  const ensureExtension =
    options.ensureBrowserExtension ??
    ((helperPath) => ensureBrowserExtensionInstalled(helperPath, extensionInstallOpts));
  const resolvedHelperPath =
    options.resolution.availability === 'available' ? options.resolution.binaryPath : null;
  const readApps =
    options.readInstalledApps ??
    (() => (platform === 'darwin' ? scanInstalledMacApps() : Promise.resolve([])));

  let gestureAt = -Infinity;
  let shellGestureAt = -Infinity;
  let setupAuth: SetupAuth | undefined;
  let helperError: string | null = null;
  let latestStatus: DesktopAccessHelperStatus | null = null;
  let stopped = false;
  let stopPromise: Promise<void> | undefined;
  let browserModeUnsupported = false;
  let browserExtensionSynced = false;
  let browserExtensionStatus: DesktopAccessBrowserExtensionInstall | null = null;
  let screenRecordingRequested = false;
  let autoScreenRecordingUntil = -Infinity;

  const isExtensionModeEnabled = (status: DesktopAccessHelperStatus | null): boolean =>
    Boolean(status?.browser?.configured && status.browser.mode === 'extension');

  const syncBrowserExtension = (force = false): DesktopAccessBrowserExtensionInstall | null => {
    if (resolvedHelperPath === null) return null;
    const optedIn = force || isExtensionModeEnabled(latestStatus);
    if (force || (optedIn && !browserExtensionSynced)) {
      const status = ensureExtension(resolvedHelperPath);
      browserExtensionStatus = status;
      browserExtensionSynced = status.installed && !status.syncError;
      return status;
    }
    browserExtensionStatus ??= inspectExtension(resolvedHelperPath);
    return browserExtensionStatus;
  };

  const hasGuiControllers = (status: DesktopAccessHelperStatus | null): boolean =>
    Boolean(
      status && status.config.controllers.length > 0 && status.config.allowed_app_ids.length > 0
    );

  const noteShellApprovalGesture = (): void => {
    shellGestureAt = now();
  };

  const shellWindow = createShellApprovalWindow({
    preload: options.preload,
    isQuitting: options.isQuitting,
    onGesture: noteShellApprovalGesture,
  });
  const appNamesById: Record<string, string> = {};
  const tray = createDesktopAccessTray(
    {
      onRevokeAll: () => void revokeAllInternal().catch(() => undefined),
      onOpenMainWindow: options.onOpenMainWindow,
      onOpenSettings: options.onOpenSettings,
    },
    { enabled: platform === 'darwin' }
  );
  const hasDisplay =
    platform === 'darwin' ||
    (platform === 'linux' && Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY));
  const onStopActiveControl = (): void => {
    void stopActiveControl().catch((error: unknown) => {
      console.warn('[desktop control HUD] Could not stop control:', error);
    });
  };
  const hudOptions = {
    onStop: onStopActiveControl,
    platform,
    appNamesById,
    preload: options.hudPreload,
  };
  const controlHud =
    options.createControlHud?.(hudOptions) ??
    createDesktopControlHud({
      ...hudOptions,
      enabled: options.enableControlHud ?? (Boolean(process.versions.electron) && hasDisplay),
    });
  const syncControlHud = (snapshot: DesktopAccessSnapshot): void => {
    try {
      controlHud.update(snapshot);
    } catch (error) {
      console.warn('[desktop control HUD] Could not update:', error);
    }
  };

  const readPermissions = (raw: DesktopAccessHelperStatus | null) => {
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

  const buildSnapshot = (forceExtensionSync = false): DesktopAccessSnapshot => {
    const consent = loadConsent(options.userDataDir);
    const { permissions, relaunchRequired } = readPermissions(latestStatus);
    return {
      availability: options.resolution.availability,
      helperRunning: !stopped && Boolean(bridge?.isRunning()),
      helperError,
      status:
        !stopped && latestStatus
          ? {
              ...latestStatus,
              permissions,
              ...(browserModeUnsupported && latestStatus.browser
                ? { browser: { ...latestStatus.browser, mode: null } }
                : {}),
            }
          : null,
      consent: toPublicConsentMap(consent, latestStatus),
      permissions,
      relaunchRequired,
      browserExtension: syncBrowserExtension(forceExtensionSync),
    };
  };

  const syncUi = (forceExtensionSync = false): DesktopAccessSnapshot => {
    const snapshot = buildSnapshot(forceExtensionSync);
    if (stopped) return snapshot;
    tray.sync(snapshot);
    syncControlHud(snapshot);
    shellWindow.syncPending(snapshot.status?.shell.pending ?? null);
    options.onStatusChange();
    return snapshot;
  };

  const acceptStatus = (next: DesktopAccessHelperStatus): void => {
    if (stopped || latestStatus === next) return;
    latestStatus = next;
    helperError = null;
    try {
      pruneConsentForStatus(next);
    } catch (error) {
      // A disk write failure must not interrupt delivery of the helper's status or RPC response.
      helperError = error instanceof Error ? error.message : String(error);
    }
  };

  const bridgeCallbacks = {
    onStatus: (next: DesktopAccessHelperStatus) => {
      if (stopped) return;
      acceptStatus(next);
      syncUi();
      maybeAutoAdvanceScreenRecording();
    },
    onExit: ({
      unexpected,
    }: {
      code: number | null;
      signal: NodeJS.Signals | null;
      unexpected: boolean;
    }) => {
      browserModeUnsupported = false;
      latestStatus = null;
      autoScreenRecordingUntil = -Infinity;
      if (unexpected) helperError = 'MindRoom Desktop Helper exited unexpectedly.';
      if (!stopped) syncUi();
    },
  };

  const bridge: DesktopBridgeClient | undefined =
    options.resolution.availability === 'available'
      ? (options.createBridgeProcess?.(bridgeCallbacks) ??
        new DesktopBridgeProcess({
          binaryPath: options.resolution.binaryPath,
          configPath,
          storagePath,
          ...bridgeCallbacks,
        }))
      : undefined;

  const consumeGesture = (): boolean => {
    if (now() - gestureAt > GESTURE_WINDOW_MS) return false;
    gestureAt = -Infinity;
    return true;
  };

  const consumeDecisionGesture = (): boolean => {
    if (now() - shellGestureAt > GESTURE_WINDOW_MS) return false;
    shellGestureAt = -Infinity;
    return true;
  };

  const activeSetupAuth = (): SetupAuth | undefined => {
    if (setupAuth && now() > setupAuth.expiresAt) setupAuth = undefined;
    return setupAuth;
  };

  /** A sign-in rides on a fresh click or on a setup that has not signed in yet, and spends it. */
  const authorizeLogin = (): boolean => {
    const staged = activeSetupAuth()?.stage === 'login_or_pair';
    if (!consumeGesture() && !staged) return false;
    // Spent here, not on success, so a sign-in that fails leaves nothing to try again on.
    setupAuth = undefined;
    return true;
  };

  const authorizePair = (): boolean => {
    if (consumeGesture()) return true;
    const stage = activeSetupAuth()?.stage;
    return stage === 'login_or_pair' || stage === 'pair_only';
  };

  const authorizeFinishSetup = (controllerKey: string): boolean => {
    if (consumeGesture()) return true;
    const auth = activeSetupAuth();
    return auth?.stage === 'finish' && auth.controllerKey === controllerKey;
  };

  const requireBridge = async (): Promise<DesktopBridgeClient> => {
    if (!bridge || stopped) {
      throw new DesktopHelperError('UNAVAILABLE', 'Desktop helper is not available.');
    }
    if (!bridge.isRunning()) {
      await bridge.start();
      helperError = null;
    }
    return bridge;
  };

  const runBridge = async <T>(
    authorize: () => boolean,
    fn: (client: DesktopBridgeClient) => Promise<T>
  ): Promise<DesktopResult<T>> => {
    if (!authorize()) return { ok: false, code: 'NO_USER_GESTURE' };
    try {
      return { ok: true, value: await fn(await requireBridge()) };
    } catch (error) {
      return toError(error);
    }
  };

  const fetchStatus = async (client: DesktopBridgeClient): Promise<DesktopAccessHelperStatus> => {
    const res = await client.request<{ status?: DesktopAccessHelperStatus }>('status', {});
    const next = res.status ?? client.lastStatus();
    if (!next) throw new DesktopHelperError('invalid_status', 'Helper returned no status.');
    acceptStatus(next);
    return next;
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
      readPermissions(latestStatus).permissions.screen_recording !== 'granted'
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
    status: DesktopAccessHelperStatus | null
  ): Promise<void> => {
    if (platform !== 'darwin' || isTestHelper) return;
    if (!status || status.config.allowed_app_ids.length === 0) {
      autoScreenRecordingUntil = -Infinity;
      return;
    }
    const { permissions, relaunchRequired } = readPermissions(status);
    try {
      if (permissions.accessibility !== 'granted') {
        await requestPermissionInternal(client, 'accessibility');
        const current = latestStatus ?? status;
        const nextPermissions = readPermissions(current);
        if (
          client.isRunning() &&
          hasGuiControllers(current) &&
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

  const maybeAutoAdvanceScreenRecording = (): void => {
    if (autoScreenRecordingUntil === -Infinity) return;
    const status = latestStatus;
    if (
      platform !== 'darwin' ||
      isTestHelper ||
      autoScreenRecordingUntil <= now() ||
      !hasGuiControllers(status)
    ) {
      autoScreenRecordingUntil = -Infinity;
      return;
    }
    const { permissions, relaunchRequired } = readPermissions(status);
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

  const restoreLoginItemIfUnused = (wasManaged: boolean): void => {
    if (!enableLoginItem || platform !== 'darwin' || !wasManaged) return;
    if (Object.keys(loadConsent(options.userDataDir).controllers).length > 0) return;
    try {
      app.setLoginItemSettings({ openAtLogin: false });
    } catch {
      // Ignore login item restoration errors.
    }
    setManagedLoginItem(options.userDataDir, false);
  };

  const revokeControllerGrants = async (
    client: DesktopBridgeClient,
    controllerKey: string,
    shellEnabled: boolean
  ): Promise<void> => {
    const params = { controller_key: controllerKey };
    // Queue both RPCs together so a status callback cannot defer one past the next operation.
    await Promise.all([
      client.request('revoke_control', params).catch(() => undefined),
      ...(shellEnabled ? [client.request('revoke_shell', params).catch(() => undefined)] : []),
    ]);
  };

  const pruneConsentForStatus = (status: DesktopAccessHelperStatus): void => {
    const { pruned, wasManaged, prunedKeys } = pruneStaleConsent(options.userDataDir, status);
    if (bridge && isBridgeRunning(status)) {
      // The records are already gone, so status notifications from revoke cannot prune them twice.
      for (const key of prunedKeys) void revokeControllerGrants(bridge, key, status.shell.enabled);
    }
    if (pruned) restoreLoginItemIfUnused(wasManaged);
  };

  const saveFullConsent: PolicyContext['saveFullConsent'] = (controllerKey, status, agentName) => {
    const binding = requireConsentBinding(status, controllerKey);
    const current = loadConsent(options.userDataDir);
    let shouldEnableLoginItem = false;
    if (enableLoginItem && platform === 'darwin' && !current.managedLoginItem) {
      try {
        shouldEnableLoginItem = !app.getLoginItemSettings().openAtLogin;
      } catch {
        shouldEnableLoginItem = false;
      }
    }
    setControllerFullAccess(options.userDataDir, controllerKey, {
      binding,
      agentName,
      managedLoginItem: current.managedLoginItem,
    });
    if (!shouldEnableLoginItem) return;
    try {
      app.setLoginItemSettings({ openAtLogin: true });
    } catch {
      return;
    }
    try {
      setManagedLoginItem(options.userDataDir, true);
    } catch (error) {
      try {
        app.setLoginItemSettings({ openAtLogin: false });
      } catch {
        // Ignore rollback errors if macOS rejects the login item update.
      }
      throw error;
    }
  };

  const clearConsent = (controllerKey: string): void => {
    const wasManaged = loadConsent(options.userDataDir).managedLoginItem;
    clearControllerConsent(options.userDataDir, controllerKey);
    restoreLoginItemIfUnused(wasManaged);
  };

  const policyContext = (client: DesktopBridgeClient): PolicyContext => ({
    client,
    getStatus: () => fetchStatus(client),
    getLatest: () => latestStatus,
    loadConsent: () => loadConsent(options.userDataDir),
    saveFullConsent,
    clearConsent,
  });

  const hasSavedState = (): boolean =>
    Object.keys(loadConsent(options.userDataDir).controllers).length > 0 ||
    fs.existsSync(path.join(storagePath, 'desktop_bridge', 'native_config.json')) ||
    fs.existsSync(path.join(storagePath, 'desktop_bridge', 'matrix_session.json'));

  const stopActiveControl = async (): Promise<DesktopAccessSnapshot> => {
    if (!stopped && bridge?.isRunning()) {
      const results = await Promise.allSettled([
        bridge.request('revoke_control', {}),
        ...(latestStatus?.shell.enabled ? [bridge.request('revoke_shell', {})] : []),
      ]);
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) {
        const error: unknown = failure.reason;
        if (!stopped && bridge.isRunning()) {
          helperError = `Could not stop control: ${error instanceof Error ? error.message : String(error)}`;
          syncUi();
        }
        throw error;
      }
    }
    return syncUi();
  };

  const revokeAllInternal = async (): Promise<DesktopResult<DesktopAccessSnapshot>> => {
    setupAuth = undefined;
    autoScreenRecordingUntil = -Infinity;
    const hadNativeConfig = fs.existsSync(
      path.join(storagePath, 'desktop_bridge', 'native_config.json')
    );
    const { previous } = clearAllConsent(options.userDataDir);
    restoreLoginItemIfUnused(previous.managedLoginItem);
    let removalFailure: unknown;
    if (bridge) {
      if (!bridge.isRunning() && hadNativeConfig) {
        try {
          await bridge.start();
        } catch (error) {
          removalFailure ??= error;
        }
      }
      if (bridge.isRunning()) {
        for (const action of ['revoke_control', 'revoke_shell', 'stop'] as const) {
          const res = await bridge
            .request<{ status?: DesktopAccessHelperStatus }>(action, {})
            .catch(() => undefined);
          if (res?.status) latestStatus = res.status;
        }
        let current: DesktopAccessHelperStatus | null =
          latestStatus ?? (await fetchStatus(bridge).catch(() => null));
        const attempted = new Set<string>();
        while (current) {
          const nextController = current.config.controllers.find(
            (ctrl) => !attempted.has(ctrl.controller_key)
          );
          if (!nextController) break;
          attempted.add(nextController.controller_key);
          try {
            const res = await bridge.request<{ status?: DesktopAccessHelperStatus }>(
              'remove_controller',
              {
                expected_revision: current.config.revision,
                controller_key: nextController.controller_key,
              }
            );
            if (res.status) {
              latestStatus = res.status;
              current = res.status;
            } else {
              current = await fetchStatus(bridge).catch(() => null);
            }
          } catch (error) {
            removalFailure ??= error;
            current = await fetchStatus(bridge).catch(() => null);
          }
        }
        if (removalFailure !== undefined || (latestStatus?.config.controllers.length ?? 0) > 0) {
          await fetchStatus(bridge).catch(() => undefined);
        }
      }
    }
    const snapshot = syncUi();
    if ((latestStatus?.config.controllers.length ?? 0) > 0 || removalFailure !== undefined) {
      return removalFailure !== undefined
        ? toError(removalFailure)
        : {
            ok: false,
            code: 'REVOKE_INCOMPLETE',
            message: 'Some paired controllers could not be removed from this Mac.',
          };
    }
    return { ok: true, value: snapshot };
  };

  return {
    isAvailable: () => options.resolution.availability === 'available',
    noteGesture: () => {
      gestureAt = now();
    },
    noteShellApprovalGesture,
    shellApprovalContents: () => shellWindow.contents(),

    async start(): Promise<void> {
      if (stopped) return;
      syncBrowserExtension(false);
      try {
        restoreLoginItemIfUnused(loadConsent(options.userDataDir).managedLoginItem);
      } catch (error) {
        helperError = error instanceof Error ? error.message : String(error);
      }
      try {
        if (!bridge || !hasSavedState()) {
          const snapshot = buildSnapshot();
          tray.sync(snapshot);
          syncControlHud(snapshot);
          return;
        }
        await bridge.start();
        const status = await fetchStatus(bridge);
        if (
          status.config.enabled &&
          status.config.controllers.length > 0 &&
          hasLocalCapability(status.config)
        ) {
          if (status.bridge.state === 'stopped') await bridge.request('start', {});
          await reapplyConsentedGrants(
            bridge,
            latestStatus ?? status,
            loadConsent(options.userDataDir)
          );
        }
      } catch (error) {
        helperError = error instanceof Error ? error.message : String(error);
      }
      syncUi();
    },

    stop(): Promise<void> {
      stopPromise ??= (async () => {
        stopped = true;
        latestStatus = null;
        setupAuth = undefined;
        autoScreenRecordingUntil = -Infinity;
        try {
          tray.destroy();
          controlHud.dispose();
          shellWindow.destroy();
        } finally {
          await bridge?.stop();
        }
      })();
      return stopPromise;
    },

    stopActiveControl,

    async getStatus(): Promise<DesktopResult<DesktopAccessSnapshot>> {
      if (!stopped && bridge && !bridge.isRunning() && hasSavedState()) {
        try {
          await bridge.start();
          await fetchStatus(bridge);
        } catch (error) {
          helperError = error instanceof Error ? error.message : String(error);
        }
      }
      maybeAutoAdvanceScreenRecording();
      return { ok: true, value: buildSnapshot() };
    },

    // The renderer calls this on the consent click, before it waits for the agent's setup offer,
    // which may take longer than a click counts for.
    beginSetup(): Promise<DesktopResult<void>> {
      if (!consumeGesture()) return Promise.resolve({ ok: false, code: 'NO_USER_GESTURE' });
      setupAuth = { expiresAt: now() + SETUP_AUTH_TTL_MS, stage: 'login_or_pair' };
      return Promise.resolve({ ok: true, value: undefined });
    },

    login: (req: DesktopAccessLoginRequest) =>
      runBridge(authorizeLogin, async (client) => {
        if (req.replace && isBridgeRunning(latestStatus)) await client.request('stop', {});
        await client.request(
          'login',
          {
            homeserver: req.homeserver,
            method: req.method,
            ...(req.userId ? { user_id: req.userId } : {}),
            ...(req.loginToken ? { login_token: req.loginToken } : {}),
            ...(req.replace !== undefined ? { replace: req.replace } : {}),
            ...(req.cloudflareAccess !== undefined
              ? { cloudflare_access: req.cloudflareAccess }
              : {}),
          },
          LOGIN_TIMEOUT_MS
        );
        if (req.replace) {
          const { previous } = clearAllConsent(options.userDataDir);
          restoreLoginItemIfUnused(previous.managedLoginItem);
        }
        setupAuth = { expiresAt: now() + SETUP_AUTH_TTL_MS, stage: 'pair_only' };
        return syncUi();
      }),

    pair: (req: DesktopAccessPairRequest) =>
      runBridge(authorizePair, async (client): Promise<DesktopAccessPairResult> => {
        const current = latestStatus ?? (await fetchStatus(client));
        const existedBefore = current.config.controllers.some(
          (c) =>
            c.user_id === req.controller.userId &&
            c.device_id === req.controller.deviceId &&
            c.ed25519 === req.controller.ed25519
        );
        const upsertRes = await client.request<{ status?: DesktopAccessHelperStatus }>(
          'upsert_controller',
          {
            expected_revision: current.config.revision,
            controller: {
              user_id: req.controller.userId,
              device_id: req.controller.deviceId,
              ed25519: req.controller.ed25519,
            },
            allowed_requester_ids: req.allowedRequesterIds,
            allowed_agent_names: req.allowedAgentNames,
          }
        );
        const after = upsertRes.status ?? latestStatus ?? (await fetchStatus(client));
        const matched = after.config.controllers.find(
          (c) =>
            c.user_id === req.controller.userId &&
            c.device_id === req.controller.deviceId &&
            c.ed25519 === req.controller.ed25519
        );
        if (!matched)
          throw new DesktopHelperError('controller_missing', 'Upserted controller not found.');
        clearConsent(matched.controller_key);
        if (existedBefore && (isBridgeRunning(after) || isBridgeRunning(current))) {
          await revokeControllerGrants(
            client,
            matched.controller_key,
            after.shell.enabled || current.shell.enabled
          );
        }
        let res: {
          device_id?: string;
          device_ed25519?: string;
          verification?: string;
          confirmation_command?: string;
          agent_confirmation_command?: string;
        };
        try {
          res = await client.request('pair', {
            code: req.code,
            expected_revision: after.config.revision,
            controller_key: matched.controller_key,
            ...(req.cloudflareAccess !== undefined
              ? { cloudflare_access: req.cloudflareAccess }
              : {}),
          });
        } catch (error) {
          if (!existedBefore) {
            const rollbackStatus = latestStatus ?? after;
            const removeRes = await client
              .request<{ status?: DesktopAccessHelperStatus }>('remove_controller', {
                expected_revision: rollbackStatus.config.revision,
                controller_key: matched.controller_key,
              })
              .catch(() => undefined);
            if (removeRes?.status) latestStatus = removeRes.status;
          }
          syncUi();
          throw error;
        }
        setupAuth = {
          expiresAt: now() + SETUP_AUTH_TTL_MS,
          stage: 'finish',
          controllerKey: matched.controller_key,
          newlyAdded: !existedBefore,
        };
        return {
          controllerKey: matched.controller_key,
          deviceId: res.device_id ?? after.pairing.device_id ?? '',
          deviceEd25519: res.device_ed25519 ?? '',
          verification: res.verification ?? '',
          confirmationCommand: res.confirmation_command ?? '',
          ...(res.agent_confirmation_command
            ? { agentConfirmationCommand: res.agent_confirmation_command }
            : {}),
          snapshot: syncUi(),
        };
      }),

    abortSetup: async (controllerKey: string): Promise<DesktopResult<DesktopAccessSnapshot>> => {
      const auth = activeSetupAuth();
      if (!auth || auth.stage !== 'finish' || auth.controllerKey !== controllerKey) {
        return { ok: false, code: 'NO_USER_GESTURE' };
      }
      const { newlyAdded } = auth;
      setupAuth = undefined;
      if (!newlyAdded) {
        return { ok: true, value: syncUi() };
      }
      try {
        const client = await requireBridge();
        const current = latestStatus ?? (await fetchStatus(client));
        const res = await client.request<{ status?: DesktopAccessHelperStatus }>(
          'remove_controller',
          {
            expected_revision: current.config.revision,
            controller_key: controllerKey,
          }
        );
        if (res.status) latestStatus = res.status;
        return { ok: true, value: syncUi() };
      } catch (error) {
        return toError(error);
      }
    },

    finishSetup: (req: DesktopAccessFinishSetupRequest) =>
      runBridge(
        () => authorizeFinishSetup(req.controllerKey),
        async (client) => {
          autoScreenRecordingUntil = -Infinity;
          await applyFinishSetup(policyContext(client), req);
          setupAuth = undefined;
          await autoRequestNextPermission(client, latestStatus);
          return syncUi();
        }
      ),

    updateLimits: (req: DesktopAccessUpdateLimitsRequest) =>
      runBridge(consumeGesture, async (client) => {
        const before = latestStatus ?? (await fetchStatus(client));
        const hadNoGuiAppsBefore = before.config.allowed_app_ids.length === 0;
        const wasControllerFullBefore =
          req.controllerKey !== undefined &&
          isControllerFullAccessForStatus(
            loadConsent(options.userDataDir),
            before,
            req.controllerKey
          );
        const shouldAutoRequest =
          hadNoGuiAppsBefore || (req.mode === 'full' && !wasControllerFullBefore);
        if (shouldAutoRequest) autoScreenRecordingUntil = -Infinity;
        await applyUpdateLimits(policyContext(client), req);
        const after = latestStatus ?? before;
        if (after.config.allowed_app_ids.length === 0) {
          autoScreenRecordingUntil = -Infinity;
        } else if (shouldAutoRequest) {
          await autoRequestNextPermission(client, after);
        }
        return syncUi();
      }),

    removeController: (controllerKey: string) =>
      runBridge(consumeGesture, async (client) => {
        clearConsent(controllerKey);
        if (isBridgeRunning(latestStatus)) {
          await revokeControllerGrants(client, controllerKey, latestStatus?.shell.enabled === true);
        }
        const current = latestStatus ?? (await fetchStatus(client));
        const res = await client.request<{ status?: DesktopAccessHelperStatus }>(
          'remove_controller',
          {
            expected_revision: current.config.revision,
            controller_key: controllerKey,
          }
        );
        if (res.status) latestStatus = res.status;
        if (!hasGuiControllers(latestStatus)) autoScreenRecordingUntil = -Infinity;
        return syncUi();
      }),

    revokeAll: async () =>
      consumeGesture() ? revokeAllInternal() : { ok: false, code: 'NO_USER_GESTURE' },

    requestPermission: (permission: 'accessibility' | 'screen_recording') =>
      runBridge(consumeGesture, async (client) => {
        await requestPermissionInternal(client, permission);
        return syncUi();
      }),

    async relaunch(): Promise<DesktopResult<void>> {
      if (!consumeGesture()) return { ok: false, code: 'NO_USER_GESTURE' };
      await this.stop();
      options.onBeforeRelaunch?.();
      app.relaunch();
      app.exit(0);
      return { ok: true, value: undefined };
    },

    async listInstalledApps(): Promise<DesktopResult<InstalledMacApp[]>> {
      try {
        const apps = normalizeInstalledApps(await readApps());
        for (const item of apps) {
          appNamesById[item.bundleId] = item.name;
        }
        return { ok: true, value: apps };
      } catch (error) {
        return toError(error);
      }
    },

    async pickFolder(): Promise<DesktopResult<string | null>> {
      if (!consumeGesture()) return { ok: false, code: 'NO_USER_GESTURE' };
      try {
        const win = options.getMainWindow?.();
        const result = win
          ? await dialog.showOpenDialog(win, { properties: ['openDirectory'] })
          : await dialog.showOpenDialog({ properties: ['openDirectory'] });
        return { ok: true, value: result.canceled ? null : (result.filePaths[0] ?? null) };
      } catch (error) {
        return toError(error);
      }
    },

    decideShell: (req: DesktopShellDecisionRequest) =>
      runBridge(consumeDecisionGesture, async (client) => {
        await client.request('decide_shell', {
          ...(req.approvalId ? { approval_id: req.approvalId } : { command_id: req.commandId }),
          approved: req.approved,
          auto_approve_seconds: req.autoApproveSeconds ?? 0,
          ...(req.autoApproveUntilRevoked ? { auto_approve_until_revoked: true } : {}),
        });
        return syncUi();
      }),

    killShellHandle: (handleId: string) =>
      runBridge(consumeGesture, async (client) => {
        await client.request('kill_shell_handle', { handle: handleId });
        return syncUi();
      }),

    setBrowserConfig: (req: DesktopAccessSetBrowserConfigRequest) =>
      runBridge(consumeGesture, async (client) => {
        const result = await applySetBrowserConfig(policyContext(client), req, {
          allowMode: !browserModeUnsupported,
        });
        latestStatus = result.status;
        if (result.modeFallback) {
          browserModeUnsupported = true;
        } else if (result.modeSent) {
          browserModeUnsupported = false;
        }
        return syncUi();
      }),

    browserConnect: () =>
      runBridge(consumeGesture, async (client) => {
        const res = await client.request<{ status?: DesktopAccessHelperStatus }>(
          'browser_connect',
          {}
        );
        if (res.status) latestStatus = res.status;
        return syncUi();
      }),

    browserDisconnect: () =>
      runBridge(consumeGesture, async (client) => {
        const res = await client.request<{ status?: DesktopAccessHelperStatus }>(
          'browser_disconnect',
          {}
        );
        if (res.status) latestStatus = res.status;
        return syncUi();
      }),

    async openBrowserExtensionDir(): Promise<DesktopResult<DesktopAccessOpenExtensionDirResult>> {
      if (!consumeGesture()) return { ok: false, code: 'NO_USER_GESTURE' };
      const status = syncUi(true).browserExtension;
      const extensionDir =
        status?.extensionDir ?? resolveExtensionInstallDir(platform, extensionHomeDir);
      if (!status || !status.installed) {
        return {
          ok: true,
          value: {
            ok: false,
            extensionDir,
            error:
              status?.syncError ??
              'Bundled browser extension is not available in this Desktop Helper.',
          },
        };
      }
      try {
        const openError = await openPath(extensionDir);
        if (openError) {
          return { ok: true, value: { ok: false, extensionDir, error: openError } };
        }
        return { ok: true, value: { ok: true, extensionDir } };
      } catch (error) {
        return {
          ok: true,
          value: {
            ok: false,
            extensionDir,
            error: error instanceof Error ? error.message : String(error),
          },
        };
      }
    },
  };
};
