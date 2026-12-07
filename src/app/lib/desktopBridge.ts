/** Shell-level events pushed from the Electron main process to the page. */
export type DesktopShellEvent =
  | { type: 'fullscreen'; value: boolean }
  | { type: 'zoom'; action: 'in' | 'out' | 'reset' }
  | { type: 'find'; action: 'open' | 'next' | 'previous' }
  | { type: 'window-hidden' }
  | { type: 'window-focus'; focused: boolean }
  | { type: 'update-status' }
  | { type: 'swipe-tracking'; enabled: boolean }
  | { type: 'scroll-gesture'; phase: 'begin' | 'end' | 'cancel' }
  | { type: 'swipe'; direction: 'left' | 'right' }
  | { type: 'desktop-access-status'; snapshot: DesktopAccessSnapshot }
  | { type: 'shell-approval-status'; pending: DesktopShellApprovalRequest | null }
  | { type: 'open-desktop-access-settings' };
export type DesktopResult<T> =
  { ok: true; value: T } | { ok: false; code: string; message?: string };
export type DesktopSignInRequest = { homeserver: string; callback: string };
export type DesktopUpdateCheckOutcome = 'none' | 'found' | 'error';
export type DesktopUpdateCheckResult = { outcome: DesktopUpdateCheckOutcome; version?: string };
export type DesktopUpdateBridge = {
  status: () => Promise<{ version?: string }>;
  check: () => Promise<DesktopUpdateCheckResult>;
  install: () => Promise<void>;
};
export type DesktopQuickCaptureBridge = {
  hide: () => Promise<void>;
  openScreenRecordingSettings: () => Promise<void>;
  vibrancy?: boolean;
  captureScreenshot?: (
    target: 'window' | 'screen'
  ) => Promise<DesktopResult<{ bytes: Uint8Array; name: string }>>;
};

export type DesktopAccessAvailability =
  'available' | 'unsupported_platform' | 'unsupported_arch' | 'helper_missing';

export type DesktopAccessPermissionState = 'granted' | 'missing' | 'unknown';
export type DesktopAccessMode = 'full' | 'restricted';
export type DesktopBrowserMode = 'profile' | 'cdp' | 'extension';
export type DesktopBrowserRuntimeState = 'available' | 'missing' | 'unknown';
export type DesktopBrowserConnectionState = 'connected' | 'disconnected' | 'disabled';

export interface DesktopAccessExtensionPeer {
  state: 'connected' | 'waiting';
  browserName: string | null;
  extensionVersion: string | null;
  bundledExtensionVersion?: string | null;
  outdated?: boolean;
  paused: boolean;
  attachedTabCount: number;
  connectedBrowsers: string[];
}

export type DesktopAccessBrowserExtensionInstall = {
  extensionId: string;
  extensionDir: string;
  bundledVersion?: string | null;
  installed: boolean;
  installedManifestBrowsers: string[];
  syncError: string | null;
};

export type DesktopAccessOpenExtensionDirResult = {
  ok: boolean;
  extensionDir: string;
  error?: string;
};

export type DesktopAccessBrowserStatus = {
  configured: boolean;
  /** Non-null when the running desktop helper advertises browser connection modes. */
  mode: DesktopBrowserMode | null;
  cdp_url: string | null;
  /** Non-null when the running desktop helper advertises loopback access policy. */
  allow_loopback: boolean | null;
  executable_path: string | null;
  user_data_dir: string | null;
  runtime: DesktopBrowserRuntimeState;
  extension: DesktopBrowserConnectionState;
  reconnect_token_configured: boolean;
  last_error: string | null;
  stable_targeting: boolean;
};

export type DesktopAccessControllerConfig = {
  controller_key: string;
  pairing_id?: string | null;
  user_id: string;
  device_id: string;
  ed25519: string;
  allowed_requester_ids: string[];
  allowed_agent_names: string[];
};

export type DesktopAccessControllerAuthority = {
  control_available: boolean;
  lease_remaining_seconds: number;
  control_scope: string;
};

export type DesktopAccessShellPending = {
  approval_id: string;
  command: string;
  cwd: string;
  requester_id?: string;
  agent_name?: string;
  controller_key?: string;
  expires_at_ms?: number;
};

/** Only the selected request and the identities displayed by the separate approval window. */
export type DesktopShellApprovalRequest = Pick<
  DesktopAccessShellPending,
  'approval_id' | 'command' | 'cwd' | 'requester_id' | 'agent_name'
> & {
  account_key: string;
  account_user_id: string;
  account_homeserver: string;
  controller_user_id?: string;
};

export type DesktopAccessShellHandle = {
  handle: string;
  command: string;
  state: string;
  started_at_ms?: number;
};

export type DesktopAccessShellControllerState = {
  auto_approve_remaining_seconds: number;
  auto_approve_until_revoked: boolean;
};

