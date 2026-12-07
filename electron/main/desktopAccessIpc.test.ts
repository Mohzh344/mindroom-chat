import { afterEach, describe, expect, it, vi } from 'vitest';

const ipcMain = vi.hoisted(() => ({ handle: vi.fn() }));
vi.mock('electron', () => ({ ipcMain, protocol: {} }));

import { APP_ORIGIN } from './bundleProtocol';
import { registerDesktopAccessHandlers, type DesktopAccessOperations } from './desktopAccessIpc';

const ACCOUNT_KEY = 'a'.repeat(64);
const REFUSED = { ok: false, code: 'TEST_OPERATION' } as const;
const BAD_ARGUMENTS = { ok: false, code: 'BAD_ARGUMENTS' };
const FORBIDDEN = { ok: false, code: 'FORBIDDEN' };

const makeEvent = (path: string) => {
  const senderFrame = { url: `${APP_ORIGIN}${path}`, origin: APP_ORIGIN };
  const sender = {
    mainFrame: senderFrame,
    isDestroyed: () => false,
  } as unknown as Electron.WebContents;
  return { sender, senderFrame };
};

const setup = () => {
  const operation = () => vi.fn(() => Promise.resolve(REFUSED));
  const access = {
    getStatus: operation(),
    getShellApproval: operation(),
    beginSetup: operation(),
    login: operation(),
    pair: operation(),
    abortSetup: operation(),
    finishSetup: operation(),
    updateLimits: operation(),
    removeController: operation(),
    revokeAccount: operation(),
    revokeAll: operation(),
    requestPermission: operation(),
    relaunch: operation(),
    listInstalledApps: operation(),
    pickFolder: operation(),
    decideShell: operation(),
    killShellHandle: operation(),
    setBrowserConfig: operation(),
    browserConnect: operation(),
    browserDisconnect: operation(),
    openBrowserExtensionDir: operation(),
  } satisfies DesktopAccessOperations;
  const main = makeEvent('/');
  const approval = makeEvent('/shell-approval/');
  registerDesktopAccessHandlers(
    () => [main.sender],
    () => [approval.sender],
    access
  );
  const invoke = (channel: string, owner: typeof main, ...args: unknown[]) => {
    const name = channel === 'shell-approval-status' ? channel : `access-${channel}`;
    const call = ipcMain.handle.mock.calls.find(([registered]) => registered === `desktop:${name}`);
    expect(call).toBeDefined();
    const listener = call?.[1] as (event: typeof owner, ...args: unknown[]) => Promise<unknown>;
    return listener(owner, ...args);
  };
  return { access, main, approval, invoke };
};

const login = {
  userId: '@sample:example.org',
  homeserver: 'https://matrix.example.org',
  method: 'sso',
};
const decision = { approvalId: 'approval-1', approved: true };
const cases: {
  channel: string;
  method: keyof DesktopAccessOperations;
  args: unknown[];
  parsedArgs?: unknown[];
}[] = [
  { channel: 'begin-setup', method: 'beginSetup', args: [] },
  { channel: 'login', method: 'login', args: [login] },
  {
    channel: 'pair',
    method: 'pair',
    args: [
      {
        controller: { userId: '@agent:example.org', deviceId: 'DEV', ed25519: 'demo-key' },
        allowedRequesterIds: ['@sample:example.org'],
        allowedAgentNames: ['demo'],
        code: 'demo-code',
      },
    ],
  },
  { channel: 'abort-setup', method: 'abortSetup', args: ['controller-1'] },
  {
    channel: 'finish-setup',
    method: 'finishSetup',
    args: [{ controllerKey: 'controller-1', mode: 'restricted' }],
  },
  {
    channel: 'update-limits',
    method: 'updateLimits',
    args: [{ controllerKey: 'controller-1', shellEnabled: false }],
  },
  { channel: 'remove-controller', method: 'removeController', args: ['controller-1'] },
  {
    channel: 'decide-shell',
    method: 'decideShell',
    args: [decision],
    parsedArgs: [{ ...decision, autoApproveSeconds: 0 }],
  },
  { channel: 'kill-shell', method: 'killShellHandle', args: ['handle-1'] },
  {
    channel: 'set-browser-config',
    method: 'setBrowserConfig',
    args: [{ enabled: false }],
  },
  { channel: 'browser-connect', method: 'browserConnect', args: [] },
  { channel: 'browser-disconnect', method: 'browserDisconnect', args: [] },
];

afterEach(() => vi.clearAllMocks());

it('routes the device-wide open-extension-dir IPC only from main with zero arguments', async () => {
  const { access, main, approval, invoke } = setup();
  await expect(invoke('open-extension-dir', approval)).resolves.toEqual(FORBIDDEN);
  await expect(invoke('open-extension-dir', main, ACCOUNT_KEY)).resolves.toEqual(BAD_ARGUMENTS);
  await expect(invoke('open-extension-dir', main)).resolves.toEqual(REFUSED);
  expect(access.openBrowserExtensionDir).toHaveBeenCalledExactlyOnceWith();
});

