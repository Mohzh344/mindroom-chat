import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { DesktopAccessConsentStore } from '../../electron/main/desktopAccessConsent';
import { desktopAccountKey } from '../../src/app/lib/desktopAccountKey';
import { assertNoUnexpectedViolations, launchDesktop } from '../helpers/electronApp';

const APP_ORIGIN = 'capacitor://localhost';
const SHELL_APPROVAL_URL = `${APP_ORIGIN}/shell-approval/`;
const FAKE_HELPER_BIN = fileURLToPath(new URL('../helpers/fakeDesktopHelper.mjs', import.meta.url));

const DEMO_HOMESERVER = 'https://example.test';
const DEMO_USER_ID = '@demo_user:example.test';
const DEMO_AGENT_USER_ID = `@demo_assistant_${'a'.repeat(96)}:example.test`;
const DEMO_AGENT_NAME = 'demo_assistant';
const DEMO_AGENT_DEVICE_ID = 'DEMOAGENT1';
const DEMO_AGENT_ED25519 = 'DemoAgentEd25519Key000000000000000000000001';
const DEMO_PROJECT_ROOT = '/Users/demo/Projects';
const DEMO_ACCOUNT_KEY = desktopAccountKey(DEMO_HOMESERVER, DEMO_USER_ID);

type ShellApprovalWindowState = {
  exists: boolean;
  visible: boolean;
  focused: boolean;
};

const shellApprovalWindowState = (app: ElectronApplication): Promise<ShellApprovalWindowState> =>
  app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find((w) =>
      w.webContents.getURL().includes('/shell-approval')
    );
    return {
      exists: Boolean(win),
      visible: win ? win.isVisible() : false,
      focused: win ? win.isFocused() : false,
    };
  });

const writeJsonAtomic = (targetPath: string, payload: unknown): void => {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  fs.renameSync(tempPath, targetPath);
};

const waitForLoginScreen = async (page: Page): Promise<void> => {
  await expect(page.locator('input[name="serverInput"]')).toBeVisible();
};

const runSingleClickSetup = async (
  page: Page,
  mode: 'full' | 'restricted'
): Promise<{
  controllerKey: string;
  finishResult: Awaited<
    ReturnType<NonNullable<NonNullable<Window['mindroomDesktop']>['desktopAccess']>['finishSetup']>
  >;
}> => {
  // Record one real Electron input-event gesture in the main window.
  await page.locator('input[name="serverInput"]').click();

  return page.evaluate(
    async ({
      homeserver,
      accountKey,
      userId,
      agentUserId,
      agentName,
      agentDeviceId,
      agentEd25519,
      projectRoot,
      setupMode,
    }) => {
      const api = window.mindroomDesktop?.desktopAccess;
      if (!api) throw new Error('window.mindroomDesktop.desktopAccess is unavailable');

      const began = await api.beginSetup(accountKey);
      if (!began.ok) {
        throw new Error(`beginSetup failed: ${began.code} ${began.message ?? ''}`);
      }

      const loggedIn = await api.login(
        {
          homeserver,
          userId,
          method: 'auto',
          loginToken: 'demo_login_token_1',
        },
        accountKey
      );
      if (!loggedIn.ok) {
        throw new Error(`login failed: ${loggedIn.code} ${loggedIn.message ?? ''}`);
      }

      const paired = await api.pair(
        {
          controller: {
            userId: agentUserId,
            deviceId: agentDeviceId,
            ed25519: agentEd25519,
          },
          allowedRequesterIds: [userId],
          allowedAgentNames: [agentName],
          code: 'demo-pair-code-1',
        },
        accountKey
      );
      if (!paired.ok) {
        throw new Error(`pair failed: ${paired.code} ${paired.message ?? ''}`);
      }

      const finishResult = await api.finishSetup(
        {
          controllerKey: paired.value.controllerKey,
          agentName,
          mode: setupMode,
          fileRoots: [projectRoot],
          ...(setupMode === 'restricted' ? { shellEnabled: true } : {}),
        },
        accountKey
      );

      return { controllerKey: paired.value.controllerKey, finishResult };
    },
    {
      homeserver: DEMO_HOMESERVER,
      accountKey: DEMO_ACCOUNT_KEY,
      userId: DEMO_USER_ID,
      agentUserId: DEMO_AGENT_USER_ID,
      agentName: DEMO_AGENT_NAME,
      agentDeviceId: DEMO_AGENT_DEVICE_ID,
      agentEd25519: DEMO_AGENT_ED25519,
      projectRoot: DEMO_PROJECT_ROOT,
      setupMode: mode,
    }
  );
};