export type DesktopAccessActiveAction =
  | string
  | {
      action?: string | null;
      app_id?: string | null;
      label?: string | null;
    };

export type DesktopAccessHelperStatus = {
  config: {
    state: 'ready' | 'missing' | 'invalid';
    revision: number;
    enabled: boolean;
    controllers: DesktopAccessControllerConfig[];
    allowed_app_ids: string[];
    file_roots: string[];
    shell_enabled: boolean;
  };
  pairing: {
    state: string;
    session_state: string;
    homeserver: string | null;
    user_id: string | null;
    device_id: string | null;
  };
  bridge: {
    state: 'stopped' | 'observe_only' | 'control' | 'stopping' | 'faulted';
    active_action: DesktopAccessActiveAction | null;
    last_error: string | null;
  };
  authority: {
    control_available: boolean;
    lease_remaining_seconds: number;
    control_scope: string;
    controllers: Record<string, DesktopAccessControllerAuthority>;
  };
  shell: {
    enabled: boolean;
    ready: boolean;
    pending: DesktopAccessShellPending | null;
    auto_approve_remaining_seconds: number;
    auto_approve_until_revoked: boolean;
    active_request_id: string | null;
    handles: DesktopAccessShellHandle[];
    controllers: Record<string, DesktopAccessShellControllerState>;
  };
  browser?: DesktopAccessBrowserStatus;
};

export type DesktopAccessDeviceStatus = {
  device: {
    helper: {
      state: string;
      version: string;
    };
    permissions: {
      accessibility: DesktopAccessPermissionState;
      screen_recording: DesktopAccessPermissionState;
      gui_permissions_ready: boolean;
    };
    extensionPeer: DesktopAccessExtensionPeer | null;
  };
  accounts: Record<string, DesktopAccessHelperStatus>;
};

export type DesktopAccessConsentRecord = {
  mode: 'full';
  grantedAt: number;
  agentName?: string;
};

export type DesktopAccessAccountSnapshot = {
  accountKey: string;
  homeserver: string | null;
  userId: string | null;
  status: DesktopAccessHelperStatus;
  consent: Record<string, DesktopAccessConsentRecord>;
};

export type DesktopAccessSnapshot = {
  accounts: Record<string, DesktopAccessAccountSnapshot>;
  availability: DesktopAccessAvailability;
  helperRunning: boolean;
  helperError: string | null;
  helperVersion: string | null;
  permissions: {
    accessibility: DesktopAccessPermissionState;
    screen_recording: DesktopAccessPermissionState;
    gui_permissions_ready: boolean;
  };
  relaunchRequired: boolean;
  browserExtension: DesktopAccessBrowserExtensionInstall | null;
  browserExtensionPeer: DesktopAccessExtensionPeer | null;
};

export type DesktopAccessLoginRequest = {
  homeserver: string;
  userId: string;
  method: 'sso' | 'auto' | 'password';
  loginToken?: string;
  replace?: boolean;
  cloudflareAccess?: boolean;
};

export type DesktopAccessPairRequest = {
  controller: {
    userId: string;
    deviceId: string;
    ed25519: string;
  };
  allowedRequesterIds: string[];
  allowedAgentNames: string[];
  code: string;
  cloudflareAccess?: boolean;
};

export type DesktopAccessPairResult = {
  controllerKey: string;
  deviceId: string;
  deviceEd25519: string;
  verification: string;
  confirmationCommand: string;
  agentConfirmationCommand?: string;
  snapshot: DesktopAccessSnapshot;
};

export type DesktopAccessFinishSetupRequest = {
  controllerKey: string;
  agentName?: string;
  mode: DesktopAccessMode;
  allowedAppIds?: string[];
  fileRoots?: string[];
  shellEnabled?: boolean;
  controlDurationSeconds?: number;
  shellAutoApproveSeconds?: number;
  shellAutoApproveUntilRevoked?: boolean;
};

export type DesktopAccessUpdateLimitsRequest = {
  controllerKey?: string;
  agentName?: string;
  mode?: DesktopAccessMode;
  resumeOnly?: boolean;
  allowedAppIds?: string[];
  fileRoots?: string[];
  shellEnabled?: boolean;
  controlDurationSeconds?: number;
  revokeControl?: boolean;
  shellAutoApproveSeconds?: number;
  shellAutoApproveUntilRevoked?: boolean;
  revokeShell?: boolean;
};

export type DesktopAccessSetBrowserConfigRequest = {
  enabled: boolean;
  mode?: DesktopBrowserMode;
  cdpUrl?: string | null;
  allowLoopback?: boolean;
};

export type DesktopShellDecisionRequest = {
  approvalId: string;
  approved: boolean;
  autoApproveSeconds?: number;
  autoApproveUntilRevoked?: boolean;
};

export type InstalledMacApp = {
  bundleId: string;
  name: string;
  path: string;
};

