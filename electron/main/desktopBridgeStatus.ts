import path from 'node:path';
import { isDesktopAccountKey, tryDesktopAccountKey } from '../../src/app/lib/desktopAccountKey';
import type {
  DesktopAccessActiveAction,
  DesktopAccessBrowserExtensionInstall,
  DesktopAccessBrowserStatus,
  DesktopAccessControllerAuthority,
  DesktopAccessDeviceStatus,
  DesktopAccessExtensionPeer,
  DesktopAccessControllerConfig,
  DesktopAccessHelperStatus,
  DesktopAccessPermissionState,
  DesktopAccessShellControllerState,
  DesktopAccessShellHandle,
  DesktopAccessShellPending,
  DesktopBrowserConnectionState,
  DesktopBrowserMode,
  DesktopBrowserRuntimeState,
} from '../../src/app/lib/desktopBridge';

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const asString = (value: unknown, fallback = ''): string =>
  typeof value === 'string' ? value : fallback;

// IDs are compared verbatim on the helper wire. Trim only to detect blank IDs.
const asNonBlankString = (value: unknown): string => {
  const raw = asString(value);
  return raw.trim().length > 0 ? raw : '';
};

export const asNullableString = (value: unknown): string | null =>
  typeof value === 'string' ? value : null;

const asNumber = (value: unknown, fallback = 0): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;

const asStringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

const parsePermissionState = (value: unknown): DesktopAccessPermissionState => {
  const raw = isRecord(value) ? value.state : null;
  return raw === 'granted' || raw === 'missing' || raw === 'unknown' ? raw : 'unknown';
};

const parseBridgeError = (value: unknown): string | null => {
  if (typeof value === 'string') return value;
  if (isRecord(value) && typeof value.message === 'string') return value.message;
  return null;
};

const asTrimmedOptionalString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const parseActiveAction = (value: unknown): DesktopAccessActiveAction | null => {
  if (typeof value === 'string') {
    return asTrimmedOptionalString(value) ?? null;
  }
  if (!isRecord(value)) return null;
  const action =
    asTrimmedOptionalString(value.action) ??
    asTrimmedOptionalString(value.kind) ??
    asTrimmedOptionalString(value.type);
  const appId =
    asTrimmedOptionalString(value.app_id) ?? asTrimmedOptionalString(value.target_app_id);
  const label = asTrimmedOptionalString(value.label) ?? asTrimmedOptionalString(value.app_name);
  if (action || appId || label) {
    return {
      ...(action ? { action } : {}),
      ...(appId ? { app_id: appId } : {}),
      ...(label ? { label } : {}),
    };
  }
  const hasValue = Object.values(value).some((entry) =>
    typeof entry === 'string' ? entry.trim().length > 0 : entry !== null && entry !== undefined
  );
  return hasValue ? {} : null;
};

const parseBrowserMode = (value: unknown): DesktopBrowserMode | null =>
  value === 'profile' || value === 'cdp' || value === 'extension' ? value : null;

const parseBrowserRuntime = (value: unknown): DesktopBrowserRuntimeState =>
  value === 'available' || value === 'missing' ? value : 'unknown';

const asNonEmptyNullableString = (value: unknown): string | null =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;

export const normalizeBrowserExtensionInstall = (
  result: unknown,
  action: 'inspect_browser_extension' | 'install_browser_extension'
): DesktopAccessBrowserExtensionInstall | null => {
  if (!isRecord(result) || !isRecord(result.installation)) return null;
  const raw = result.installation;
  const extensionDir = asNonBlankString(raw.extension_dir);
  const extensionId = asNonBlankString(raw.extension_id);
  if (!path.isAbsolute(extensionDir) || extensionDir.includes('\0') || !extensionId) return null;

  const bundledVersion = asNonEmptyNullableString(raw.bundled_version);
  const inspecting = action === 'inspect_browser_extension';
  // The renderer's read-only setup affordance has always included a bundle that can be installed.
  // Opening the folder, by contrast, requires a usable on-disk copy from an actual install reply.
  const canInstall =
    inspecting &&
    bundledVersion !== null &&
    isRecord(raw.extension_error) &&
    raw.extension_error.code === 'extension_missing';
  const installed =
    raw.id_matches === true &&
    raw.installed_extension_id === extensionId &&
    asNonEmptyNullableString(raw.installed_version) !== null &&
    raw.extension_error === null;
  const errors: string[] = [];
  if (!canInstall) {
    const error = parseBridgeError(raw.extension_error);
    if (error) errors.push(error);
  }
  const installedManifestBrowsers = new Set<string>();
  if (Array.isArray(raw.browsers)) {
    for (const browser of raw.browsers.filter(isRecord)) {
      const name = asNonEmptyNullableString(browser.browser_name);
      if (!name) continue;
      if (browser.state === 'ready') installedManifestBrowsers.add(name);
      else if (!inspecting || browser.state !== 'missing') {
        const error = parseBridgeError(browser.error);
        if (error) errors.push(`${name}: ${error}`);
      }
    }
  }
  return {
    extensionId,
    extensionDir,
    bundledVersion,
    installed: installed || canInstall,
    installedManifestBrowsers: [...installedManifestBrowsers],
    syncError: errors.join('; ') || null,
  };
};

