import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { seedSettings } from '../helpers/designChoices';
import {
  CHROMIUM_WITH_SCROLLBARS,
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { seedRoomOverviewState, sendReaction } from '../helpers/matrix';

const SHOTS = process.env.PASTE_PREVIEW_SHOTS;
const BASELINE = process.env.PASTE_PREVIEW_BASELINE === '1';
const ROW = '[data-message-id]';
const PREVIEW = '[data-paste-preview]';
const FIRST = 'Here is the build log from the demo queue:';
const TWO = 'Here are the worker and scheduler logs:';
const log = (processName: string) =>
  Array.from({ length: 1_024 }, (_, n) => {
    const counter = String(n + 1).padStart(4, '0');
    return `${counter}  INFO  ${processName}: finished demo task ${n + 1} in ${(n * 97) % 333} ms`;
  }).join('\n');
const SOURCE = log('queue-worker');
const SCHEDULER = log('scheduler-worker');

const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  await page.mouse.move(0, 0);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: `${SHOTS}/${name}.png`, animations: 'disabled' });
};

const room = async (page: Page, viewMode: 'classic' | 'threaded') => {
  const writer = await registerDisposableUser(
    `paste_preview_${randomUUID()}`,
    'paste-preview-password'
  );
  const roomId = await createRoom(HOMESERVER, writer.accessToken, { name: 'Demo Queue' });
  await seedSettings(page, {
    mediaAutoLoad: true,
    useSystemTheme: true,
    darkThemeId: 'dark-theme',
  });
  await loginWithPassword(page, { homeserver: HOMESERVER, ...writer });
  await seedRoomOverviewState({ page, roomId, userId: writer.userId, viewMode });
  await page.goto(`/home/${encodeURIComponent(roomId)}`);
  const composer = page.locator('[data-editable-name="RoomInput"]');
  await expect(composer).toBeVisible({ timeout: 60_000 });
  return { composer, roomId, writer };
};

const paste = async (composer: Locator, text: string) => {
  await composer.evaluate((element, source) => {
    const data = new DataTransfer();
    data.setData('text/plain', source);
    element.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
    );
  }, text);
};

const names = (composer: Locator) => composer.locator('[data-editor-inline="paste-marker"]');
const fileCard = (page: Page, name: string) => page.locator(`${ROW} [title="${name}"]`);

test.use({
  viewport: { width: 1280, height: 900 },
  colorScheme: 'dark',
  launchOptions: CHROMIUM_WITH_SCROLLBARS,
});
test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  test.setTimeout(120_000);
});

