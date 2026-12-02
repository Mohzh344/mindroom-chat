import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  bindingFromStatus,
  clearAllConsent,
  clearControllerConsent,
  consentFilePath,
  emptyConsent,
  isControllerFullAccessForStatus,
  loadConsent,
  pruneStaleConsent,
  saveConsent,
  setControllerFullAccess,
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
const status = normalizeHelperStatus({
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
})!;

describe('desktopAccessConsent', () => {
  it('returns empty consent when the file is missing', () => {
    const dir = makeTempDir();
    expect(loadConsent(dir)).toEqual(emptyConsent());
    expect(isControllerFullAccessForStatus(loadConsent(dir), status, 'ctrl-1')).toBe(false);
  });

  it('writes atomically with mode 0600 and persists per-controller grants and login item state', () => {
    const dir = makeTempDir();
    const saved = setControllerFullAccess(dir, 'ctrl-1', {
      binding: { ...binding, allowedAgentNames: ['general', 'code', 'general'] },
      agentName: 'General',
      managedLoginItem: true,
      now: 1_700_000_000_000,
    });

    expect(saved).toEqual({
      v: 2,
      managedLoginItem: true,
      controllers: {
        'ctrl-1': { mode: 'full', grantedAt: 1_700_000_000_000, agentName: 'General', binding },
      },
    });
    expect(loadConsent(dir)).toEqual(saved);
    expect(isControllerFullAccessForStatus(saved, status, 'ctrl-1')).toBe(true);
    expect(isControllerFullAccessForStatus(saved, status, 'ctrl-2')).toBe(false);
    expect(isControllerFullAccessForStatus(saved, null, 'ctrl-1')).toBe(false);

    const publicMap = {
      'ctrl-1': { mode: 'full', grantedAt: 1_700_000_000_000, agentName: 'General' },
    };
    expect(toPublicConsentMap(saved, null)).toEqual(publicMap);
    expect(toPublicConsentMap(saved, status)).toEqual(publicMap);

    const filePath = consentFilePath(dir);
    expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir)).toEqual(['desktop-access-consent.json']);

    const afterSecond = setControllerFullAccess(dir, 'ctrl-2', {
      binding,
      agentName: 'Code',
      now: 1_700_000_001_000,
    });
    expect(afterSecond.managedLoginItem).toBe(true);
    expect(Object.keys(afterSecond.controllers)).toEqual(['ctrl-1', 'ctrl-2']);

    const afterClearOne = clearControllerConsent(dir, 'ctrl-1');
    expect(Object.keys(afterClearOne.controllers)).toEqual(['ctrl-2']);

    const { previous, current } = clearAllConsent(dir);
    expect(previous.managedLoginItem).toBe(true);
    expect(current).toEqual(emptyConsent());
    expect(loadConsent(dir)).toEqual(emptyConsent());
  });

  it('derives a canonical binding only for a ready controller and Matrix session', () => {
    expect(status.config.controllers[0]?.pairing_id).toBe('pair-1');
    expect(bindingFromStatus(status, 'ctrl-1')).toEqual(binding);
    expect(bindingFromStatus(status, 'missing')).toBeNull();
    const incomplete = { ...status, pairing: { ...status.pairing, device_id: null } };
    expect(bindingFromStatus(incomplete, 'ctrl-1')).toBeNull();

    const legacyStatus = structuredClone(status);
    legacyStatus.config.controllers[0]!.pairing_id = null;
    expect(bindingFromStatus(legacyStatus, 'ctrl-1')).toBeNull();
    const saved = setControllerFullAccess(makeTempDir(), 'ctrl-1', { binding });
    expect(isControllerFullAccessForStatus(saved, legacyStatus, 'ctrl-1')).toBe(false);
  });

  it('prunes only mismatches, clears missing configurations, and leaves invalid ones untouched', () => {
    const dir = makeTempDir();
    setControllerFullAccess(dir, 'ctrl-1', { binding, managedLoginItem: true });
    const saved = setControllerFullAccess(dir, 'ctrl-2', {
      binding: { ...binding, pairingId: 'old' },
    });
    const invalid = { ...status, config: { ...status.config, state: 'invalid' as const } };
    const invalidSession = { ...status, pairing: { ...status.pairing, session_state: 'invalid' } };
    for (const unreadable of [invalid, invalidSession]) {
      expect(pruneStaleConsent(dir, unreadable)).toEqual({
        store: saved,
        pruned: false,
        wasManaged: true,
        prunedKeys: [],
      });
      expect(toPublicConsentMap(saved, unreadable)).toEqual({});
    }
    expect(loadConsent(dir)).toEqual(saved);
    expect(Object.keys(toPublicConsentMap(saved, status))).toEqual(['ctrl-1']);
    const ready = pruneStaleConsent(dir, status);
    expect(ready).toEqual({
      store: { ...saved, controllers: { 'ctrl-1': saved.controllers['ctrl-1'] } },
      pruned: true,
      wasManaged: true,
      prunedKeys: ['ctrl-2'],
    });
    expect(loadConsent(dir)).toEqual(ready.store);

    const missing = { ...status, config: { ...status.config, state: 'missing' as const } };
    expect(pruneStaleConsent(dir, missing)).toEqual({
      store: { ...saved, controllers: {} },
      pruned: true,
      wasManaged: true,
      prunedKeys: ['ctrl-1'],
    });
    expect(loadConsent(dir)).toEqual({ ...saved, controllers: {} });
    expect(pruneStaleConsent(dir, missing).pruned).toBe(false);
  });

  it('fails closed to empty consent on corrupt, invalid, or symlinked files', () => {
    const dir = makeTempDir();
    const target = consentFilePath(dir);

    fs.writeFileSync(target, '{not json', 'utf8');
    expect(loadConsent(dir)).toEqual(emptyConsent());

    fs.writeFileSync(
      target,
      `{"v":2,"managedLoginItem":false,"controllers":{"__proto__":{"mode":"full","grantedAt":1,"binding":${JSON.stringify(binding)}}}}`,
      'utf8'
    );
    expect(loadConsent(dir)).toEqual(emptyConsent());

    const outside = path.join(dir, 'outside.json');
    saveConsent(dir, {
      v: 2,
      managedLoginItem: false,
      controllers: { 'ctrl-1': { mode: 'full', grantedAt: 100, binding } },
    });
    fs.renameSync(target, outside);
    fs.symlinkSync(outside, target);
    expect(loadConsent(dir)).toEqual(emptyConsent());
  });

  it('discards v1 grants but preserves login-item ownership', () => {
    const dir = makeTempDir();
    fs.writeFileSync(
      consentFilePath(dir),
      JSON.stringify({
        v: 1,
        managedLoginItem: true,
        controllers: { 'ctrl-1': { mode: 'full', grantedAt: 123 } },
      })
    );
    expect(loadConsent(dir)).toEqual({ ...emptyConsent(), managedLoginItem: true });
  });

  it.each([
    undefined,
    { ...binding, pairingId: null },
    { ...binding, pairingId: ' padded ' },
    { ...binding, pairingId: '' },
    { ...binding, session: { ...binding.session, homeserver: ' https://example.test' } },
    { ...binding, session: { ...binding.session, deviceId: '' } },
    { ...binding, allowedRequesterIds: [] },
    { ...binding, allowedAgentNames: ['general', ' code '] },
    { ...binding, allowedAgentNames: ['general', ''] },
  ])('fails closed on invalid v2 binding %#', (invalidBinding) => {
    const dir = makeTempDir();
    fs.writeFileSync(
      consentFilePath(dir),
      JSON.stringify({
        v: 2,
        managedLoginItem: true,
        controllers: { 'ctrl-1': { mode: 'full', grantedAt: 123, binding: invalidBinding } },
      })
    );
    expect(loadConsent(dir)).toEqual(emptyConsent());
  });
});
