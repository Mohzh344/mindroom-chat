import { expect, test, type Locator } from '@playwright/test';
import { getHomeserver, getPrimaryCredentials, hasPrimaryCredentials } from '../env';
import { activeAccountButtonNamePattern, loginWithPassword } from '../helpers/auth';
import { createPrivateSpace, loginToMatrix, matrixFetch } from '../helpers/matrix';

test.skip(!hasPrimaryCredentials(), 'Local Matrix credentials required');

test('section icons reopen navigation; All Threads and account actions leave it collapsed', async ({
  page,
}) => {
  const homeserver = getHomeserver();
  const credentials = getPrimaryCredentials();
  const session = await loginToMatrix(homeserver, credentials.username, credentials.password);
  const settingsPath = `/user/${encodeURIComponent(
    session.userId
  )}/account_data/io.mindroom.settings`;
  const settingsResponse = await page.request.get(
    `${homeserver}/_matrix/client/v3${settingsPath}`,
    {
      headers: { Authorization: `Bearer ${session.accessToken}` },
    }
  );
  let settings: Record<string, unknown> = {};
  if (settingsResponse.status() === 404) {
    expect(await settingsResponse.json()).toMatchObject({ errcode: 'M_NOT_FOUND' });
  } else {
    expect(settingsResponse.ok()).toBe(true);
    settings = await settingsResponse.json();
  }
  const spaceId = await createPrivateSpace(homeserver, session.accessToken, {
    name: `Sidebar selection ${Date.now()}`,
    topic: 'Navigation expansion regression',
  });

  try {
    await page.route('**/config.json', async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      await route.fulfill({
        response,
        json: {
          ...config,
          sidebar: { ...config.sidebar, showThreads: true, showExploreCommunity: true },
        },
      });
    });
    // The rail's Threads and Explore Community buttons, which this spec selects, are off until
    // the account turns them on.
    await matrixFetch(homeserver, settingsPath, {
      method: 'PUT',
      accessToken: session.accessToken,
      body: JSON.stringify({
        ...settings,
        showThreadsInSidebar: true,
        showExploreInSidebar: true,
        showCreateSpaceInSidebar: true,
      }),
    });
    await loginWithPassword(page, { homeserver, ...credentials });
    const collapse = page.getByRole('button', { name: 'Collapse navigation panel', exact: true });
    const expand = page.getByRole('button', { name: 'Expand navigation panel', exact: true });
    const spaceButton = page.locator('button[data-id="' + spaceId + '"]');
    const rail = page.getByRole('navigation', { name: 'Main', exact: true });
    const activeAccount = rail.getByRole('button', { name: activeAccountButtonNamePattern });
    const activity = rail.getByRole('button', { name: /^Activity(?:,|$)/ });
    const storageKey = `mindroom.pageNav.desktopCollapsed:${session.userId}`;
    const savedCollapse = () => page.evaluate((key) => localStorage.getItem(key), storageKey);
    const selectTab = async (button: Locator, label: string, keyboard = false) => {
      await button.hover();
      await expect(page.getByRole('tooltip')).toHaveText(label);
      if (keyboard) {
        await button.focus();
        await button.press('Enter');
      } else {
        await button.click();
      }
    };

    for (const width of [1280, 800]) {
      await page.setViewportSize({ width, height: 800 });
      for (const label of ['Home', 'Direct Messages']) {
        const button = rail.getByRole('button', { name: label, exact: true });
        await collapse.click();
        await expect(expand).toBeVisible();
        await selectTab(button, label, width === 800);
        await expect(collapse).toBeVisible();
        await expect.poll(savedCollapse).toBe('false');

        // Reselecting the active section must work even when its URL is unchanged.
        const activeUrl = page.url();
        await collapse.click();
        await selectTab(button, label);
        await expect(collapse).toBeVisible();
        await expect(page).toHaveURL(activeUrl);
      }

      await collapse.click();
      await selectTab(rail.getByRole('button', { name: /^Threads(?:,|$)/ }), 'Threads', width === 800);
      await expect(page).toHaveURL(/\/threads\/$/);
      await expect(page.getByRole('main').locator('[data-space-threads-list]')).toBeVisible();
      await expect(page.getByTestId('resizable-page-nav')).toHaveCount(0);
      await expect(expand).toBeVisible();
      await expect.poll(savedCollapse).toBe('true');

      const beforeSuppressedClick = page.url();
      await spaceButton.evaluate((button) => {
        button.addEventListener('click', (event) => event.preventDefault(), {
          capture: true,
          once: true,
        });
      });
      await spaceButton.click();
      await expect(expand).toBeVisible();
      await expect(page).toHaveURL(beforeSuppressedClick);
      await spaceButton.click();
      await expect(collapse).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`/${encodeURIComponent(spaceId)}/lobby$`));

      await collapse.click();
      await selectTab(
        rail.getByRole('button', { name: 'Explore Community', exact: true }),
        'Explore Community'
      );
      await expect(collapse).toBeVisible();
      await expect(page.getByRole('link', { name: 'Featured', exact: true })).toBeVisible();

      await collapse.click();
      await expect(page.getByRole('link', { name: 'Featured', exact: true })).toHaveCount(0);
      await activeAccount.click();
      await expect.poll(savedCollapse).toBe('true');
      await page.keyboard.press('Escape');
      await expect(expand).toBeVisible();

      // The bell leaves navigation collapsed until its popover opens the Activity page.
      await selectTab(activity, 'Activity');
      const popover = page.getByRole('dialog', { name: 'Activity' });
      await expect(popover).toBeVisible();
      await expect.poll(savedCollapse).toBe('true');
      await popover.getByRole('button', { name: 'Open as page', exact: true }).click();
      await expect(page).toHaveURL(/\/activity\/$/);
      await expect(collapse).toBeVisible();
      await expect.poll(savedCollapse).toBe('false');
    }
  } finally {
    try {
      await matrixFetch(homeserver, settingsPath, {
        method: 'PUT',
        accessToken: session.accessToken,
        body: JSON.stringify(settings),
      });
    } finally {
      await matrixFetch(homeserver, `/rooms/${encodeURIComponent(spaceId)}/leave`, {
        method: 'POST',
        accessToken: session.accessToken,
        body: '{}',
      });
    }
  }
});
