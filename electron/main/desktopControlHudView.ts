import type {
  DesktopAccessActiveAction,
  DesktopAccessHelperStatus,
  DesktopAccessSnapshot,
} from '../../src/app/lib/desktopBridge';
import { PRIMARY_SCREEN, hasActiveControlAuthority } from '../../src/app/lib/desktopAccessStatus';

export const HUD_STOP_ACCELERATOR = 'CommandOrControl+Shift+Escape';

const HIDDEN_STATE = { visible: false, label: '', stopHint: '' } as const;
const MAX_APP_LENGTH = 40;
const LABEL_PREFIX = 'Controlling ';

export type DesktopControlHudState = { visible: boolean; label: string; stopHint: string };

const clampName = (name: string): string => {
  // With the Unicode flag, only lone surrogates match; valid emoji pairs are one code point.
  const safeName = name.replace(/[\uD800-\uDFFF]/gu, '\uFFFD');
  const codePoints = Array.from(safeName);
  if (codePoints.length <= MAX_APP_LENGTH) return safeName;
  const prefix = codePoints
    .slice(0, MAX_APP_LENGTH - 3)
    .join('')
    .trimEnd();
  return `${prefix}...`;
};

const formatAppTargetName = (
  appId: string,
  appNamesById?: Readonly<Record<string, string>>
): string | undefined => {
  const trimmed = appId.trim();
  if (!trimmed || trimmed === PRIMARY_SCREEN) return undefined;
  const known = appNamesById?.[trimmed]?.trim();
  if (known) return clampName(known);
  const withoutExt = (trimmed.split(/[/\\]/).pop() ?? trimmed).replace(/\.app$/i, '');
  const segment = withoutExt.includes('.')
    ? withoutExt.split('.').filter(Boolean).pop()
    : withoutExt;
  const cleaned = segment?.trim() ?? '';
  if (!cleaned) return undefined;
  const display = /^[a-z][a-z0-9-]*$/.test(cleaned)
    ? `${cleaned.charAt(0).toUpperCase()}${cleaned.slice(1)}`
    : cleaned;
  return clampName(display);
};

const stopHintForPlatform = (platform: NodeJS.Platform): string =>
  platform === 'darwin' ? '⌘⇧Esc' : 'Ctrl+Shift+Esc';

const hasActiveAction = (
  activeAction: DesktopAccessActiveAction | null | undefined
): activeAction is DesktopAccessActiveAction => {
  if (activeAction === null || activeAction === undefined) return false;
  if (typeof activeAction === 'string') return activeAction.trim().length > 0;
  return typeof activeAction === 'object' && !Array.isArray(activeAction);
};

const extractActiveActionTarget = (
  activeAction: DesktopAccessActiveAction,
  appNamesById?: Readonly<Record<string, string>>
): string | undefined => {
  if (typeof activeAction !== 'object') return undefined;
  const label = typeof activeAction.label === 'string' ? activeAction.label.trim() : '';
  if (label && label !== PRIMARY_SCREEN) return clampName(label);
  const appId = typeof activeAction.app_id === 'string' ? activeAction.app_id : '';
  return appId ? formatAppTargetName(appId, appNamesById) : undefined;
};

const listStatusesWithActiveControl = (snapshot: DesktopAccessSnapshot) =>
  Object.values(snapshot.accounts)
    .map(({ status }) => status)
    .filter((status) => hasActiveControlAuthority({ ...snapshot, status }));

export const hasDesktopControlHudAuthority = (snapshot: DesktopAccessSnapshot): boolean =>
  listStatusesWithActiveControl(snapshot).length > 0;

const formatControlTarget = (
  status: DesktopAccessHelperStatus,
  activeAction: DesktopAccessActiveAction,
  platform: NodeJS.Platform,
  appNamesById?: Readonly<Record<string, string>>
): string => {
  const activeControllers = Object.values(status.authority.controllers).filter(
    (entry) => entry.control_available
  );
  const isComputerScope =
    activeControllers.length > 0
      ? activeControllers.some((entry) => entry.control_scope === 'computer')
      : status.authority.control_scope === 'computer';
  const allowedApps = [
    ...new Set(status.config.allowed_app_ids.map((id) => id.trim()).filter(Boolean)),
  ];
  const singleAppId =
    !isComputerScope && allowedApps.length === 1 && allowedApps[0] !== PRIMARY_SCREEN
      ? allowedApps[0]
      : undefined;
  return (
    extractActiveActionTarget(activeAction, appNamesById) ??
    (singleAppId ? formatAppTargetName(singleAppId, appNamesById) : undefined) ??
    (platform === 'darwin' ? 'your Mac' : 'this computer')
  );
};

export const deriveDesktopControlHudState = (
  snapshot: DesktopAccessSnapshot,
  options?: { platform?: NodeJS.Platform; appNamesById?: Readonly<Record<string, string>> }
): DesktopControlHudState => {
  const platform = options?.platform ?? process.platform;
  const targets = new Set<string>();
  for (const status of listStatusesWithActiveControl(snapshot)) {
    const action = status.bridge.active_action;
    if (hasActiveAction(action)) {
      targets.add(formatControlTarget(status, action, platform, options?.appNamesById));
    }
  }
  const [firstTarget] = targets;
  if (firstTarget === undefined) return { ...HIDDEN_STATE };
  return {
    visible: true,
    label: `${LABEL_PREFIX}${targets.size > 1 ? 'multiple targets' : firstTarget}`,
    stopHint: stopHintForPlatform(platform),
  };
};

export type HudViewState = {
  label: string;
  ariaLabel: string;
  tooltip: string;
  stopHint: string;
  collapsed: boolean;
};

export const makeHudViewState = (
  label: string,
  stopHint: string,
  collapsed: boolean
): HudViewState => {
  const ariaLabel = `MindRoom is controlling ${label.slice(LABEL_PREFIX.length)}`;
  return {
    label,
    ariaLabel,
    tooltip: collapsed ? `${ariaLabel}${stopHint ? ` · ${stopHint}` : ''}` : '',
    stopHint,
    collapsed,
  };
};