test.afterEach(assertNoUnexpectedViolations);

test('cancelling app quit leaves existing desktop control and shell grants running', async () => {
  test.skip(process.platform !== 'darwin', 'macOS quit cancellation');
  const session = await launchDesktop({ offline: true, desktopHelperBin: FAKE_HELPER_BIN });
  try {
    const { app, page } = session;
    await waitForLoginScreen(page);
    const { finishResult } = await runSingleClickSetup(page, 'full');
    expect(finishResult).toMatchObject({
      ok: true,
      value: { accounts: { [DEMO_ACCOUNT_KEY]: { status: { bridge: { state: 'control' } } } } },
    });

    // Veto this real Electron quit at window close without relying on renderer activation.
    await app.evaluate(({ app: electronApp, BrowserWindow }) => {
      const main = BrowserWindow.getAllWindows().find((win) => win.isVisible());
      if (!main) throw new Error('Main window is not visible.');
      return new Promise<void>((resolve) => {
        main.once('close', (event) => {
          event.preventDefault();
          resolve();
        });
        electronApp.quit();
      });
    });

    const snapshot = await page.evaluate(() => window.mindroomDesktop?.desktopAccess?.status());
    expect(snapshot).toMatchObject({
      ok: true,
      value: {
        accounts: {
          [DEMO_ACCOUNT_KEY]: {
            status: { bridge: { state: 'control' }, shell: { auto_approve_until_revoked: true } },
          },
        },
      },
    });
  } finally {
    await session.close();
  }
});

test('confirmed app quit waits for the desktop helper to exit', async () => {
  const session = await launchDesktop({ offline: true, desktopHelperBin: FAKE_HELPER_BIN });
  const storage = path.join(session.userData, 'desktop-bridge-test', 'mindroom_data');
  const hold = path.join(storage, 'hold-helper-exit');
  try {
    const { app, page } = session;
    await waitForLoginScreen(page);
    const { finishResult } = await runSingleClickSetup(page, 'full');
    expect(finishResult.ok).toBe(true);
    fs.writeFileSync(hold, '');

    const child = app.process();
    await app.evaluate(({ app: electronApp }) => {
      setImmediate(() => electronApp.quit());
    });
    await expect.poll(() => fs.existsSync(path.join(storage, 'helper-stopping'))).toBe(true);
    // A second quit while the helper is still exiting must also be deferred.
    await app.evaluate(({ app: electronApp }) => electronApp.quit());
    expect(await app.evaluate(({ app: electronApp }) => electronApp.isReady())).toBe(true);
    fs.unlinkSync(hold);
    await expect.poll(() => child.exitCode).toBe(0);
  } finally {
    fs.rmSync(hold, { force: true });
    await session.close();
  }
});

test('confirmed app quit exits when the available desktop helper was never started', async () => {
  const session = await launchDesktop({ offline: true, desktopHelperBin: FAKE_HELPER_BIN });
  try {
    const { app, page } = session;
    await waitForLoginScreen(page);
    const snapshot = await page.evaluate(() => window.mindroomDesktop?.desktopAccess?.status());
    expect(snapshot).toMatchObject({
      ok: true,
      value: { availability: 'available', helperRunning: false, helperError: null, accounts: {} },
    });

    const child = app.process();
    await app.evaluate(({ app: electronApp }) => {
      setImmediate(() => electronApp.quit());
    });
    await expect.poll(() => child.exitCode).toBe(0);
  } finally {
    await session.close();
  }
});

test('desktopAccess IPC rejects sensitive actions without a user gesture and consumes gestures once', async () => {
  const session = await launchDesktop({
    offline: true,
    desktopHelperBin: FAKE_HELPER_BIN,
  });
  try {
    const { page } = session;
    await waitForLoginScreen(page);

    const unclickedResults = await page.evaluate(async (accountKey) => {
      const api = window.mindroomDesktop?.desktopAccess;
      if (!api) throw new Error('desktopAccess bridge missing');
      const begin = await api.beginSetup(accountKey);
      const revoke = await api.revokeAll();
      const permission = await api.requestPermission('accessibility');
      return { begin, revoke, permission };
    }, DEMO_ACCOUNT_KEY);

    expect(unclickedResults.begin).toEqual({ ok: false, code: 'NO_USER_GESTURE' });
    expect(unclickedResults.revoke).toEqual({ ok: false, code: 'NO_USER_GESTURE' });
    expect(unclickedResults.permission).toEqual({ ok: false, code: 'NO_USER_GESTURE' });

    // One real click unlocks exactly one sensitive IPC action.
    await page.locator('input[name="serverInput"]').click();
    const afterClick = await page.evaluate(async () => {
      const api = window.mindroomDesktop?.desktopAccess;
      if (!api) throw new Error('desktopAccess bridge missing');
      const first = await api.requestPermission('accessibility');
      const second = await api.requestPermission('screen_recording');
      return { first, second };
    });

    expect(afterClick.first.ok).toBe(true);
    if (afterClick.first.ok) {
      expect(afterClick.first.value.permissions.accessibility).toBe('granted');
    }
    expect(afterClick.second).toEqual({ ok: false, code: 'NO_USER_GESTURE' });
  } finally {
    await session.close();
  }
});

