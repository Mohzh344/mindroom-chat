import { expect, test } from '@playwright/test';
import { chooseFromAccountMenu, loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';

test('Settings reopens on the recent page unless it expired or a deep link names another page', async ({
  page,
}) => {
  test.skip(
    !(await disposableHomeserverIsUp()),
    `No homeserver at ${HOMESERVER}; run \`just hs-up\``
  );
  await page.setViewportSize({ width: 1280, height: 800 });
  const user = await registerDisposableUser(
    `settings_recovery_${Date.now().toString(36)}`,
    'settings-recovery-spec-password'
  );
  await loginWithPassword(page, { homeserver: HOMESERVER, ...user });

  const dialog = page.getByRole('dialog', { name: 'Settings' });
  const menu = dialog.getByRole('navigation', { name: 'Settings' });
  const chats = menu.getByRole('button', { name: 'Chats', exact: true });
  const open = () => chooseFromAccountMenu(page, 'Settings');
  const close = async () => {
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(dialog).toHaveCount(0);
  };

  await open();
  await chats.click();
  await close();
  await open();
  await expect(chats).toHaveAttribute('aria-pressed', 'true');
  await close();

  // Move wall time only; leave the sync client's timers running normally.
  const now = await page.evaluate(() => Date.now());
  await page.clock.setFixedTime(now + 61_000);
  await open();
  await expect(menu.getByRole('button', { name: 'Appearance', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true'
  );

  await chats.click();
  await close();
  // Navigate within the current document to keep the closed page in memory.
  await page.evaluate(() => {
    window.history.pushState(null, '', '/settings/privacy');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(
    menu.getByRole('button', { name: 'Privacy & security', exact: true })
  ).toHaveAttribute('aria-pressed', 'true');
});
