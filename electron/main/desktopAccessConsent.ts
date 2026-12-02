import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  DesktopAccessConsentRecord,
  DesktopAccessHelperStatus,
} from '../../src/app/lib/desktopBridge';
import { isRecord } from './desktopBridgeStatus';

const CONSENT_FILENAME = 'desktop-access-consent.json';
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export type DesktopAccessConsentBinding = {
  pairingId: string;
  session: { homeserver: string; userId: string; deviceId: string };
  allowedRequesterIds: string[];
  allowedAgentNames: string[];
};

export type PersistedDesktopAccessConsentRecord = DesktopAccessConsentRecord & {
  binding: DesktopAccessConsentBinding;
};

export type DesktopAccessConsentStore = {
  v: 2;
  managedLoginItem: boolean;
  controllers: Record<string, PersistedDesktopAccessConsentRecord>;
};

export const consentFilePath = (userDataDir: string): string =>
  path.join(userDataDir, CONSENT_FILENAME);

export const emptyConsent = (): DesktopAccessConsentStore => ({
  v: 2,
  managedLoginItem: false,
  controllers: {},
});

const isTrimmedString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value === value.trim();

const isNonEmptyAllowlist = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.every(isTrimmedString);

const sortedUnique = (list: string[]): string[] => [...new Set(list)].sort();

const parseBinding = (value: unknown): DesktopAccessConsentBinding | null => {
  if (!isRecord(value)) return null;
  const { pairingId, session, allowedRequesterIds, allowedAgentNames } = value;
  if (!isTrimmedString(pairingId)) return null;
  if (!isRecord(session)) return null;
  const { homeserver, userId, deviceId } = session;
  if (!isTrimmedString(homeserver) || !isTrimmedString(userId) || !isTrimmedString(deviceId)) {
    return null;
  }
  if (!isNonEmptyAllowlist(allowedRequesterIds) || !isNonEmptyAllowlist(allowedAgentNames)) {
    return null;
  }
  return {
    pairingId,
    session: { homeserver, userId, deviceId },
    allowedRequesterIds: sortedUnique(allowedRequesterIds),
    allowedAgentNames: sortedUnique(allowedAgentNames),
  };
};

const parseRecord = (value: unknown): PersistedDesktopAccessConsentRecord | undefined => {
  if (!isRecord(value)) return undefined;
  const { mode, grantedAt, agentName } = value;
  if (mode !== 'full' || typeof grantedAt !== 'number' || !Number.isFinite(grantedAt)) {
    return undefined;
  }
  if (agentName !== undefined && (typeof agentName !== 'string' || !agentName.trim())) {
    return undefined;
  }
  const binding = parseBinding(value.binding);
  if (!binding) return undefined;
  return { mode, grantedAt, ...(agentName !== undefined ? { agentName } : {}), binding };
};

const parseStore = (value: unknown): DesktopAccessConsentStore | undefined => {
  if (!isRecord(value)) return undefined;
  if (typeof value.managedLoginItem !== 'boolean') return undefined;
  if (!isRecord(value.controllers)) return undefined;
  if (value.v === 1) return { ...emptyConsent(), managedLoginItem: value.managedLoginItem };
  if (value.v !== 2) return undefined;
  const controllers: DesktopAccessConsentStore['controllers'] = {};
  for (const key of Object.keys(value.controllers)) {
    if (!key.trim() || FORBIDDEN_KEYS.has(key)) return undefined;
    const record = parseRecord(value.controllers[key]);
    if (!record) return undefined;
    controllers[key] = record;
  }
  return {
    v: 2,
    managedLoginItem: value.managedLoginItem,
    controllers,
  };
};

export const loadConsent = (userDataDir: string): DesktopAccessConsentStore => {
  const target = consentFilePath(userDataDir);
  try {
    const stat = fs.lstatSync(target);
    if (!stat.isFile()) return emptyConsent();
    const parsed: unknown = JSON.parse(fs.readFileSync(target, 'utf8'));
    return parseStore(parsed) ?? emptyConsent();
  } catch {
    return emptyConsent();
  }
};