export type DesktopAccessBridge = {
  /**
   * Reconnect can retry a stopped helper and returns an error if the attempt fails.
   * Passive reads and skipped reconnects still return a snapshot.
   */
  status: (mode?: 'reconnect') => Promise<DesktopResult<DesktopAccessSnapshot>>;
  /**
   * Opens the setup authorization from the click that just happened, so `login`, `pair` and
   * `finishSetup` still pass when the steps before them (the agent's setup offer, sign-in) outlast
   * the few seconds a click counts for. Call it first, before any waiting.
   */
  beginSetup: (accountKey: string) => Promise<DesktopResult<void>>;
  login: (
    request: DesktopAccessLoginRequest,
    accountKey: string
  ) => Promise<DesktopResult<DesktopAccessSnapshot>>;
  pair: (
    request: DesktopAccessPairRequest,
    accountKey: string
  ) => Promise<DesktopResult<DesktopAccessPairResult>>;
  abortSetup: (
    controllerKey: string,
    accountKey: string
  ) => Promise<DesktopResult<DesktopAccessSnapshot>>;
  finishSetup: (
    request: DesktopAccessFinishSetupRequest,
    accountKey: string
  ) => Promise<DesktopResult<DesktopAccessSnapshot>>;
  updateLimits: (
    request: DesktopAccessUpdateLimitsRequest,
    accountKey: string
  ) => Promise<DesktopResult<DesktopAccessSnapshot>>;
  removeController: (
    controllerKey: string,
    accountKey: string
  ) => Promise<DesktopResult<DesktopAccessSnapshot>>;
  revokeAccount: (accountKey: string) => Promise<DesktopResult<DesktopAccessSnapshot>>;
  revokeAll: () => Promise<DesktopResult<DesktopAccessSnapshot>>;
  requestPermission: (
    permission: 'accessibility' | 'screen_recording'
  ) => Promise<DesktopResult<DesktopAccessSnapshot>>;
  relaunch: () => Promise<DesktopResult<void>>;
  listInstalledApps: () => Promise<DesktopResult<InstalledMacApp[]>>;
  pickFolder: () => Promise<DesktopResult<string | null>>;
  killShellHandle: (
    handle: string,
    accountKey: string
  ) => Promise<DesktopResult<DesktopAccessSnapshot>>;
  setBrowserConfig: (
    request: DesktopAccessSetBrowserConfigRequest,
    accountKey: string
  ) => Promise<DesktopResult<DesktopAccessSnapshot>>;
  browserConnect: (accountKey: string) => Promise<DesktopResult<DesktopAccessSnapshot>>;
  browserDisconnect: (accountKey: string) => Promise<DesktopResult<DesktopAccessSnapshot>>;
  openBrowserExtensionDir: () => Promise<DesktopResult<DesktopAccessOpenExtensionDirResult>>;
};

export type DesktopShellApprovalBridge = {
  status: () => Promise<DesktopResult<DesktopShellApprovalRequest | null>>;
  decideShell: (
    request: DesktopShellDecisionRequest,
    accountKey: string
  ) => Promise<DesktopResult<void>>;
};

/** What hands the page a URL the system opened: Capacitor's App plugin, or the desktop bridge. */
export type AppUrlPlugin = {
  addListener(
    eventName: 'appUrlOpen',
    listener: (event: { url?: string }) => void
  ): Promise<unknown>;
  getLaunchUrl(): Promise<{ url?: string } | undefined>;
};

export type DesktopProvisioningRequest = {
  method: 'GET' | 'POST' | 'DELETE';
  url: string;
  openIdToken: string;
  body?: string;
};

export type DesktopProvisioningResponse = { status: number; text: string };

/**
 * The preload bridge exposed on `window.mindroomDesktop` in the Electron desktop app.
 * Later phases extend this type alongside `electron/preload.ts`.
 */
export type DesktopBridge = {
  onShellEvent: (listener: (event: DesktopShellEvent) => void) => () => void;
  startSignIn: (request: DesktopSignInRequest) => Promise<DesktopResult<string>>;
  openSignIn: (url: string) => Promise<DesktopResult<void>>;
  showMainWindow: () => Promise<DesktopResult<void>>;
  setBadge: (count: number) => void;
  setDebugMode?: (enabled: boolean) => void;
  isWindowFocused: () => boolean;
  screenShare: boolean;
  customTitlebar?: boolean;
  titlebarControlsLeft?: number;
  appUrl: AppUrlPlugin;
  update?: DesktopUpdateBridge;
  quickCapture?: DesktopQuickCaptureBridge;
  provisioningRequest?: (
    req: DesktopProvisioningRequest
  ) => Promise<DesktopResult<DesktopProvisioningResponse>>;
  desktopAccess?: DesktopAccessBridge;
  shellApproval?: DesktopShellApprovalBridge;
};

declare global {
  interface Window {
    mindroomDesktop?: DesktopBridge;
  }
}
