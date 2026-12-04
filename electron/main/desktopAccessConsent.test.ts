import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { desktopAccountKey } from '../../src/app/lib/desktopAccountKey';
import {
  bindingFromStatus,
  clearAccountConsent,
  clearAllConsent,
  clearControllerConsent,
  consentFilePath,
  emptyConsent,
  hasAnyConsent,
  isControllerFullAccessForStatus,
  loadConsent,
  pruneStaleConsent,
  saveConsent,
  setControllerFullAccess,
  setManagedLoginItem,
  toPublicConsentMap,
} from './desktopAccessConsent';
import { normalizeHelperStatus } from './desktopBridgeStatus';

const tempDirs: string[] = [];
const makeTempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mindroom-consent-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const binding = {
  pairingId: 'pair-1',
  session: { homeserver: 'https://example.test', userId: '@helper:example.test', deviceId: 'H1' },
  allowedRequesterIds: ['@a:example.test', '@b:example.test'],
  allowedAgentNames: ['code', 'general'],
};
const accountKey = desktopAccountKey(binding.session.homeserver, binding.session.userId);
const secondBinding = {
  ...binding,
  session: { ...binding.session, userId: '@second:example.test', deviceId: 'DEVICE-2' },
};
const secondAccountKey = desktopAccountKey(
  secondBinding.session.homeserver,
  secondBinding.session.userId
);
const status = normalizeHelperStatus({
  device: {},
  accounts: {
    [accountKey]: {
      account_key: accountKey,
      config: {
        state: 'ready',
        controllers: ['ctrl-1', 'ctrl-2'].map((key) => ({
          controller_key: key,
          pairing_id: ' pair-1 ',
          allowed_requester_ids: [...binding.allowedRequesterIds].reverse(),
          allowed_agent_names: ['general', 'code', 'general'],
        })),
      },
      pairing: {
        homeserver: binding.session.homeserver,
        user_id: binding.session.userId,
        device_id: binding.session.deviceId,
      },
    },
  },
})!.accounts[accountKey]!;