export const saveConsent = (userDataDir: string, store: DesktopAccessConsentStore): void => {
  const validated = parseStore(store);
  if (!validated) {
    throw new Error('Refusing to save invalid desktop access consent store.');
  }
  const target = consentFilePath(userDataDir);
  const temp = `${target}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  try {
    fs.writeFileSync(temp, JSON.stringify(validated, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, target);
  } catch (error) {
    try {
      fs.unlinkSync(temp);
    } catch {
      // Ignore temp cleanup errors.
    }
    throw error;
  }
};

export const bindingFromStatus = (
  status: DesktopAccessHelperStatus | null,
  controllerKey: string
): DesktopAccessConsentBinding | null => {
  if (status?.config.state !== 'ready' || status.pairing.session_state === 'invalid') return null;
  if (!controllerKey.trim() || FORBIDDEN_KEYS.has(controllerKey)) return null;
  const ctrl = status.config.controllers.find((c) => c.controller_key === controllerKey);
  if (!ctrl) return null;
  const { homeserver, user_id: userId, device_id: deviceId } = status.pairing;
  return parseBinding({
    pairingId: ctrl.pairing_id?.trim(),
    session: { homeserver, userId, deviceId },
    allowedRequesterIds: ctrl.allowed_requester_ids,
    allowedAgentNames: ctrl.allowed_agent_names,
  });
};

const sameList = (a: string[], b: string[]): boolean =>
  a.length === b.length && a.every((entry, index) => entry === b[index]);

export const bindingsEqual = (
  expected: DesktopAccessConsentBinding,
  current: DesktopAccessConsentBinding | null
): boolean =>
  current !== null &&
  expected.pairingId === current.pairingId &&
  expected.session.homeserver === current.session.homeserver &&
  expected.session.userId === current.session.userId &&
  expected.session.deviceId === current.session.deviceId &&
  sameList(expected.allowedRequesterIds, current.allowedRequesterIds) &&
  sameList(expected.allowedAgentNames, current.allowedAgentNames);

export const isControllerFullAccessForStatus = (
  store: DesktopAccessConsentStore,
  status: DesktopAccessHelperStatus | null,
  controllerKey: string
): boolean => {
  if (FORBIDDEN_KEYS.has(controllerKey) || !Object.hasOwn(store.controllers, controllerKey)) {
    return false;
  }
  const record = store.controllers[controllerKey];
  return (
    record?.mode === 'full' &&
    bindingsEqual(record.binding, bindingFromStatus(status, controllerKey))
  );
};

export const setControllerFullAccess = (
  userDataDir: string,
  controllerKey: string,
  options: {
    binding: DesktopAccessConsentBinding;
    agentName?: string;
    managedLoginItem?: boolean;
    now?: number;
  }
): DesktopAccessConsentStore => {
  if (!controllerKey.trim() || FORBIDDEN_KEYS.has(controllerKey)) {
    throw new Error('Invalid controller key for Full Access consent.');
  }
  const binding = parseBinding(options.binding);
  if (!binding) throw new Error('Invalid pairing binding for Full Access consent.');
  const current = loadConsent(userDataDir);
  const agentName = options.agentName?.trim();
  const record: PersistedDesktopAccessConsentRecord = {
    mode: 'full',
    grantedAt: options.now ?? Date.now(),
    ...(agentName ? { agentName } : {}),
    binding,
  };
  const next: DesktopAccessConsentStore = {
    ...current,
    managedLoginItem: options.managedLoginItem ?? current.managedLoginItem,
    controllers: { ...current.controllers, [controllerKey]: record },
  };
  saveConsent(userDataDir, next);
  return next;
};

export const setManagedLoginItem = (
  userDataDir: string,
  managedLoginItem: boolean
): DesktopAccessConsentStore => {
  const current = loadConsent(userDataDir);
  const next: DesktopAccessConsentStore = { ...current, managedLoginItem };
  saveConsent(userDataDir, next);
  return next;
};

export const clearControllerConsent = (
  userDataDir: string,
  controllerKey: string
): DesktopAccessConsentStore => {
  const current = loadConsent(userDataDir);
  if (!Object.hasOwn(current.controllers, controllerKey)) {
    return current;
  }
  const controllers = { ...current.controllers };
  delete controllers[controllerKey];
  const next = { ...current, controllers };
  saveConsent(userDataDir, next);
  return next;
};

export const clearAllConsent = (
  userDataDir: string
): { previous: DesktopAccessConsentStore; current: DesktopAccessConsentStore } => {
  const previous = loadConsent(userDataDir);
  const current = emptyConsent();
  saveConsent(userDataDir, current);
  return { previous, current };
};

export const pruneStaleConsent = (
  userDataDir: string,
  status: DesktopAccessHelperStatus
): {
  store: DesktopAccessConsentStore;
  pruned: boolean;
  wasManaged: boolean;
  prunedKeys: string[];
} => {
  const store = loadConsent(userDataDir);
  const wasManaged = store.managedLoginItem;
  if (status.config.state === 'invalid' || status.pairing.session_state === 'invalid') {
    return { store, pruned: false, wasManaged, prunedKeys: [] };
  }
  const prunedKeys = Object.keys(store.controllers).filter(
    (key) => !isControllerFullAccessForStatus(store, status, key)
  );
  if (prunedKeys.length === 0) return { store, pruned: false, wasManaged, prunedKeys };
  const next = { ...store, controllers: { ...store.controllers } };
  for (const key of prunedKeys) delete next.controllers[key];
  saveConsent(userDataDir, next);
  return { store: next, pruned: true, wasManaged, prunedKeys };
};

export const toPublicConsentMap = (
  store: DesktopAccessConsentStore,
  status: DesktopAccessHelperStatus | null
): Record<string, DesktopAccessConsentRecord> =>
  Object.fromEntries(
    Object.entries(store.controllers)
      .filter(([key]) => status === null || isControllerFullAccessForStatus(store, status, key))
      .map(([key, { mode, grantedAt, agentName }]) => [
        key,
        { mode, grantedAt, ...(agentName ? { agentName } : {}) },
      ])
  );