const parseConnectedBrowsers = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  const names = value.filter(isRecord).map((entry) => asNonEmptyNullableString(entry.browser_name));
  return [...new Set(names.filter((name) => name !== null))];
};

const parseExtensionPeer = (value: unknown): DesktopAccessExtensionPeer | null => {
  if (!isRecord(value) || (value.state !== 'connected' && value.state !== 'waiting')) return null;
  return {
    state: value.state,
    browserName: asNonEmptyNullableString(value.browser_name),
    extensionVersion: asNonEmptyNullableString(value.extension_version),
    bundledExtensionVersion: asNonEmptyNullableString(value.bundled_extension_version),
    outdated: Boolean(value.outdated),
    paused: Boolean(value.paused),
    attachedTabCount: Math.max(0, Math.trunc(asNumber(value.attached_tab_count))),
    connectedBrowsers: parseConnectedBrowsers(value.connected_browsers),
  };
};

const parseBrowserStatus = (raw: Record<string, unknown>): DesktopAccessBrowserStatus => {
  const configured = raw.configured === true;
  const extension: DesktopBrowserConnectionState =
    raw.extension === 'connected' ||
    raw.extension === 'disconnected' ||
    raw.extension === 'disabled'
      ? raw.extension
      : configured
        ? 'disconnected'
        : 'disabled';
  return {
    configured,
    mode: parseBrowserMode(raw.mode),
    cdp_url: asNullableString(raw.cdp_url),
    allow_loopback: typeof raw.allow_loopback === 'boolean' ? raw.allow_loopback : null,
    executable_path: asNullableString(raw.executable_path),
    user_data_dir: asNullableString(raw.user_data_dir),
    runtime: parseBrowserRuntime(raw.runtime),
    extension,
    reconnect_token_configured: Boolean(raw.reconnect_token_configured),
    last_error: parseBridgeError(raw.last_error),
    stable_targeting: Boolean(raw.stable_targeting),
  };
};

const normalizeDevice = (raw: Record<string, unknown>): DesktopAccessDeviceStatus['device'] => {
  const helper = isRecord(raw.helper) ? raw.helper : null;
  const perms = isRecord(raw.permissions) ? raw.permissions : null;
  const accessibility = parsePermissionState(perms?.accessibility);
  const screenRecording = parsePermissionState(perms?.screen_recording);
  return {
    helper: { state: asString(helper?.state, 'running'), version: asString(helper?.version) },
    permissions: {
      accessibility,
      screen_recording: screenRecording,
      gui_permissions_ready:
        typeof perms?.gui_permissions_ready === 'boolean'
          ? perms.gui_permissions_ready
          : accessibility === 'granted' && screenRecording === 'granted',
    },
    extensionPeer: parseExtensionPeer(raw.extension_peer),
  };
};