describe('desktop access account IPC', () => {
  it.each(cases)('routes $channel only with a trailing account key', async (test) => {
    const { access, main, approval, invoke } = setup();
    const owner = test.method === 'decideShell' ? approval : main;
    const parsedArgs = test.parsedArgs ?? test.args;

    await expect(invoke(test.channel, owner, ...test.args, ACCOUNT_KEY)).resolves.toEqual(REFUSED);
    await expect(invoke(test.channel, owner, ...test.args)).resolves.toEqual(BAD_ARGUMENTS);
    expect(access[test.method].mock.calls).toEqual([[...parsedArgs, ACCOUNT_KEY]]);
  });

  it.each(cases)('rejects malformed or extra selectors on $channel', async (test) => {
    const { access, main, approval, invoke } = setup();
    const owner = test.method === 'decideShell' ? approval : main;
    for (const invalid of [
      undefined,
      null,
      123,
      '',
      '__proto__',
      ACCOUNT_KEY.toUpperCase(),
      `${ACCOUNT_KEY}\n`,
      ACCOUNT_KEY.slice(1),
      { accountKey: ACCOUNT_KEY },
    ]) {
      await expect(invoke(test.channel, owner, ...test.args, invalid)).resolves.toEqual(
        BAD_ARGUMENTS
      );
    }
    await expect(
      invoke(test.channel, owner, ...test.args, ACCOUNT_KEY, ACCOUNT_KEY)
    ).resolves.toEqual(BAD_ARGUMENTS);
    expect(access[test.method]).not.toHaveBeenCalled();
  });

  it('requires a separate selector and preserves request validation', async () => {
    const { access, main, approval, invoke } = setup();
    await expect(invoke('login', main, { ...login, accountKey: ACCOUNT_KEY })).resolves.toEqual(
      BAD_ARGUMENTS
    );
    await expect(
      invoke('login', main, { ...login, method: 'invalid' }, ACCOUNT_KEY)
    ).resolves.toEqual(BAD_ARGUMENTS);
    await expect(invoke('decide-shell', approval, ACCOUNT_KEY)).resolves.toEqual(BAD_ARGUMENTS);
    expect(access.login).not.toHaveBeenCalled();
    expect(access.decideShell).not.toHaveBeenCalled();
  });

  it('requires an account for account revoke and still accepts no arguments for device revoke', async () => {
    const { access, main, approval, invoke } = setup();
    await expect(invoke('revoke-account', main)).resolves.toEqual(BAD_ARGUMENTS);
    await expect(invoke('revoke-account', main, {})).resolves.toEqual(BAD_ARGUMENTS);
    await expect(invoke('revoke-account', main, ACCOUNT_KEY, ACCOUNT_KEY)).resolves.toEqual(
      BAD_ARGUMENTS
    );
    await expect(invoke('revoke-account', approval, ACCOUNT_KEY)).resolves.toEqual(FORBIDDEN);
    await expect(invoke('revoke-all', main, ACCOUNT_KEY)).resolves.toEqual(BAD_ARGUMENTS);
    expect(access.revokeAccount).not.toHaveBeenCalled();
    expect(access.revokeAll).not.toHaveBeenCalled();

    await expect(invoke('revoke-account', main, ACCOUNT_KEY)).resolves.toEqual(REFUSED);
    await expect(invoke('revoke-all', main)).resolves.toEqual(REFUSED);
    expect(access.revokeAccount).toHaveBeenCalledExactlyOnceWith(ACCOUNT_KEY);
    expect(access.revokeAll).toHaveBeenCalledExactlyOnceWith();
  });

  it('still restricts shell decisions to approval owners and management to main owners', async () => {
    const { access, main, approval, invoke } = setup();
    await expect(invoke('decide-shell', main, decision, ACCOUNT_KEY)).resolves.toEqual(FORBIDDEN);
    await expect(invoke('begin-setup', approval, ACCOUNT_KEY)).resolves.toEqual(FORBIDDEN);
    expect(access.decideShell).not.toHaveBeenCalled();
    expect(access.beginSetup).not.toHaveBeenCalled();

    await expect(invoke('status', main)).resolves.toEqual(REFUSED);
    await expect(invoke('status', main, 'reconnect')).resolves.toEqual(REFUSED);
    await expect(invoke('status', main, ACCOUNT_KEY)).resolves.toEqual(BAD_ARGUMENTS);
    await expect(invoke('status', approval, 'reconnect')).resolves.toEqual(FORBIDDEN);
    await expect(invoke('status', approval)).resolves.toEqual(FORBIDDEN);
    await expect(invoke('shell-approval-status', main)).resolves.toEqual(FORBIDDEN);
    await expect(invoke('shell-approval-status', approval)).resolves.toEqual(REFUSED);
    await expect(invoke('shell-approval-status', approval, ACCOUNT_KEY)).resolves.toEqual(
      BAD_ARGUMENTS
    );
    approval.senderFrame.url = `${APP_ORIGIN}/`;
    await expect(invoke('shell-approval-status', approval)).resolves.toEqual(FORBIDDEN);
    await expect(invoke('decide-shell', approval, decision, ACCOUNT_KEY)).resolves.toEqual(
      FORBIDDEN
    );
    expect(access.getStatus.mock.calls).toEqual([[], ['reconnect']]);
    expect(access.getShellApproval.mock.calls).toEqual([[]]);
    expect(access.decideShell).not.toHaveBeenCalled();
  });
});
