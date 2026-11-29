import { expect, test } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { joinRoom, registerAgentAccount, sendRoomMessage } from '../helpers/matrix';

const PREFIX = process.env.SHOT_PREFIX || 'before';

test('narrow thread toolbar keeps the layout selector in one horizontal row', async ({ page }) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  test.setTimeout(180_000);
  const reader = await registerDisposableUser(`narrow_${Date.now()}`, 'narrow-toolbar-password');
  const agent = await registerAgentAccount(HOMESERVER, 'organizer');
  const roomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: 'Planning desk',
    invite: [agent.userId],
  });
  await joinRoom(HOMESERVER, agent.accessToken, roomId);
  await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'Prepare a draft schedule',
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => {
    if (window !== window.top) return;
    localStorage.setItem(
      'settings',
      JSON.stringify({ useSystemTheme: false, themeId: 'dark-theme', hideThreadFilterBar: false })
    );
  });
  await loginWithPassword(page, { homeserver: HOMESERVER, ...reader, showToolCalls: false });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  const toolbar = page.locator('[data-room-thread-overview="true"]').getByRole('toolbar');
  const layout = toolbar.getByRole('group', { name: 'Thread layout' });
  await expect(layout.getByRole('button', { name: 'List', exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(layout.getByRole('button', { name: 'Group', exact: true })).toBeVisible();
  await expect(toolbar.locator('[data-time-filter-button]')).toBeVisible();
  await expect(toolbar.locator('[data-filters-button]')).toBeVisible();
  await expect(toolbar.locator('[data-search-toggle]')).toBeVisible();

  for (const width of [900, 700, 560]) {
    /* eslint-disable no-await-in-loop -- one viewport at a time. */
    await page.setViewportSize({ width, height: 900 });

    // The toolbar may wrap, but the layout buttons must stay together on a single row.
    await expect
      .poll(
        () =>
          layout.getByRole('button').evaluateAll((buttons) => {
            const tops = buttons.map((button) => Math.round(button.getBoundingClientRect().top));
            return tops.length >= 2 && new Set(tops).size === 1;
          }),
        { message: `layout selector should render as a single row at ${width}px` }
      )
      .toBe(true);
    await expect
      .poll(
        () =>
          toolbar.evaluate((element) => {
            const bar = element.getBoundingClientRect();
            return [...element.querySelectorAll('button')].every((button) => {
              const { left, right } = button.getBoundingClientRect();
              return (
                Math.round(left) >= Math.round(bar.left) &&
                Math.round(right) <= Math.round(bar.right)
              );
            });
          }),
        { message: `toolbar controls should fit inside the bar at ${width}px` }
      )
      .toBe(true);

    await page.screenshot({ path: `ui-audit/${PREFIX}-toolbar-${width}.png` });
    /* eslint-enable no-await-in-loop */
  }
});
