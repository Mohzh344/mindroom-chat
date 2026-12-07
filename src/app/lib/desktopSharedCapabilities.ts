import { PRIMARY_SCREEN } from './desktopAccessStatus';
import type { DesktopAccessHelperStatus, DesktopAccessUpdateLimitsRequest } from './desktopBridge';

/** Full Access enables both capabilities; another controller's consent locks shared settings. */
export const resolveSharedDesktopCapabilities = (
  config:
    Pick<DesktopAccessHelperStatus['config'], 'allowed_app_ids' | 'shell_enabled'> | undefined,
  draft: Pick<DesktopAccessUpdateLimitsRequest, 'mode' | 'controllerKey' | 'shellEnabled'> & {
    fullScreen?: boolean;
  },
  fullConsentKeys: readonly string[]
) => {
  const locked = fullConsentKeys.some((key) => key !== draft.controllerKey);
  const full = draft.mode === 'full';
  const savedScreen = config?.allowed_app_ids.includes(PRIMARY_SCREEN) ?? false;
  const savedShell = config?.shell_enabled ?? false;
  return {
    locked,
    fullScreen: full || (locked ? savedScreen : (draft.fullScreen ?? savedScreen)),
    shellEnabled: full || (locked ? savedShell : (draft.shellEnabled ?? savedShell)),
  };
};