describe('desktopAccessConsent', () => {
  it('returns empty consent when the file is missing', () => {
    const dir = makeTempDir();
    expect(loadConsent(dir)).toEqual(emptyConsent());
    expect(isControllerFullAccessForStatus(loadConsent(dir), accountKey, status, 'ctrl-1')).toBe(
      false
    );
  });

  it('writes atomically with mode 0600 and persists per-controller grants and login item state', () => {
    const dir = makeTempDir();
    setManagedLoginItem(dir, true);
    const saved = setControllerFullAccess(dir, accountKey, 'ctrl-1', {
      binding: { ...binding, allowedAgentNames: ['general', 'code', 'general'] },
      agentName: 'General',
      now: 1_700_000_000_000,
    });

    expect(saved).toEqual({
      version: 3,
      managedLoginItem: true,
      accounts: {
        [accountKey]: {
          controllers: {
            'ctrl-1': { mode: 'full', grantedAt: 1_700_000_000_000, agentName: 'General', binding },
          },
        },
      },
    });
    expect(loadConsent(dir)).toEqual(saved);
    expect(isControllerFullAccessForStatus(saved, accountKey, status, 'ctrl-1')).toBe(true);
    expect(isControllerFullAccessForStatus(saved, accountKey, status, 'ctrl-2')).toBe(false);
    expect(isControllerFullAccessForStatus(saved, accountKey, null, 'ctrl-1')).toBe(false);

    const publicMap = {
      'ctrl-1': { mode: 'full', grantedAt: 1_700_000_000_000, agentName: 'General' },
    };
    expect(toPublicConsentMap(saved, accountKey, status)).toEqual(publicMap);

    const filePath = consentFilePath(dir);
    expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir)).toEqual(['desktop-access-consent.json']);

    const afterSecond = setControllerFullAccess(dir, accountKey, 'ctrl-2', {
      binding,
      agentName: 'Code',
      now: 1_700_000_001_000,
    });
    expect(afterSecond.managedLoginItem).toBe(true);
    expect(Object.keys(afterSecond.accounts[accountKey]!.controllers)).toEqual([
      'ctrl-1',
      'ctrl-2',
    ]);

    const afterClearOne = clearControllerConsent(dir, accountKey, 'ctrl-1');
    expect(Object.keys(afterClearOne.accounts[accountKey]!.controllers)).toEqual(['ctrl-2']);

    clearAllConsent(dir);
    expect(loadConsent(dir)).toEqual(emptyConsent());
  });

  it('derives a canonical binding only for a ready controller and Matrix session', () => {
    expect(status.config.controllers[0]?.pairing_id).toBe('pair-1');
    expect(bindingFromStatus(status, 'ctrl-1')).toEqual(binding);
    expect(bindingFromStatus(status, 'missing')).toBeNull();
    const incomplete = { ...status, pairing: { ...status.pairing, device_id: null } };
    expect(bindingFromStatus(incomplete, 'ctrl-1')).toBeNull();

    const missingPairingId = structuredClone(status);
    missingPairingId.config.controllers[0]!.pairing_id = null;
    expect(bindingFromStatus(missingPairingId, 'ctrl-1')).toBeNull();
    const saved = setControllerFullAccess(makeTempDir(), accountKey, 'ctrl-1', { binding });
    expect(isControllerFullAccessForStatus(saved, accountKey, missingPairingId, 'ctrl-1')).toBe(
      false
    );
  });

  it('isolates duplicate controller keys across accounts, including clearing the last grant', () => {
    const dir = makeTempDir();
    setControllerFullAccess(dir, accountKey, 'ctrl-1', {
      binding,
      now: 100,
    });
    setManagedLoginItem(dir, true);
    const saved = setControllerFullAccess(dir, secondAccountKey, 'ctrl-1', {
      binding: secondBinding,
      now: 200,
    });
    const secondStatus = {
      ...status,
      pairing: {
        ...status.pairing,
        user_id: secondBinding.session.userId,
        device_id: secondBinding.session.deviceId,
      },
    };
    expect(isControllerFullAccessForStatus(saved, accountKey, secondStatus, 'ctrl-1')).toBe(false);
    expect(isControllerFullAccessForStatus(saved, secondAccountKey, status, 'ctrl-1')).toBe(false);
    expect(isControllerFullAccessForStatus(saved, secondAccountKey, secondStatus, 'ctrl-1')).toBe(
      true
    );
    expect(toPublicConsentMap(saved, accountKey, status)).toEqual({
      'ctrl-1': { mode: 'full', grantedAt: 100 },
    });
    expect(toPublicConsentMap(saved, secondAccountKey, secondStatus)).toEqual({
      'ctrl-1': { mode: 'full', grantedAt: 200 },
    });

    expect(hasAnyConsent(saved)).toBe(true);
    const afterClearAccount = clearAccountConsent(dir, accountKey);
    expect(Object.keys(afterClearAccount.accounts)).toEqual([secondAccountKey]);
    expect(hasAnyConsent(afterClearAccount)).toBe(true);
    expect(afterClearAccount.managedLoginItem).toBe(true);
    expect(clearAccountConsent(dir, accountKey)).toEqual(afterClearAccount);
    const afterClearController = clearControllerConsent(dir, secondAccountKey, 'ctrl-1');
    expect(afterClearController).toEqual({ ...emptyConsent(), managedLoginItem: true });
    expect(hasAnyConsent(afterClearController)).toBe(false);
    expect(loadConsent(dir)).toEqual(afterClearController);
  });

  it('rejects invalid and mismatched scope keys without changing consent', () => {
    const dir = makeTempDir();
    const saved = setControllerFullAccess(dir, accountKey, 'ctrl-1', { binding });
    expect(() => setControllerFullAccess(dir, '__proto__', 'ctrl-1', { binding })).toThrow(
      'Invalid account key'
    );
    expect(() => setControllerFullAccess(dir, secondAccountKey, 'ctrl-1', { binding })).toThrow(
      'Invalid pairing binding'
    );
    expect(clearControllerConsent(dir, '__proto__', 'ctrl-1')).toEqual(saved);
    expect(clearAccountConsent(dir, '__proto__')).toEqual(saved);
    expect(isControllerFullAccessForStatus(saved, '__proto__', status, 'ctrl-1')).toBe(false);
    expect(toPublicConsentMap(saved, '__proto__', status)).toEqual({});
    expect(loadConsent(dir)).toEqual(saved);
  });

  it('prunes only mismatches, clears missing configurations, and leaves invalid ones untouched', () => {
    const dir = makeTempDir();
    setManagedLoginItem(dir, true);
    setControllerFullAccess(dir, accountKey, 'ctrl-1', { binding });
    setControllerFullAccess(dir, accountKey, 'ctrl-2', {
      binding: { ...binding, pairingId: 'old' },
    });
    const saved = setControllerFullAccess(dir, secondAccountKey, 'ctrl-1', {
      binding: secondBinding,
    });
    const invalid = { ...status, config: { ...status.config, state: 'invalid' as const } };
    const invalidSession = { ...status, pairing: { ...status.pairing, session_state: 'invalid' } };
    for (const unreadable of [invalid, invalidSession]) {
      expect(pruneStaleConsent(dir, accountKey, unreadable)).toEqual({
        wasManaged: true,
        prunedKeys: [],
      });
      expect(toPublicConsentMap(saved, accountKey, unreadable)).toEqual({});
    }
    expect(loadConsent(dir)).toEqual(saved);
    expect(Object.keys(toPublicConsentMap(saved, accountKey, status))).toEqual(['ctrl-1']);
    const ready = pruneStaleConsent(dir, accountKey, status);
    expect(ready).toEqual({ wasManaged: true, prunedKeys: ['ctrl-2'] });
    expect(loadConsent(dir)).toEqual({
      ...saved,
      accounts: {
        [accountKey]: {
          controllers: { 'ctrl-1': saved.accounts[accountKey]!.controllers['ctrl-1'] },
        },
        [secondAccountKey]: saved.accounts[secondAccountKey],
      },
    });

    const missing = { ...status, config: { ...status.config, state: 'missing' as const } };
    expect(pruneStaleConsent(dir, accountKey, missing)).toEqual({
      wasManaged: true,
      prunedKeys: ['ctrl-1'],
    });
    expect(loadConsent(dir)).toEqual({
      ...saved,
      accounts: { [secondAccountKey]: saved.accounts[secondAccountKey] },
    });
    expect(pruneStaleConsent(dir, accountKey, missing).prunedKeys).toEqual([]);
  });

  it('fails closed to empty consent on corrupt, invalid, or symlinked files', () => {
    const dir = makeTempDir();
    const target = consentFilePath(dir);

    fs.writeFileSync(target, '{not json', 'utf8');
    expect(loadConsent(dir)).toEqual(emptyConsent());

    fs.writeFileSync(
      target,
      `{"version":3,"managedLoginItem":false,"accounts":{"${accountKey}":{"controllers":{"__proto__":{"mode":"full","grantedAt":1,"binding":${JSON.stringify(binding)}}}}}}`,
      'utf8'
    );
    expect(loadConsent(dir)).toEqual(emptyConsent());

    const outside = path.join(dir, 'outside.json');
    setControllerFullAccess(dir, accountKey, 'ctrl-1', { binding });
    fs.renameSync(target, outside);
    fs.symlinkSync(outside, target);
    expect(loadConsent(dir)).toEqual(emptyConsent());
  });

  it.each([1, 2, 4])(
    'ignores an unsupported consent version without rewriting it (%s)',
    (version) => {
      const target = consentFilePath(makeTempDir());
      const payload = JSON.stringify({ version, managedLoginItem: true, accounts: {} });
      fs.writeFileSync(target, payload);
      expect(loadConsent(path.dirname(target))).toEqual(emptyConsent());
      expect(fs.readFileSync(target, 'utf8')).toBe(payload);
    }
  );

  it('fails closed on invalid or mismatched v3 account buckets', () => {
    const dir = makeTempDir();
    const target = consentFilePath(dir);
    const controllers = { 'ctrl-1': { mode: 'full', grantedAt: 321, binding } };
    for (const key of ['__proto__', secondAccountKey]) {
      fs.writeFileSync(
        target,
        JSON.stringify({
          version: 3,
          managedLoginItem: true,
          accounts: { [key]: { controllers } },
        })
      );
      expect(loadConsent(dir)).toEqual(emptyConsent());
    }
    const saved = setControllerFullAccess(dir, accountKey, 'ctrl-1', { binding });
    expect(() =>
      saveConsent(dir, {
        ...saved,
        accounts: { [secondAccountKey]: saved.accounts[accountKey]! },
      })
    ).toThrow('invalid desktop access consent store');
    expect(loadConsent(dir)).toEqual(saved);
  });

  it.each([
    undefined,
    { ...binding, pairingId: null },
    { ...binding, pairingId: ' padded ' },
    { ...binding, pairingId: '' },
    { ...binding, session: { ...binding.session, homeserver: ' https://example.test' } },
    { ...binding, session: { ...binding.session, homeserver: 'file:///example.test' } },
    { ...binding, session: { ...binding.session, deviceId: '' } },
    { ...binding, allowedRequesterIds: [] },
    { ...binding, allowedAgentNames: ['general', ' code '] },
    { ...binding, allowedAgentNames: ['general', ''] },
  ])('fails closed on invalid v3 binding %#', (invalidBinding) => {
    const dir = makeTempDir();
    fs.writeFileSync(
      consentFilePath(dir),
      JSON.stringify({
        version: 3,
        managedLoginItem: true,
        accounts: {
          [accountKey]: {
            controllers: { 'ctrl-1': { mode: 'full', grantedAt: 123, binding: invalidBinding } },
          },
        },
      })
    );
    expect(loadConsent(dir)).toEqual(emptyConsent());
  });
});
