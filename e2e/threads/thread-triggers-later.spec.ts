import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  createDefaultThreadFilterState,
  createThreadFixture,
  joinRoom,
  registerAgentAccount,
  seedRoomOverviewState,
  sendRoomMessage,
} from '../helpers/matrix';

const API = 'http://127.0.0.1:29597';
const before = process.env.TRIGGER_LATER_BEFORE === '1';
const phase = before ? 'before' : 'after';
// Keep the mocked deployment config in use when navigating from sign-in into the room.
test.use({ serviceWorkers: 'block' });
const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type',
  'Access-Control-Allow-Methods': 'GET, PATCH, POST, OPTIONS',
};

for (const theme of ['light', 'dark']) {
  test(`an active trigger waits in Later and can be disabled from its thread (${theme})`, async ({
    page,
  }, info) => {
    test.skip(!(await disposableHomeserverIsUp()), 'Requires disposable Tuwunel');
    test.setTimeout(150_000);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize({ width: 1280, height: 800 });
    const run = randomUUID().slice(0, 8);
    const viewer = await registerDisposableUser(`trigger_reader_${run}`, 'fixture-reader-password');
    const agent = await registerAgentAccount(HOMESERVER, 'helper');
    const { roomId, rootId } = await createThreadFixture(HOMESERVER, viewer.accessToken, {
      name: 'Release desk',
      rootBody: 'Follow the documentation project',
      replyBody: 'Use this thread to collect notable releases.',
      invite: [agent.userId],
    });
    await joinRoom(HOMESERVER, agent.accessToken, roomId);
    await page.route('**/config.json', async (route) => {
      const response = await route.fetch();
      const config = (await response.json()) as Record<string, Record<string, unknown>>;
      await route.fulfill({
        response,
        json: {
          ...config,
          homeserverList: [HOMESERVER],
          defaultHomeserver: 0,
          mindroom: { ...config.mindroom, computers: { apiUrl: API } },
        },
      });
    });
    await page.route(`${API}/api/client-sessions`, (route) =>
      route.fulfill({
        headers,
        json: {
          session_token: 'fixture-trigger-session',
          user_id: viewer.userId,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
        },
      })
    );
    const description = 'Watch for new release notes';
    const triggerId = 'release-notes';
    const triggersUrl = `${API}/api/rooms/${encodeURIComponent(roomId)}/triggers`;
    let enabled = true;
    const triggerUrl = `${triggersUrl}/${triggerId}`;
    await page.route(
      (url) => url.href === triggersUrl || url.href === triggerUrl,
      (route) => {
        const method = route.request().method();
        if (method === 'OPTIONS') return route.fulfill({ headers, status: 204 });
        if (method === 'PATCH') {
          expect(route.request().url()).toBe(triggerUrl);
          expect(route.request().postDataJSON()).toEqual({ enabled: false });
          enabled = false;
          return route.fulfill({ headers, status: 204 });
        }
        expect(method).toBe('GET');
        return route.fulfill({
          headers,
          json: {
            triggers: [
              {
                trigger_id: triggerId,
                kind: 'room_message',
                relation: 'target',
                description,
                target_room_id: roomId,
                target_thread_id: rootId,
                thread_mode: 'thread',
                enabled,
                owner_user_id: viewer.userId,
                can_manage: true,
              },
            ],
          },
        });
      }
    );
    await loginWithPassword(page, { homeserver: HOMESERVER, ...viewer });
    await seedRoomOverviewState({
      page,
      roomId,
      userId: viewer.userId,
      viewMode: 'compact',
      filterState: createDefaultThreadFilterState(),
    });
    await page.evaluate(
      ({ userId, themeId }) => {
        localStorage.setItem(
          `compactRoomSections:${userId}`,
          JSON.stringify({ on: true, folded: [] })
        );
        const settings = JSON.parse(localStorage.getItem('settings') ?? '{}') as Record<
          string,
          unknown
        >;
        localStorage.setItem(
          'settings',
          JSON.stringify({ ...settings, useSystemTheme: false, themeId })
        );
      },
      { userId: viewer.userId, themeId: `${theme}-theme` }
    );
    await page.goto(`/home/${encodeURIComponent(roomId)}/`);
    await page.addStyleTag({ content: '[data-thread-root-id] { transition: none !important; }' });
    const card = page.locator(`[data-compact-room-view] [data-thread-root-id="${rootId}"]`);
    const section = (id: string) => page.locator(`[data-compact-section="${id}"]`);
    const banner = page.locator('[data-thread-context-banner]');
    const chip = banner.getByRole('button', { name: /Open room triggers/ });
    const back = banner.getByRole('button', { name: 'Back', exact: true });
    await expect(card).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('html')).toHaveClass(new RegExp(`${theme}-theme`));
    // The fixture room has only one thread, so its sole section identifies the card's bucket.
    if (!before) {
      await expect(section('later')).toBeVisible();
      await expect(card.locator('[data-thread-triggers]')).toHaveText(description);
      await expect(card).toHaveAttribute('data-thread-later-resting', 'true');
      const restingBackground = await card.evaluate(
        (node) => getComputedStyle(node).backgroundColor
      );
      await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
        msgtype: 'm.text',
        body: 'The documentation just shipped a new release.',
        'm.relates_to': {
          rel_type: 'm.thread',
          event_id: rootId,
          is_falling_back: true,
          'm.in_reply_to': { event_id: rootId },
        },
      });
      await expect(section('needsYou')).toBeVisible();
      await expect(card).toHaveAttribute('data-thread-unread', 'true');
      await expect(card).not.toHaveAttribute('data-thread-later-resting');
      await expect(card).not.toHaveCSS('background-color', restingBackground);
      await expect(card).not.toHaveCSS('box-shadow', 'none');
      await expect(card.locator('[data-compact-card-later-badge="trigger"]')).toBeVisible();

      const receipt = page.waitForResponse(
        (response) =>
          response.url().includes('/receipt/') &&
          response.ok() &&
          (response.request().postDataJSON() as { thread_id?: string } | null)?.thread_id === rootId
      );
      await card.click();
      await expect(
        page.getByText('The documentation just shipped a new release.', { exact: true })
      ).toBeVisible();
      await receipt;
      await back.click();
      await expect(section('later')).toBeVisible();
      await expect(card).not.toHaveAttribute('data-thread-unread');
    }
    await card.click();
    await expect(banner).toBeVisible();
    if (!before) {
      await expect(banner).toHaveAttribute('data-banner-later', 'true');
      await expect(chip).toHaveText(description);
    }
    const bannerBackground = await banner.evaluate(
      (node) => getComputedStyle(node).backgroundColor
    );
    await page.screenshot({ path: info.outputPath(`${phase}-thread-banner-${theme}.png`) });

    if (before) await page.getByRole('button', { name: /^Triggers \(/ }).click();
    else await chip.click();
    const dialog = page.getByRole('dialog', { name: 'Triggers' });
    const row = dialog.locator(`[data-trigger-id="${triggerId}"]`);
    await expect(row).toBeVisible();
    if (!before) {
      await expect(row).toHaveAttribute('data-highlighted', 'true');
      await expect(row).toBeFocused();
    }
    await page.screenshot({ path: info.outputPath(`${phase}-trigger-dialog-${theme}.png`) });
    if (before) return;

    await page.keyboard.press('Escape');
    await expect(chip).toBeFocused();
    await chip.click();
    await row.getByRole('button', { name: 'Disable', exact: true }).click();
    await expect(row.getByRole('button', { name: 'Enable', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(chip).toHaveCount(0);
    await expect(banner).not.toHaveAttribute('data-banner-later');
    await expect(banner).not.toHaveCSS('background-color', bannerBackground);
    await back.click();
    await expect(section('needsYou')).toBeVisible();
    await expect(card.locator('[data-thread-triggers]')).toHaveCount(0);
  });
}
