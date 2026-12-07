import { normalizeHomeserverUrl } from './desktopAccountKey';
import type {
  DesktopAccessAccountSnapshot,
  DesktopAccessHelperStatus,
  DesktopAccessSnapshot,
  DesktopShellApprovalRequest,
} from './desktopBridge';

export const selectAccountSnapshot = (
  snapshot: DesktopAccessSnapshot | null,
  key: string | null
): DesktopAccessAccountSnapshot | null =>
  snapshot && key && Object.hasOwn(snapshot.accounts, key)
    ? (snapshot.accounts[key] ?? null)
    : null;

export type ScopedDesktopAccess = DesktopAccessSnapshot & {
  status: DesktopAccessHelperStatus | null;
  consent: DesktopAccessAccountSnapshot['consent'];
};

/** Supply the selected account's settings and consent to account-specific views. */
export const scopeDesktopAccessSnapshot = (
  snapshot: DesktopAccessSnapshot,
  key: string | null
): ScopedDesktopAccess => {
  const account = selectAccountSnapshot(snapshot, key);
  return { ...snapshot, status: account?.status ?? null, consent: account?.consent ?? {} };
};

export const needsDesktopAccessRevoke = ({
  config,
  bridge,
  browser,
}: DesktopAccessHelperStatus): boolean =>
  config.controllers.length > 0 ||
  config.state === 'invalid' ||
  bridge.state === 'control' ||
  bridge.state === 'observe_only' ||
  bridge.state === 'stopping' ||
  browser?.extension === 'connected';

/** The separate approval window presents one pending request at a time. */
export const selectPendingShellApproval = (
  snapshot: DesktopAccessSnapshot | null
): DesktopShellApprovalRequest | null => {
  if (!snapshot?.helperRunning) return null;
  for (const { accountKey, userId, homeserver, status } of Object.values(snapshot.accounts)) {
    const pending = status.shell.pending;
    if (pending && userId && homeserver) {
      const { approval_id, command, cwd, agent_name, requester_id, controller_key } = pending;
      return {
        approval_id,
        command,
        cwd,
        agent_name,
        requester_id,
        account_key: accountKey,
        account_user_id: userId,
        account_homeserver: normalizeHomeserverUrl(homeserver),
        controller_user_id: status.config.controllers.find(
          (ctrl) => ctrl.controller_key === controller_key
        )?.user_id,
      };
    }
  }
  return null;
};

export const PRIMARY_SCREEN = 'primary-screen';
export const FULL_ACCESS_REVIEW_REQUIRED = 'FULL_ACCESS_REVIEW_REQUIRED';

export const hasSharedFullAccessCapabilities = (
  config: DesktopAccessHelperStatus['config'] | undefined
): boolean => Boolean(config?.shell_enabled && config.allowed_app_ids.includes(PRIMARY_SCREEN));

export const hasActiveControlAuthority = (
  snapshot: Pick<ScopedDesktopAccess, 'availability' | 'helperRunning' | 'status'> | null
): boolean => {
  const status = snapshot?.status;
  if (
    snapshot?.availability !== 'available' ||
    !snapshot.helperRunning ||
    !status?.config.enabled ||
    status.bridge.state !== 'control'
  ) {
    return false;
  }
  return (
    status.authority.control_available ||
    Object.values(status.authority.controllers).some((entry) => entry.control_available)
  );
};

/** Saved Full Access consent is not a live grant. Only the paired controller's lease counts. */
export const fullAccessControlState = (
  snapshot: ScopedDesktopAccess | null,
  controllerKey: string
): 'active' | 'paused' | null => {
  const status = snapshot?.status;
  if (
    !snapshot?.helperRunning ||
    !snapshot.permissions.gui_permissions_ready ||
    snapshot.consent[controllerKey]?.mode !== 'full' ||
    !status?.config.enabled ||
    (status.bridge.state !== 'observe_only' && status.bridge.state !== 'control')
  ) {
    return null;
  }
  const grant = status.authority.controllers[controllerKey];
  return status.bridge.state === 'control' &&
    grant?.control_available &&
    grant.control_scope === 'computer'
    ? 'active'
    : 'paused';
};