test('single-click full setup writes mode-0600 consent and revokeAll persists across relaunch', async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'mindroom-desktop-access-e2e-'));
  const consentPath = path.join(userData, 'desktop-access-consent.json');
  const expectedNativeConfig = path.join(
    userData,
    'desktop-bridge-test',
    'mindroom_data',
    'accounts',
    DEMO_ACCOUNT_KEY,
    'desktop_bridge',
    'native_config.json'
  );
  let controllerKey = '';

  try {
    // 1. Single-click Full Access setup inside isolated userData.
    const first = await launchDesktop({
      offline: true,
      userData,
      desktopHelperBin: FAKE_HELPER_BIN,
    });
    try {
      await waitForLoginScreen(first.page);
      const setup = await runSingleClickSetup(first.page, 'full');
      controllerKey = setup.controllerKey;
      expect(setup.finishResult.ok).toBe(true);

      expect(fs.existsSync(consentPath)).toBe(true);
      expect(fs.statSync(consentPath).mode & 0o777).toBe(0o600);
      const savedConsent = JSON.parse(
        fs.readFileSync(consentPath, 'utf8')
      ) as DesktopAccessConsentStore;
      expect(savedConsent.version).toBe(3);
      expect(fs.existsSync(expectedNativeConfig)).toBe(true);

      const statusRes = await first.page.evaluate(async () => {
        const api = window.mindroomDesktop?.desktopAccess;
        if (!api) throw new Error('desktopAccess bridge missing');
        return api.status();
      });
      expect(statusRes.ok).toBe(true);
      if (!statusRes.ok) throw new Error('status failed');
      const pairingId = statusRes.value.accounts[DEMO_ACCOUNT_KEY]?.status.config.controllers.find(
        (ctrl) => ctrl.controller_key === controllerKey
      )?.pairing_id;
      expect(pairingId).toMatch(/\S/);
      const accountKey = desktopAccountKey(DEMO_HOMESERVER, DEMO_USER_ID);
      expect(savedConsent.accounts[accountKey]?.controllers[controllerKey]).toMatchObject({
        mode: 'full',
        agentName: DEMO_AGENT_NAME,
        binding: {
          pairingId,
          session: { homeserver: DEMO_HOMESERVER, userId: DEMO_USER_ID, deviceId: 'DEMOMACDEV1' },
          allowedRequesterIds: [DEMO_USER_ID],
          allowedAgentNames: [DEMO_AGENT_NAME],
        },
      });
      expect(statusRes.value.availability).toBe('available');
      expect(statusRes.value.helperRunning).toBe(true);
      expect(statusRes.value.accounts[DEMO_ACCOUNT_KEY]?.consent[controllerKey]?.mode).toBe('full');
      expect(statusRes.value.accounts[DEMO_ACCOUNT_KEY]?.status.config.enabled).toBe(true);
      expect(statusRes.value.accounts[DEMO_ACCOUNT_KEY]?.status.config.allowed_app_ids).toContain(
        'primary-screen'
      );
      expect(statusRes.value.accounts[DEMO_ACCOUNT_KEY]?.status.config.file_roots).toEqual([
        DEMO_PROJECT_ROOT,
      ]);
      expect(statusRes.value.accounts[DEMO_ACCOUNT_KEY]?.status.config.shell_enabled).toBe(true);
      expect(statusRes.value.accounts[DEMO_ACCOUNT_KEY]?.status.bridge.state).toBe('control');
      expect(statusRes.value.accounts[DEMO_ACCOUNT_KEY]?.status.authority.control_available).toBe(
        true
      );
      expect(statusRes.value.accounts[DEMO_ACCOUNT_KEY]?.status.authority.control_scope).toBe(
        'computer'
      );
      expect(
        statusRes.value.accounts[DEMO_ACCOUNT_KEY]?.status.shell.auto_approve_until_revoked
      ).toBe(true);
    } finally {
      await first.close();
    }

    // 2. Relaunch verifies Full Access reapplies, then revokeAll clears everything.
    const second = await launchDesktop({
      offline: true,
      userData,
      desktopHelperBin: FAKE_HELPER_BIN,
    });
    try {
      await waitForLoginScreen(second.page);
      await expect
        .poll(async () => {
          const res = await second.page.evaluate(() =>
            window.mindroomDesktop?.desktopAccess?.status()
          );
          return res && res.ok
            ? {
                helperRunning: res.value.helperRunning,
                bridgeState: res.value.accounts[DEMO_ACCOUNT_KEY]?.status.bridge.state,
                controlAvailable:
                  res.value.accounts[DEMO_ACCOUNT_KEY]?.status.authority.control_available,
                shellUntilRevoked:
                  res.value.accounts[DEMO_ACCOUNT_KEY]?.status.shell.auto_approve_until_revoked,
                consentMode: res.value.accounts[DEMO_ACCOUNT_KEY]?.consent[controllerKey]?.mode,
              }
            : null;
        })
        .toEqual({
          helperRunning: true,
          bridgeState: 'control',
          controlAvailable: true,
          shellUntilRevoked: true,
          consentMode: 'full',
        });

      await second.page.locator('input[name="serverInput"]').click();
      const revoked = await second.page.evaluate(async () => {
        const api = window.mindroomDesktop?.desktopAccess;
        if (!api) throw new Error('desktopAccess bridge missing');
        return api.revokeAll();
      });
      expect(revoked.ok).toBe(true);
      if (!revoked.ok) throw new Error('revokeAll failed');
      expect(revoked.value.accounts[DEMO_ACCOUNT_KEY]?.consent).toEqual({});
      expect(revoked.value.accounts[DEMO_ACCOUNT_KEY]?.status.config.controllers).toEqual([]);
      expect(revoked.value.accounts[DEMO_ACCOUNT_KEY]?.status.bridge.state).toBe('stopped');
      expect(revoked.value.accounts[DEMO_ACCOUNT_KEY]?.status.authority.control_available).toBe(
        false
      );
      expect(
        revoked.value.accounts[DEMO_ACCOUNT_KEY]?.status.shell.auto_approve_until_revoked
      ).toBe(false);

      expect(fs.statSync(consentPath).mode & 0o777).toBe(0o600);
      const clearedConsent = JSON.parse(
        fs.readFileSync(consentPath, 'utf8')
      ) as DesktopAccessConsentStore;
      expect(clearedConsent.version).toBe(3);
      expect(clearedConsent.accounts).toEqual({});
    } finally {
      await second.close();
    }

    // 3. Relaunch after revokeAll stays cleanly revoked and stopped.
    const third = await launchDesktop({
      offline: true,
      userData,
      desktopHelperBin: FAKE_HELPER_BIN,
    });
    try {
      await waitForLoginScreen(third.page);
      await expect
        .poll(async () => {
          const res = await third.page.evaluate(() =>
            window.mindroomDesktop?.desktopAccess?.status()
          );
          return res && res.ok
            ? {
                consent: res.value.accounts[DEMO_ACCOUNT_KEY]?.consent,
                controllers: res.value.accounts[DEMO_ACCOUNT_KEY]?.status.config.controllers ?? [],
                enabled: res.value.accounts[DEMO_ACCOUNT_KEY]?.status.config.enabled ?? false,
                bridgeState: res.value.accounts[DEMO_ACCOUNT_KEY]?.status.bridge.state ?? 'stopped',
                controlAvailable:
                  res.value.accounts[DEMO_ACCOUNT_KEY]?.status.authority.control_available ?? false,
                shellUntilRevoked:
                  res.value.accounts[DEMO_ACCOUNT_KEY]?.status.shell.auto_approve_until_revoked ??
                  false,
              }
            : null;
        })
        .toEqual({
          consent: {},
          controllers: [],
          enabled: false,
          bridgeState: 'stopped',
          controlAvailable: false,
          shellUntilRevoked: false,
        });
    } finally {
      await third.close();
    }
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test('floating shell approval keeps Deny visible and requires both arming and scrolling before approving', async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mindroom-desktop-shell-storage-'));
  try {
    const session = await launchDesktop({
      offline: true,
      desktopHelperBin: FAKE_HELPER_BIN,
      desktopStoragePath: storageDir,
    });
    try {
      const { app, page } = session;
      await waitForLoginScreen(page);

      // No floating approval window exists until a shell command is pending.
      expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(
        1
      );

      const setup = await runSingleClickSetup(page, 'restricted');
      expect(setup.finishResult.ok).toBe(true);

      await page.locator('input[name="serverInput"]').focus();

      const requestId = 'cmd-demo-escape-1';
      const comment = `# ${'demo '.repeat(25)}comment`;
      const scriptHead = `${comment}\n${'echo hello\n'.repeat(38)}`;
      const literal = String.raw`printf '\n'`;
      const rawCommand = `${scriptHead}${literal}\n\tprintf '\u001b[31mDemo Mac\u001b[0m' # check`;
      const expectedEscapedCommand = `${scriptHead}${literal}\n\\tprintf '\\x1b[31mDemo Mac\\x1b[0m' # check`;
      const cwd = path.join(storageDir, 'demo  dir');
      fs.mkdirSync(cwd);

      const requestShell = (id: string, command: string) =>
        writeJsonAtomic(path.join(storageDir, 'pending-shell.json'), {
          request_id: id,
          approval_id: `approval:${id}`,
          requester_id: DEMO_USER_ID,
          agent_name: DEMO_AGENT_NAME,
          command,
          cwd,
          expires_at_ms: Date.now() + 60_000,
          controller_key: setup.controllerKey,
        });
      const approvalWinPromise = app.waitForEvent('window');
      requestShell(requestId, rawCommand);

      const approvalPage = await approvalWinPromise;
      await session.watchPage(approvalPage);
      await approvalPage.waitForURL(SHELL_APPROVAL_URL);
      await approvalPage.waitForLoadState('domcontentloaded');

      const preview = approvalPage.getByTestId('shell-approval-command');
      await expect(preview).toBeVisible();

      // Read all button states in one evaluation so slow CI runners cannot outrun the 1 s delay.
      const initialButtons = await approvalPage.evaluate(() =>
        Array.from(document.querySelectorAll('button')).map((btn) => ({
          text: btn.textContent?.trim() ?? '',
          disabled: btn.disabled,
        }))
      );
      expect(initialButtons).toContainEqual({
        text: expect.stringMatching(/^Approve once \(\d+\.\ds\)$/),
        disabled: true,
      });
      expect(initialButtons).toContainEqual({
        text: expect.stringMatching(/^Auto-approve 15 min \(\d+\.\ds\)$/),
        disabled: true,
      });
      expect(initialButtons).toContainEqual({
        text: 'Deny',
        disabled: false,
      });

      const footer = approvalPage.getByTestId('shell-approval-footer');
      const deny = footer.getByRole('button', { name: 'Deny' });
      await expect(deny).toBeInViewport({ ratio: 1 });
      await expect(deny).toBeEnabled();

      // Keep real line breaks and literal backslashes; distinguish real controls and tabs.
      await expect.poll(() => preview.textContent()).toBe(expectedEscapedCommand);
      await expect(preview.locator('[data-shell-escape="true"]')).toHaveText([
        String.raw`\x1b`,
        String.raw`\x1b`,
      ]);
      await expect(preview.locator('[data-shell-tab="true"]')).toHaveText(String.raw`\t`);
      const gutter = preview.locator('[data-line]');
      expect(
        await gutter.evaluateAll((cells) => cells.map((cell) => cell.getAttribute('data-line')))
      ).toEqual(Array.from({ length: 41 }, (_, index) => String(index + 1)));
      // The first logical line wraps below its number, then line 2 gets a new number.
      const rowHeight = (line: number) =>
        preview
          .locator(`[data-line="${line}"] + span`)
          .evaluate((cell) => cell.getBoundingClientRect().height);
      expect(await rowHeight(1)).toBeGreaterThan((await rowHeight(2)) * 1.5);
      expect(
        await gutter.first().evaluate((cell) => getComputedStyle(cell, '::before').content)
      ).toBe('"1"');
      expect(await preview.evaluate((el) => el.scrollHeight)).toBe(
        await preview.evaluate((el) => el.clientHeight)
      );
      await expect(approvalPage.getByTestId('shell-approval-size')).toHaveText(
        `The command is ${rawCommand.length} characters on 41 lines; read all of it before answering.`
      );
      await expect(approvalPage.getByTestId('shell-approval-warning')).toContainText(
        'highlighted as escapes.'
      );
      expect(await approvalPage.getByTestId('shell-approval-cwd').innerText()).toBe(cwd);
      await expect(approvalPage.getByTestId('shell-approval-actor')).toContainText(DEMO_AGENT_NAME);

      // The floating approval window shows without stealing focus.
      await expect
        .poll(() => shellApprovalWindowState(app))
        .toEqual({ exists: true, visible: true, focused: false });

      // Programmatic decideShell without a click/key gesture is rejected.
      const unclickedDecision = await approvalPage.evaluate(
        ({ approvalId, accountKey }) => {
          const api = window.mindroomDesktop?.shellApproval;
          if (!api) throw new Error('shellApproval bridge missing');
          return api.decideShell({ approvalId, approved: true }, accountKey);
        },
        { approvalId: `approval:${requestId}`, accountKey: DEMO_ACCOUNT_KEY }
      );
      expect(unclickedDecision).toEqual({ ok: false, code: 'NO_USER_GESTURE' });

      // Exact names appear after arming; neither approval unlocks until the body is reviewed.
      const armedApproveBtn = footer.getByRole('button', { name: 'Approve once', exact: true });
      const armedAutoBtn = footer.getByRole('button', { name: 'Auto-approve 15 min', exact: true });
      const scrollHint = footer.getByTestId('shell-approval-scroll-hint');
      await expect(armedApproveBtn).toBeDisabled({ timeout: 5_000 });
      await expect(armedAutoBtn).toBeDisabled();
      await expect(scrollHint).toBeVisible();
      const body = approvalPage.getByTestId('shell-approval-body');
      await body.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
      await expect(scrollHint).toHaveCount(0);
      await expect(armedApproveBtn).toBeEnabled();
      await expect(armedAutoBtn).toBeEnabled();

      await armedApproveBtn.click();

      // Approving resolves the pending command and hides the floating window.
      await expect
        .poll(() => shellApprovalWindowState(app))
        .toMatchObject({ exists: true, visible: false });

      const statusAfter = await page.evaluate(async () => {
        const api = window.mindroomDesktop?.desktopAccess;
        if (!api) throw new Error('desktopAccess bridge missing');
        return api.status();
      });
      expect(statusAfter.ok).toBe(true);
      if (statusAfter.ok) {
        expect(statusAfter.value.accounts[DEMO_ACCOUNT_KEY]?.status.shell.pending).toBeNull();
      }

      const decisionsPath = path.join(storageDir, 'shell-decisions.jsonl');
      expect(fs.existsSync(decisionsPath)).toBe(true);
      const decisions = fs
        .readFileSync(decisionsPath, 'utf8')
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as { request_id: string; approval_id: string; approved: boolean }
        );
      expect(decisions).toContainEqual(
        expect.objectContaining({
          request_id: requestId,
          approval_id: expect.stringMatching(/^approval:/),
          approved: true,
        })
      );

      // Short commands fit without scrolling, even with account metadata and a long controller ID.
      for (const { command, height } of [
        { command: 'pwd', height: 372 },
        { command: 'echo one\necho two\necho three\necho four', height: 412 },
      ]) {
        requestShell(`cmd-demo-${height}`, command);
        await expect.poll(() => preview.textContent()).toBe(command);
        await expect(body.getByTestId('shell-approval-account-id')).toHaveText(
          `${DEMO_USER_ID} (${DEMO_HOMESERVER})`
        );
        await expect(body.getByTestId('shell-approval-controller-id')).toHaveText(
          DEMO_AGENT_USER_ID
        );
        expect(
          await app.evaluate(
            ({ BrowserWindow }) =>
              BrowserWindow.getAllWindows()
                .find((win) => win.webContents.getURL().includes('/shell-approval'))
                ?.getBounds().height
          )
        ).toBe(height);
        await expect(scrollHint).toHaveCount(0);
        expect(await body.evaluate((el) => el.scrollHeight <= el.clientHeight + 2)).toBe(true);
        await expect(armedApproveBtn).toBeEnabled();
        await expect(armedAutoBtn).toBeEnabled();
        await expect(deny).toBeInViewport({ ratio: 1 });
        await deny.click();
        await expect.poll(() => shellApprovalWindowState(app)).toMatchObject({ visible: false });
      }
    } finally {
      await session.close();
    }
  } finally {
    fs.rmSync(storageDir, { recursive: true, force: true });
  }
});
