import { Menu, Tray, nativeImage } from 'electron';
import {
  fullAccessControlState,
  hasActiveControlAuthority,
  needsDesktopAccessRevoke,
  scopeDesktopAccessSnapshot,
  type ScopedDesktopAccess,
} from '../../src/app/lib/desktopAccessStatus';
import type { DesktopAccessSnapshot } from '../../src/app/lib/desktopBridge';

// 16x16 monochrome monitor silhouette PNG (opaque black on transparent for macOS template rendering).
const TRAY_ICON_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAANElEQVR42mNgGEzgP4kYq2ZSLUMRIMfFeA3A6+ShYQDJYUBRLFCcDhjICAOyUiVVkvQgAwBLsEe5PI+g7gAAAABJRU5ErkJggg==';

export type DesktopAccessTrayCallbacks = {
  onRevokeAll: () => void;
  onOpenMainWindow: () => void;
  onOpenSettings: () => void;
};

export type DesktopAccessTrayHandle = {
  sync(snapshot: DesktopAccessSnapshot): void;
  destroy(): void;
};

const isBridgeActive = (snapshot: ScopedDesktopAccess): boolean => {
  const state = snapshot.status?.bridge.state;
  return (
    snapshot.helperRunning &&
    (state === 'observe_only' || state === 'control' || state === 'stopping')
  );
};

const accountSnapshots = (snapshot: DesktopAccessSnapshot): ScopedDesktopAccess[] =>
  Object.keys(snapshot.accounts).map((key) => scopeDesktopAccessSnapshot(snapshot, key));

const fullAccessAgentNames = (accounts: ScopedDesktopAccess[]): string[] => {
  const names: string[] = [];
  const seen = new Set<string>();
  const add = (name: string | undefined): void => {
    const trimmed = name?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    names.push(trimmed);
  };
  for (const account of accounts) {
    const controllers = account.status?.config.controllers ?? [];
    for (const [key, consent] of Object.entries(account.consent)) {
      if (fullAccessControlState(account, key) !== 'active') continue;
      if (consent.agentName) {
        add(consent.agentName);
        continue;
      }
      const matched = controllers.find((c) => c.controller_key === key);
      if (matched) {
        for (const agent of matched.allowed_agent_names) add(agent);
      }
    }
  }
  return names;
};

const formatAccountStatusLabel = (accounts: ScopedDesktopAccess[]): string => {
  const active = accounts.filter(isBridgeActive);
  if (active.length === 0) return 'MindRoom · Stopped';
  if (active.every((account) => account.status?.bridge.state === 'stopping')) {
    return 'MindRoom · Stopping';
  }
  const fullControl = active.flatMap((account) =>
    Object.keys(account.consent).map((key) => fullAccessControlState(account, key))
  );
  if (fullControl.includes('active')) {
    const names = fullAccessAgentNames(active);
    return names.length > 0
      ? `MindRoom · Full Access (${names.join(', ')})`
      : 'MindRoom · Full Access';
  }
  if (fullControl.includes('paused') && !active.some(hasActiveControlAuthority)) {
    return 'MindRoom · Control paused';
  }
  return 'MindRoom · Active';
};

export const formatTrayStatusLabel = (snapshot: DesktopAccessSnapshot): string =>
  formatAccountStatusLabel(accountSnapshots(snapshot));

export const createDesktopAccessTray = (
  callbacks: DesktopAccessTrayCallbacks,
  options?: { enabled?: boolean }
): DesktopAccessTrayHandle => {
  const enabled = options?.enabled ?? process.platform === 'darwin';
  let tray: Tray | undefined;

  const destroy = (): void => {
    if (tray && !tray.isDestroyed()) {
      tray.destroy();
    }
    tray = undefined;
  };

  const ensureTray = (): Tray => {
    if (tray && !tray.isDestroyed()) return tray;
    const icon = nativeImage.createFromBuffer(Buffer.from(TRAY_ICON_PNG_BASE64, 'base64'));
    icon.setTemplateImage(true);
    tray = new Tray(icon);
    return tray;
  };

  const sync = (snapshot: DesktopAccessSnapshot): void => {
    if (!enabled) return;
    if (!Object.values(snapshot.accounts).some(({ status }) => needsDesktopAccessRevoke(status))) {
      destroy();
      return;
    }
    const instance = ensureTray();
    const statusLabel = formatTrayStatusLabel(snapshot);
    instance.setToolTip(statusLabel);
    const menu = Menu.buildFromTemplate([
      { label: statusLabel, enabled: false },
      { label: 'Revoke All Access', click: callbacks.onRevokeAll },
      { type: 'separator' },
      { label: 'Open MindRoom Chat', click: callbacks.onOpenMainWindow },
      { label: 'Computer Access Settings...', click: callbacks.onOpenSettings },
    ]);
    instance.setContextMenu(menu);
  };

  return { sync, destroy };
};
