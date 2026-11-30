import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  createDefaultThreadFilterState,
  createThreadFixture,
  matrixFetch,
  seedRoomOverviewState,
  sendThreadInRoom,
} from '../helpers/matrix';

const SHOTS = process.env.RESOLVE_UNDO_SHOTS;
const undoPill = (page: Page) => page.locator('[data-thread-resolve-undo="true"]');
const undoButton = (pill: Locator) => pill.locator('[data-thread-resolve-undo-button="true"]');
const resolvedNotice = (pill: Locator, title: string) =>
  pill.getByText(`Resolved: ${title}`, { exact: true });
const overviewRow = (page: Page, rootId: string) =>
  page.locator(`[data-compact-room-view] [data-scroll-anchor="${rootId}"]`);
const footer = (page: Page, kind: 'room' | 'thread') =>
  page.locator(`[data-room-footer="true"][data-footer-of="${kind}"]`);
const composerText = (composer: Locator) =>
  composer.evaluate((element) =>
    Array.from(element.querySelectorAll('[data-slate-string]'), (node) => node.textContent).join('')
  );

const openOverview = async (page: Page) => {
  const { username, password, accessToken, userId } = await registerDisposableUser(
    `resolve_undo_${randomUUID()}`,
    'resolve-undo-spec-password'
  );
  await matrixFetch(HOMESERVER, `/profile/${encodeURIComponent(userId)}/displayname`, {
    method: 'PUT',
    accessToken,
    body: JSON.stringify({ displayname: 'Alex Morgan' }),
  });
  const first = await createThreadFixture(HOMESERVER, accessToken, {
    name: 'Studio planning',
    rootBody: 'Choose a cover illustration',
    replyBody: 'The lighthouse sketch is ready to review.',
  });
  const { roomId } = first;
  const second = await sendThreadInRoom(HOMESERVER, accessToken, roomId, {
    rootBody: 'Check the print proof',
    replyBody: 'The sample is on the studio table.',
  });
  const third = await sendThreadInRoom(HOMESERVER, accessToken, roomId, {
    rootBody: 'Plan the release notes',
    replyBody: 'Let’s collect ideas for a short introduction.',
  });

  await loginWithPassword(page, { homeserver: HOMESERVER, username, password });
  await seedRoomOverviewState({
    page,
    roomId,
    userId,
    viewMode: 'compact',
    // The v1 storage format takes its status filters from the query.
    filterState: {
      ...createDefaultThreadFilterState(),
      resolved: 'exclude',
      searchQuery: '-is:resolved',
    },
  });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  const rows = [first, second, third].map(({ rootId }) => overviewRow(page, rootId));
  await Promise.all(rows.map((row) => expect(row).toBeVisible({ timeout: 30_000 })));
  return { first, second, third };
};

const resolveFromOverview = async (row: Locator, notice: Locator) => {
  await row.hover();
  await row.locator('[data-compact-thread-resolve="true"]').click();
  // The card can disappear optimistically, but only a saved resolve updates the notice.
  await expect(notice).toBeVisible();
  await expect(row).toBeHidden();
};

const expectPillAboveComposer = async (pill: Locator, composerArea: Locator) => {
  await expect(pill).toBeVisible();
  await expect(pill).toBeInViewport({ ratio: 1 });
  await expect(async () => {
    const [notice, area] = await Promise.all([pill.boundingBox(), composerArea.boundingBox()]);
    if (!notice || !area) throw new Error('The Undo pill and composer both need a layout box');
    const bottomGap = area.y - (notice.y + notice.height);
    const centerOffset = notice.x + notice.width / 2 - (area.x + area.width / 2);
    expect(bottomGap, 'pill is above the composer').toBeGreaterThan(0);
    expect(bottomGap, 'pill sits next to the composer').toBeLessThan(notice.height);
    expect(Math.abs(centerOffset), 'pill is centered in the conversation').toBeLessThanOrEqual(1);
  }).toPass({ timeout: 3_000 });
};

const prepareScreenshot = async (page: Page) => {
  if (SHOTS) {
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
  }
};

const screenshot = async (page: Page, name: string, notice?: Locator) => {
  if (!SHOTS) return;
  // On desktop, hovering the message pauses expiry without stealing composer focus.
  await notice?.hover();
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), animations: 'disabled' });
};

test.use({ locale: 'en-US', reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });
test.describe.configure({ timeout: 120_000 });

test.beforeEach(async () => {
  test.skip(
    !(await disposableHomeserverIsUp()),
    `No homeserver at ${HOMESERVER}; run \`just hs-up\``
  );
});