test('a caption owns its paste previews, with copy, download and independent folds', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { composer } = await room(page, 'classic');
  await expect(page.locator('html')).toHaveAttribute('data-theme-kind', 'dark');
  await composer.pressSequentially(`${FIRST} `);
  await paste(composer, SOURCE);
  await expect(names(composer)).toHaveCount(1);
  const filename = (await names(composer).innerText()).trim();
  await composer.pressSequentially(' End of excerpt.');
  await composer.press('Enter');
  const first = page.locator(ROW).filter({ hasText: FIRST });
  await expect(first).toBeVisible({ timeout: 30_000 });
  const preview = first.locator(PREVIEW);
  const code = preview.locator('code');
  if (BASELINE) {
    await expect(fileCard(page, filename)).toBeVisible();
  } else {
    await expect(code).toContainText('0001  INFO  queue-worker');
    await expect(first).toContainText('End of excerpt.');
    await expect(fileCard(page, filename)).toHaveCount(0);
    await expect(page.locator(ROW).filter({ has: page.locator(PREVIEW) })).toHaveCount(1);
    expect(await code.textContent()).toBe(SOURCE.split('\n', 5).join('\n'));
    await expect(code).toHaveCSS('white-space', 'pre-wrap');
    await expect(preview.getByRole('button', { expanded: false })).toHaveText(
      'Show all 1,024 lines'
    );
  }
  await shot(page, 'desktop-dark-collapsed');
  if (!BASELINE) {
    await preview.getByRole('button', { name: 'Copy', exact: true }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(SOURCE);
    const toggle = preview.getByRole('button', { name: 'Show all 1,024 lines' });
    const controlled = await toggle.getAttribute('aria-controls');
    await toggle.click();
    const scroll = preview.getByRole('region');
    await expect(scroll).toHaveAttribute('id', controlled!);
    const size = await scroll.evaluate((element) => ({
      height: element.clientHeight,
      content: element.scrollHeight,
    }));
    expect(size.height).toBeLessThanOrEqual(300);
    expect(size.content).toBeGreaterThan(size.height);
    await shot(page, 'desktop-dark-expanded');
    const saved = page.waitForEvent('download');
    await preview.getByRole('button', { name: `Download ${filename}` }).click();
    const download = await saved;
    expect(download.suggestedFilename()).toBe(filename);
    expect(await readFile(await download.path(), 'utf8')).toBe(SOURCE);
    await preview.getByRole('button', { name: 'Show less' }).click();
    await expect(preview.getByRole('region')).toHaveCount(0);
  }

  await composer.pressSequentially(`${TWO} `);
  await paste(composer, SOURCE);
  await expect(names(composer)).toHaveCount(1);
  await composer.pressSequentially(' And the scheduler: ');
  await paste(composer, SCHEDULER);
  await expect(names(composer)).toHaveCount(2);
  const files = (await names(composer).allInnerTexts()).map((name) => name.trim());
  await composer.press('Enter');
  const pair = page.locator(ROW).filter({ hasText: TWO });
  await expect(pair).toBeVisible({ timeout: 30_000 });
  const cards = pair.locator(PREVIEW);
  if (BASELINE) {
    await expect(fileCard(page, files[0]!)).toBeVisible();
    await expect(fileCard(page, files[1]!)).toBeVisible();
  } else {
    await expect(cards).toHaveCount(2);
    await expect(cards.nth(0).locator('code')).toContainText('0001  INFO  queue-worker');
    await expect(cards.nth(1).locator('code')).toContainText('0001  INFO  scheduler-worker');
    await expect(
      page.locator(ROW).filter({ has: page.locator('[title^="mindroom-paste-"]') })
    ).toHaveCount(0);
  }
  await shot(page, 'desktop-dark-two-pastes');
  if (SHOTS) {
    await page.setViewportSize({ width: 390, height: 844 });
    await pair.scrollIntoViewIfNeeded();
    await shot(page, 'phone-dark');
  }
});

test('a paste upload that starts a thread still has a row in the room', async ({ page }) => {
  test.skip(BASELINE, 'Only the caption flow is needed for before screenshots');
  const { composer, roomId, writer } = await room(page, 'threaded');
  await composer.pressSequentially(`${FIRST} `);
  await paste(composer, SOURCE);
  await expect(names(composer)).toHaveCount(1);
  const filename = (await names(composer).innerText()).trim();
  await composer.press('Enter');
  const root = page.locator(ROW).filter({ has: page.locator(`[title="${filename}"]`) });
  const open = root.getByRole('button', { name: /1 reply/i });
  await expect(open).toBeVisible({ timeout: 30_000 });
  const rootId = (await root.getAttribute('data-message-id'))!;
  await expect(page.locator(PREVIEW)).toHaveCount(0);
  await open.click();
  const preview = page.locator(ROW).filter({ hasText: FIRST }).locator(PREVIEW);
  await expect(preview.locator('code')).toContainText('0001  INFO  queue-worker');
  const fileRow = preview
    .locator('xpath=ancestor::*[@data-timeline-rows]')
    .locator(`[title="${filename}"]`);
  await expect(fileRow).toHaveCount(0);
  await sendReaction(HOMESERVER, writer.accessToken, roomId, rootId, '👍');
  await expect(fileRow).toBeVisible();
});
