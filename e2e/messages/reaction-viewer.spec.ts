import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  CHROMIUM_WITH_SCROLLBARS,
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { joinRoom, matrixFetch, sendReaction, sendRoomMessage } from '../helpers/matrix';
import { touch } from '../helpers/touch';

const PASSWORD = 'reaction-viewer-spec-password';
const RUN = Date.now().toString(36);
const SHOTS = process.env.REACTION_VIEWER_SHOTS;
const MESSAGE = 'The paper lanterns are ready for the courtyard festival.';

const seed = async (layout: string) => {
  const register = async (localpart: string, displayname: string) => {
    const user = await registerDisposableUser(`rv_${localpart}_${layout}_${RUN}`, PASSWORD);
    await matrixFetch(HOMESERVER, `/profile/${encodeURIComponent(user.userId)}/displayname`, {
      method: 'PUT',
      accessToken: user.accessToken,
      body: JSON.stringify({ displayname }),
    });
    return user;
  };
  const [maya, samir, elena] = await Promise.all([
    register('maya', 'Maya Chen'),
    register('samir', 'Samir Patel'),
    register('elena', 'Elena Rostova'),
  ]);
  const roomId = await createRoom(HOMESERVER, maya.accessToken, {
    name: 'Courtyard Festival',
    invite: [samir.userId, elena.userId],
  });
  await Promise.all([
    joinRoom(HOMESERVER, samir.accessToken, roomId),
    joinRoom(HOMESERVER, elena.accessToken, roomId),
  ]);
  const target = await sendRoomMessage(HOMESERVER, samir.accessToken, roomId, {
    msgtype: 'm.text',
    body: MESSAGE,
  });
  await sendReaction(HOMESERVER, samir.accessToken, roomId, target, '👍');
  await Promise.all([
    sendReaction(HOMESERVER, elena.accessToken, roomId, target, '👍'),
    sendReaction(HOMESERVER, elena.accessToken, roomId, target, '🎉'),
  ]);
  return { maya, samir, elena, roomId, target };
};

const saveShot = async (page: Page, layout: string) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/${layout}-reactions.png`, animations: 'disabled' });
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
  await page.screenshot({ path: `${SHOTS}/${layout}-reactions-dark.png`, animations: 'disabled' });
};

test.use({ launchOptions: CHROMIUM_WITH_SCROLLBARS });

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

for (const layout of ['phone', 'desktop'] as const) {
  const phone = layout === 'phone';
  test.describe(layout, () => {
    test.use({
      viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 800 },
      hasTouch: phone,
      isMobile: phone,
    });

    test('inspects a reaction, switches senders and closes without toggling', async ({ page }) => {
      test.setTimeout(120_000);
      const world = await seed(layout);
      await loginWithPassword(page, {
        homeserver: HOMESERVER,
        username: world.maya.username,
        password: PASSWORD,
      });
      await page.evaluate(
        (id) => localStorage.setItem(`roomViewMode:${id}`, JSON.stringify('classic')),
        world.roomId
      );
      await page.goto(`/home/${encodeURIComponent(world.roomId)}`);
      const row = page.locator(`[data-message-id="${world.target}"]`).first();
      const chip = row.getByRole('button', { name: /🎉\s*1/ });
      await expect(chip).toBeVisible({ timeout: 60_000 });
      await expect(chip).toHaveAttribute('aria-pressed', 'false');
      await chip.scrollIntoViewIfNeeded();

      if (phone) {
        const { liftAllowed } = await touch(chip, [
          { type: 'start' },
          { type: 'wait', ms: 650 },
          { type: 'end' },
        ]);
        expect(liftAllowed).toBe(false);
      } else {
        await chip.click({ button: 'right' });
      }

      const dialog = page.getByRole('dialog', { name: 'Reactions' });
      const tabs = dialog.getByRole('tablist');
      const panel = dialog.getByRole('tabpanel');
      await expect(tabs.getByRole('tab', { selected: true })).toHaveText('🎉1');
      await expect(panel.getByText(world.elena.userId, { exact: true })).toBeVisible();
      await expect(panel.getByText('Samir Patel')).toHaveCount(0);
      await expect(page.getByRole('menu', { includeHidden: true })).toHaveCount(0);

      const thumbs = tabs.getByRole('tab', { name: /👍/ });
      await (phone ? thumbs.tap() : thumbs.click());
      await expect(thumbs).toHaveAttribute('aria-selected', 'true');
      const name = panel.getByText('Samir Patel', { exact: true });
      const userId = panel.getByText(world.samir.userId, { exact: true });
      await expect(name).toBeVisible();
      await expect(userId).toBeVisible();
      const panelWidth = (await panel.boundingBox())?.width ?? 0;
      expect((await name.boundingBox())?.width).toBeGreaterThan(panelWidth * 0.7);
      expect((await userId.boundingBox())?.width).toBeGreaterThan(panelWidth * 0.7);
      expect(await userId.evaluate((line) => line.scrollWidth)).toBeLessThanOrEqual(
        await userId.evaluate((line) => line.clientWidth)
      );
      const box = await dialog.boundingBox();
      if (!box) throw new Error('reaction dialog has no box');
      if (phone) {
        expect(box.width).toBe(390);
        expect(box.y + box.height).toBeCloseTo(844, 0);
      } else {
        expect(box.height).toBeLessThan(300);
        expect(box.x + box.width / 2).toBeCloseTo(640, 0);
        expect(box.y + box.height / 2).toBeCloseTo(400, 0);
      }
      await saveShot(page, layout);
      if (phone) await dialog.getByRole('button', { name: 'Close' }).tap();
      else await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await expect(chip).toHaveText('🎉1');
      await expect(chip).toHaveAttribute('aria-pressed', 'false');
      await expect(page.getByRole('menu')).toHaveCount(0);
    });
  });
}