test('Room Overview offers Undo and Mod+Z pops the most recent resolve first', async ({ page }) => {
  const { first, second, third } = await openOverview(page);
  const firstRow = overviewRow(page, first.rootId);
  const secondRow = overviewRow(page, second.rootId);
  const thirdRow = overviewRow(page, third.rootId);
  const pill = undoPill(page);
  const firstNotice = resolvedNotice(pill, first.rootBody);
  const secondNotice = resolvedNotice(pill, second.rootBody);
  const thirdNotice = resolvedNotice(pill, third.rootBody);
  const more = pill.getByText('+1', { exact: true });

  await test.step('the bottom-center Undo button restores the resolved card', async () => {
    await prepareScreenshot(page);
    await resolveFromOverview(firstRow, firstNotice);
    await expectPillAboveComposer(pill, footer(page, 'room'));
    await screenshot(page, 'overview-desktop', firstNotice);
    await undoButton(pill).click();
    await expect(firstRow).toBeVisible();
    await expect(pill).toBeHidden();
  });

  await test.step('two resolves show +1 and Mod+Z reopens them newest first', async () => {
    await resolveFromOverview(secondRow, secondNotice);
    await resolveFromOverview(thirdRow, thirdNotice);
    await expect(more).toBeVisible();

    await page.keyboard.press('ControlOrMeta+z');
    await expect(thirdRow).toBeVisible();
    await expect(secondRow).toBeHidden();
    await expect(secondNotice).toBeVisible();
    await expect(more).toBeHidden();

    await page.keyboard.press('ControlOrMeta+z');
    await expect(secondRow).toBeVisible();
    await expect(thirdRow).toBeVisible();
    await expect(pill).toBeHidden();
  });
});

test('in a thread, Mod+Z reopens it unless the composer has draft history', async ({ page }) => {
  const { first } = await openOverview(page);
  await overviewRow(page, first.rootId).locator('[data-thread-root-id]').click();
  await expect.poll(() => new URL(page.url()).searchParams.get('threadId')).toBe(first.rootId);
  const banner = page.locator('[data-thread-context-banner]');
  const resolve = banner.getByRole('button', { name: 'Resolve', exact: true });
  const resolved = banner.getByRole('button', { name: 'Resolved', exact: true });
  const threadFooter = footer(page, 'thread');
  const composer = threadFooter.getByRole('textbox');
  const pill = undoPill(page);
  const notice = resolvedNotice(pill, first.rootBody);

  await expect(resolve).toBeEnabled();
  await composer.click();
  await expect(composer).toBeFocused();
  await expect.poll(() => composerText(composer)).toBe('');
  await prepareScreenshot(page);
  await page.keyboard.press('ControlOrMeta+Shift+Enter');
  await expect(resolved).toBeEnabled();
  await expect(notice).toBeVisible();
  await expectPillAboveComposer(pill, threadFooter);
  await screenshot(page, 'in-thread-desktop', notice);

  await expect(composer).toBeFocused();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(resolve).toBeEnabled();
  await expect(pill).toBeHidden();

  // Resolve again, then delete the entire draft without changing focus. The empty composer
  // now has Slate history, unlike the empty composer that just let Mod+Z reopen the thread.
  await page.keyboard.press('ControlOrMeta+Shift+Enter');
  await expect(resolved).toBeEnabled();
  await expect(notice).toBeVisible();
  await page.keyboard.type('x');
  await expect.poll(() => composerText(composer)).toBe('x');
  await page.keyboard.press('Backspace');
  await expect.poll(() => composerText(composer)).toBe('');
  await expect(composer).toBeFocused();

  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => composerText(composer)).toBe('x');
  await expect(resolved).toBeEnabled();
  await expect(notice).toBeVisible();
});

test.describe('phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('offers Undo after resolving from the card menu', async ({ page }) => {
    const { first } = await openOverview(page);
    const row = overviewRow(page, first.rootId);
    const menu = page.getByRole('menu', { name: 'Thread options' });
    const pill = undoPill(page);
    await prepareScreenshot(page);
    await row.locator('[data-compact-thread-more="true"]').tap();
    await menu.getByRole('menuitem', { name: 'Resolve', exact: true }).tap();
    // The menu ignores Escape while the resolve write is in flight.
    await expect(menu.getByRole('menuitem', { name: 'Reopen thread', exact: true })).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(row).toBeHidden();
    await expect(resolvedNotice(pill, first.rootBody)).toBeVisible();
    await expect(pill).toBeInViewport({ ratio: 1 });
    await screenshot(page, 'overview-phone');
    await undoButton(pill).tap();
    await expect(row).toBeVisible();
    await expect(pill).toBeHidden();
  });
});
