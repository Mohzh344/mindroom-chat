import { shadowPadding } from '../hudGeometry';
import type {
  DesktopAccessActiveAction,
  DesktopAccessSnapshot,
} from '../../src/app/lib/desktopBridge';

export const HUD_STOP_URL = 'https://stop.mindroom-hud.invalid/';
export const HUD_TOGGLE_COLLAPSE_URL = 'https://toggle.mindroom-hud.invalid/';
export const HUD_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'";

const PRIMARY_SCREEN = 'primary-screen';
const HIDDEN_STATE = { visible: false, label: '', stopHint: '' } as const;
const MAX_APP_LENGTH = 40;
const LABEL_PREFIX = 'Controlling ';

export type DesktopControlHudState = { visible: boolean; label: string; stopHint: string };
const HTML_ESCAPE: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (ch) => HTML_ESCAPE[ch] ?? ch);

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

export const hasActiveControlAuthority = (snapshot: DesktopAccessSnapshot): boolean => {
  const status = snapshot.status;
  if (
    snapshot.availability !== 'available' ||
    !snapshot.helperRunning ||
    !status?.config.enabled ||
    status.bridge.state !== 'control'
  ) {
    return false;
  }
  if (status.authority.control_available) return true;
  return Object.values(status.authority.controllers).some((entry) => entry.control_available);
};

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

export const deriveDesktopControlHudState = (
  snapshot: DesktopAccessSnapshot,
  options?: { platform?: NodeJS.Platform; appNamesById?: Readonly<Record<string, string>> }
): DesktopControlHudState => {
  const status = snapshot.status;
  if (!status || !hasActiveControlAuthority(snapshot)) {
    return { ...HIDDEN_STATE };
  }
  const activeAction = status.bridge.active_action;
  if (!hasActiveAction(activeAction)) {
    return { ...HIDDEN_STATE };
  }
  const platform = options?.platform ?? process.platform;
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
  const target =
    extractActiveActionTarget(activeAction, options?.appNamesById) ??
    (singleAppId ? formatAppTargetName(singleAppId, options?.appNamesById) : undefined) ??
    (platform === 'darwin' ? 'your Mac' : 'this computer');
  return {
    visible: true,
    label: `${LABEL_PREFIX}${target}`,
    stopHint: stopHintForPlatform(platform),
  };
};

// Small-size rendition of the frame, mirrored wings and cube faces in the illuminated M artwork.
const WING = `<path fill="url(#wing)" d="M189 233 311 157 495.6943 275.1646 375.8232 349.8894Z M189 233 288 295V638L189 575Z M288 297 405 365V578L288 638Z M189 604 287.5 660V785L189 729Z M287.5 660 405 583V709L287.5 785Z"/><path fill="#153f5a" opacity=".44" d="M189 233 288 295V638L189 575Z M189 604 287.5 660V785L189 729Z"/>`;
const BRAND = `<span class="brand" aria-hidden="true"><svg class="mr-mark" viewBox="152 112 720 720" aria-hidden="true">
<defs><linearGradient id="wing" x2="0" y2="1"><stop stop-color="#8ae6de"/><stop offset=".48" stop-color="#2c8aa3"/><stop offset="1" stop-color="#0f3c5c"/></linearGradient>
<linearGradient id="gold" x2="0" y2="1"><stop stop-color="#fff8c9"/><stop offset=".5" stop-color="#f5bc54"/><stop offset="1" stop-color="#b46a1e"/></linearGradient></defs>
<path fill="#0d314c" fill-rule="evenodd" d="M168.5 222.5 311.5 134.5 512 264.5 712.5 134.5 855.5 222.5V741.5L735.5 809.5 599.5 719.5V589.5L512 643.5 424.5 589.5V719.5L288.5 809.5 168.5 741.5Z M512 268.78 662.92 362.86V544.16L512 639.22 361.08 544.16V362.86Z"/>
${WING}<g transform="translate(1024 0) scale(-1 1)">${WING}</g>
<g class="mr-cube"><path fill="#704722" d="M358 361 512 265 666 361V546L512 643 358 546Z"/>
<path fill="url(#gold)" d="M404 364 512 298 620 364 512 432Z M382.5 403 487 470V598L382.5 533Z M641.5 403 537 470V598L641.5 533Z"/></g>
</svg><span class="rec-dot"></span></span>`;
const GRIP = `<svg class="grip expanded-only" viewBox="0 0 8 12" fill="currentColor" aria-hidden="true"><path d="M2 2h1v1H2zm3 0h1v1H5zM2 5.5h1v1H2zm3 0h1v1H5zM2 9h1v1H2zm3 0h1v1H5z"/></svg>`;
const icon = (geometry: string) => `<svg viewBox="0 0 16 16" aria-hidden="true">${geometry}</svg>`;
const toggleButton = (collapsed: boolean) => {
  const action = collapsed ? 'Expand' : 'Minimize';
  const path = collapsed ? 'M9 3h4v4m0-4L9 7M7 13H3V9m0 4 4-4' : 'M4 8h8';
  return `<a class="icon-btn ${collapsed ? 'compact-only' : 'expanded-only'}" href="${HUD_TOGGLE_COLLAPSE_URL}" role="button" draggable="false" aria-label="${action} control pill" title="${action}">${icon(`<path d="${path}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`)}</a>`;
};

