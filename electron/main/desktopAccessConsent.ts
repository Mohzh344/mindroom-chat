import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDesktopAccountKey, tryDesktopAccountKey } from '../../src/app/lib/desktopAccountKey';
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

type AccountConsent = { controllers: Record<string, PersistedDesktopAccessConsentRecord> };

export type DesktopAccessConsentStore = {
  version: 3;
  managedLoginItem: boolean;
  accounts: Record<string, AccountConsent>;
};

export const consentFilePath = (userDataDir: string): string =>
  path.join(userDataDir, CONSENT_FILENAME);

export const emptyConsent = (): DesktopAccessConsentStore => ({
  version: 3,
  managedLoginItem: false,
  accounts: {},
});

const isTrimmedString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value === value.trim();

const isNonEmptyAllowlist = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.every(isTrimmedString);

const sortedUnique = (list: string[]): string[] => [...new Set(list)].sort();

const accountKeyForBinding = ({ session }: DesktopAccessConsentBinding): string | null =>
  tryDesktopAccountKey(session.homeserver, session.userId);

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
  if (
    !isRecord(value) ||
    value.version !== 3 ||
    typeof value.managedLoginItem !== 'boolean' ||
    !isRecord(value.accounts)
  )
    return undefined;
  const store = { ...emptyConsent(), managedLoginItem: value.managedLoginItem };
  for (const [accountKey, account] of Object.entries(value.accounts)) {
    if (!isDesktopAccountKey(accountKey) || !isRecord(account)) return undefined;
    if (!isRecord(account.controllers)) return undefined;
    const controllers: AccountConsent['controllers'] = {};
    for (const [key, raw] of Object.entries(account.controllers)) {
      if (!key.trim() || FORBIDDEN_KEYS.has(key)) return undefined;
      const record = parseRecord(raw);
      if (!record || accountKeyForBinding(record.binding) !== accountKey) return undefined;
      controllers[key] = record;
    }
    store.accounts[accountKey] = { controllers };
  }
  return store;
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
  const binding = parseBinding({
    pairingId: ctrl.pairing_id?.trim(),
    session: { homeserver, userId, deviceId },
    allowedRequesterIds: ctrl.allowed_requester_ids,
    allowedAgentNames: ctrl.allowed_agent_names,
  });
  return binding && accountKeyForBinding(binding) ? binding : null;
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

const controllersForAccount = (
  store: DesktopAccessConsentStore,
  accountKey: string
): AccountConsent['controllers'] | undefined =>
  Object.hasOwn(store.accounts, accountKey) ? store.accounts[accountKey]?.controllers : undefined;

const saveAccountControllers = (
  userDataDir: string,
  store: DesktopAccessConsentStore,
  accountKey: string,
  controllers: AccountConsent['controllers']
): DesktopAccessConsentStore => {
  if (Object.keys(controllers).length > 0) store.accounts[accountKey] = { controllers };
  else delete store.accounts[accountKey];
  saveConsent(userDataDir, store);
  return store;
};

export const hasAnyConsent = (store: DesktopAccessConsentStore): boolean =>
  Object.values(store.accounts).some(({ controllers }) => Object.keys(controllers).length > 0);

export const isControllerFullAccessForStatus = (
  store: DesktopAccessConsentStore,
  accountKey: string,
  status: DesktopAccessHelperStatus | null,
  controllerKey: string
): boolean => {
  const controllers = controllersForAccount(store, accountKey);
  const record =
    controllers && Object.hasOwn(controllers, controllerKey)
      ? controllers[controllerKey]
      : undefined;
  return !!record && bindingsEqual(record.binding, bindingFromStatus(status, controllerKey));
};

export const setControllerFullAccess = (
  userDataDir: string,
  accountKey: string,
  controllerKey: string,
  options: { binding: DesktopAccessConsentBinding; agentName?: string; now?: number }
): DesktopAccessConsentStore => {
  if (!isDesktopAccountKey(accountKey)) {
    throw new Error('Invalid account key for Full Access consent.');
  }
  if (!controllerKey.trim() || FORBIDDEN_KEYS.has(controllerKey)) {
    throw new Error('Invalid controller key for Full Access consent.');
  }
  const binding = parseBinding(options.binding);
  if (!binding || accountKeyForBinding(binding) !== accountKey) {
    throw new Error('Invalid pairing binding for Full Access consent.');
  }
  const current = loadConsent(userDataDir);
  const agentName = options.agentName?.trim();
  const record: PersistedDesktopAccessConsentRecord = {
    mode: 'full',
    grantedAt: options.now ?? Date.now(),
    ...(agentName ? { agentName } : {}),
    binding,
  };
  return saveAccountControllers(userDataDir, current, accountKey, {
    ...controllersForAccount(current, accountKey),
    [controllerKey]: record,
  });
};

export const setManagedLoginItem = (userDataDir: string, managedLoginItem: boolean): void =>
  saveConsent(userDataDir, { ...loadConsent(userDataDir), managedLoginItem });

export const clearControllerConsent = (
  userDataDir: string,
  accountKey: string,
  controllerKey: string
): DesktopAccessConsentStore => {
  const current = loadConsent(userDataDir);
  const existing = controllersForAccount(current, accountKey);
  if (!existing || !Object.hasOwn(existing, controllerKey)) return current;
  const controllers = { ...existing };
  delete controllers[controllerKey];
  return saveAccountControllers(userDataDir, current, accountKey, controllers);
};

export const clearAccountConsent = (
  userDataDir: string,
  accountKey: string
): DesktopAccessConsentStore => {
  const current = loadConsent(userDataDir);
  if (!controllersForAccount(current, accountKey)) return current;
  return saveAccountControllers(userDataDir, current, accountKey, {});
};

export const clearAllConsent = (userDataDir: string): void =>
  saveConsent(userDataDir, emptyConsent());

export const pruneStaleConsent = (
  userDataDir: string,
  accountKey: string,
  status: DesktopAccessHelperStatus
): { wasManaged: boolean; prunedKeys: string[] } => {
  const store = loadConsent(userDataDir);
  const { managedLoginItem: wasManaged } = store;
  if (status.config.state === 'invalid' || status.pairing.session_state === 'invalid') {
    return { wasManaged, prunedKeys: [] };
  }
  const existing = controllersForAccount(store, accountKey);
  const prunedKeys = Object.keys(existing ?? {}).filter(
    (key) => !isControllerFullAccessForStatus(store, accountKey, status, key)
  );
  if (prunedKeys.length) {
    const controllers = { ...existing };
    for (const key of prunedKeys) delete controllers[key];
    saveAccountControllers(userDataDir, store, accountKey, controllers);
  }
  return { wasManaged, prunedKeys };
};

export const toPublicConsentMap = (
  store: DesktopAccessConsentStore,
  accountKey: string,
  status: DesktopAccessHelperStatus
): Record<string, DesktopAccessConsentRecord> =>
  Object.fromEntries(
    Object.entries(controllersForAccount(store, accountKey) ?? {})
      .filter(([key]) => isControllerFullAccessForStatus(store, accountKey, status, key))
      .map(([key, { mode, grantedAt, agentName }]) => [
        key,
        { mode, grantedAt, ...(agentName ? { agentName } : {}) },
      ])
  );
