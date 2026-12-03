import type { DesktopAccessHelperStatus, DesktopAccessSnapshot } from './desktopBridge';

export const PRIMARY_SCREEN = 'primary-screen';
export const FULL_ACCESS_REVIEW_REQUIRED = 'FULL_ACCESS_REVIEW_REQUIRED';

export const hasSharedFullAccessCapabilities = (
  config: DesktopAccessHelperStatus['config'] | undefined
): boolean => Boolean(config?.shell_enabled && config.allowed_app_ids.includes(PRIMARY_SCREEN));

export const hasActiveControlAuthority = (snapshot: DesktopAccessSnapshot | null): boolean => {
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
  snapshot: DesktopAccessSnapshot | null,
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