const normalizeSlotStatus = (raw: Record<string, unknown>): DesktopAccessHelperStatus => {
  const cfg = isRecord(raw.config) ? raw.config : {};
  const pairing = isRecord(raw.pairing) ? raw.pairing : {};
  const bridge = isRecord(raw.bridge) ? raw.bridge : {};
  const authority = isRecord(raw.authority) ? raw.authority : {};
  const shell = isRecord(raw.shell) ? raw.shell : {};
  const browser = isRecord(raw.browser) ? raw.browser : {};

  const controllers: DesktopAccessControllerConfig[] = Array.isArray(cfg.controllers)
    ? cfg.controllers.filter(isRecord).map((entry) => ({
        controller_key: asString(entry.controller_key),
        pairing_id: asNonEmptyNullableString(entry.pairing_id),
        user_id: asString(entry.user_id),
        device_id: asString(entry.device_id),
        ed25519: asString(entry.ed25519),
        allowed_requester_ids: asStringArray(entry.allowed_requester_ids),
        allowed_agent_names: asStringArray(entry.allowed_agent_names),
      }))
    : [];

  const authControllers: Record<string, DesktopAccessControllerAuthority> = {};
  if (isRecord(authority.controllers)) {
    for (const [key, entry] of Object.entries(authority.controllers)) {
      if (!isRecord(entry)) continue;
      authControllers[key] = {
        control_available: Boolean(entry.control_available),
        lease_remaining_seconds: asNumber(entry.lease_remaining_seconds),
        control_scope: asString(entry.control_scope, 'saved_apps'),
      };
    }
  }

  const shellControllers: Record<string, DesktopAccessShellControllerState> = {};
  if (isRecord(shell.controllers)) {
    for (const [key, entry] of Object.entries(shell.controllers)) {
      if (!isRecord(entry)) continue;
      shellControllers[key] = {
        auto_approve_remaining_seconds: asNumber(entry.auto_approve_remaining_seconds),
        auto_approve_until_revoked: Boolean(entry.auto_approve_until_revoked),
      };
    }
  }

  const pendingRaw = isRecord(shell.pending) ? shell.pending : null;
  const pendingApprovalId = asNonBlankString(pendingRaw?.approval_id);
  const expiresAtMs = pendingRaw?.expires_at_ms;
  const pending: DesktopAccessShellPending | null =
    pendingRaw && pendingApprovalId
      ? {
          approval_id: pendingApprovalId,
          command: asString(pendingRaw.command),
          cwd: asString(pendingRaw.cwd),
          ...(typeof expiresAtMs === 'number' && Number.isFinite(expiresAtMs)
            ? { expires_at_ms: expiresAtMs }
            : {}),
          ...(typeof pendingRaw.requester_id === 'string'
            ? { requester_id: pendingRaw.requester_id }
            : {}),
          ...(typeof pendingRaw.agent_name === 'string'
            ? { agent_name: pendingRaw.agent_name }
            : {}),
          ...(typeof pendingRaw.controller_key === 'string'
            ? { controller_key: pendingRaw.controller_key }
            : {}),
        }
      : null;

  const handles: DesktopAccessShellHandle[] = Array.isArray(shell.handles)
    ? shell.handles.filter(isRecord).map((h) => ({
        handle: asString(h.handle),
        command: asString(h.command_preview),
        state: asString(h.state),
        ...(typeof h.started_at_ms === 'number' ? { started_at_ms: h.started_at_ms } : {}),
      }))
    : [];

  const configState =
    cfg.state === 'ready' || cfg.state === 'missing' || cfg.state === 'invalid'
      ? cfg.state
      : 'missing';
  const bridgeState =
    bridge.state === 'stopped' ||
    bridge.state === 'observe_only' ||
    bridge.state === 'control' ||
    bridge.state === 'stopping' ||
    bridge.state === 'faulted'
      ? bridge.state
      : 'stopped';
  return {
    config: {
      state: configState,
      revision: asNumber(cfg.revision),
      enabled: Boolean(cfg.enabled),
      controllers,
      allowed_app_ids: asStringArray(cfg.allowed_app_ids),
      file_roots: asStringArray(cfg.file_roots),
      shell_enabled: Boolean(cfg.shell_enabled),
    },
    pairing: {
      state: asString(pairing.state, 'unpaired'),
      session_state: asString(pairing.session_state, 'missing'),
      homeserver: asNullableString(pairing.homeserver),
      user_id: asNullableString(pairing.user_id),
      device_id: asNullableString(pairing.device_id),
    },
    bridge: {
      state: bridgeState,
      active_action: parseActiveAction(bridge.active_action),
      last_error: parseBridgeError(bridge.last_error),
    },
    authority: {
      control_available: Boolean(authority.control_available),
      lease_remaining_seconds: asNumber(authority.lease_remaining_seconds),
      control_scope: asString(authority.control_scope, 'saved_apps'),
      controllers: authControllers,
    },
    shell: {
      enabled: Boolean(shell.enabled),
      ready: Boolean(shell.ready),
      pending,
      auto_approve_remaining_seconds: asNumber(shell.auto_approve_remaining_seconds),
      auto_approve_until_revoked: Boolean(shell.auto_approve_until_revoked),
      active_request_id: asNullableString(shell.active_request_id),
      handles,
      controllers: shellControllers,
    },
    browser: parseBrowserStatus(browser),
  };
};

export const normalizeHelperStatus = (raw: unknown): DesktopAccessDeviceStatus | null => {
  if (!isRecord(raw) || !isRecord(raw.device) || !isRecord(raw.accounts)) return null;
  const accounts: DesktopAccessDeviceStatus['accounts'] = {};
  for (const [key, slot] of Object.entries(raw.accounts)) {
    if (!isDesktopAccountKey(key) || !isRecord(slot) || slot.account_key !== key) continue;
    const normalized = normalizeSlotStatus(slot);
    const { homeserver, user_id: userId } = normalized.pairing;
    if (
      (homeserver !== null || userId !== null) &&
      tryDesktopAccountKey(homeserver, userId) !== key
    )
      continue;
    accounts[key] = normalized;
  }
  return { device: normalizeDevice(raw.device), accounts };
};