const HUD_STYLES = `
*{box-sizing:border-box}
html,body{margin:0;background:transparent;overflow:hidden}
body{user-select:none;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif}
.pill{--surface:#202329;--muted:#c1c9d5;display:flex;width:max-content;height:34px;align-items:center;gap:6px;padding:0 5px 0 8px;border-radius:999px;background:var(--surface);color:#f8fafc;border:1px solid #ffffff26;box-shadow:0 4px 12px #0005,0 1px 2px #0003;cursor:grab;touch-action:none}
.pill.collapsed{height:30px;padding:0 7px}
.pill.dragging,.pill.dragging a{cursor:grabbing}
.brand{position:relative;width:18px;height:18px}.mr-mark{display:block;width:100%;height:100%;overflow:visible}
.mr-cube{animation:hum 5.6s ease-in-out infinite}
.rec-dot{position:absolute;width:6.5px;height:6.5px;right:-2px;bottom:-2px;background:#ef4444;border:1.5px solid var(--surface);border-radius:50%;animation:breathe 3.8s ease-in-out infinite}
.grip{width:8px;height:12px;color:var(--muted);opacity:.68}
.label{max-width:320px;font-size:12.5px;font-weight:550;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hint,.sep{color:var(--muted);font-size:11px;white-space:nowrap}
a{display:inline-flex;align-items:center;justify-content:center;flex:none;height:22px;border-radius:999px;color:inherit;text-decoration:none;cursor:pointer}
.pill .compact-only,.pill.collapsed .expanded-only,.pill.no-hint .hint,.pill.no-hint .sep{display:none}
.pill.collapsed .compact-only{display:inline-flex}
a svg{width:14px;height:14px}.icon-btn,.stop-mini{width:22px}
.icon-btn:hover{background:#7f8fa22e}.icon-btn:active{background:#7f8fa24d}
.stop,.stop-mini{background:#b91c1c;color:#fff}.stop{padding:0 10px;font-size:12px;font-weight:650}
.stop:hover,.stop-mini:hover{background:#c92222}.stop:active,.stop-mini:active{background:#991b1b}
@keyframes hum{0%,100%{filter:brightness(1) drop-shadow(0 0 10px rgba(255,220,120,.2))}50%{filter:brightness(1.13) drop-shadow(0 0 24px rgba(255,226,140,.52))}}
@keyframes breathe{0%,100%{opacity:.96;box-shadow:0 0 4px rgba(239,68,68,.45)}50%{opacity:.64;box-shadow:0 0 2px rgba(239,68,68,.2)}}
@media (prefers-color-scheme: light){.pill{--surface:#f8fafc;--muted:#475569;color:#172033;border-color:#0f172a26;box-shadow:0 4px 12px #0f172a24,0 1px 2px #0f172a14}}
@media (prefers-reduced-motion: reduce){.mr-cube,.rec-dot{animation:none}}
`;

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

export const buildDesktopControlHudHtml = (
  label: string,
  stopHint: string,
  collapsed = false,
  platform = process.platform
): string => {
  const { ariaLabel, tooltip } = makeHudViewState(label, stopHint, collapsed);
  const shortcut = escapeHtml(stopHint);
  const stop = `href="${HUD_STOP_URL}" role="button" draggable="false"`;
  const controls = `${GRIP}${BRAND}<span class="label expanded-only">${escapeHtml(label)}</span><span class="sep expanded-only" aria-hidden="true">·</span><span class="hint expanded-only">${shortcut}</span>${toggleButton(false)}<a class="stop expanded-only" ${stop}>Stop</a><a class="stop-mini compact-only" ${stop} aria-label="Stop MindRoom control" title="Stop${shortcut ? ` (${shortcut})` : ''}">${icon('<rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor"/>')}</a>${toggleButton(true)}`;
  const title = tooltip ? ` title="${escapeHtml(tooltip)}"` : '';
  const padding = Object.values(shadowPadding(platform))
    .map((px) => `${px}px`)
    .join(' ');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="${HUD_CSP}"><style>${HUD_STYLES}body{padding:${padding}}</style></head><body><div class="pill${collapsed ? ' collapsed' : ''}${stopHint ? '' : ' no-hint'}" role="status" aria-live="polite" aria-label="${escapeHtml(ariaLabel)}"${title}>${controls}</div></body></html>`;
};
