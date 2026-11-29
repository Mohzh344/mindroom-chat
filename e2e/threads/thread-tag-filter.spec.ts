import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { getHomeserver, getPrimaryCredentials, hasPrimaryCredentials } from '../env';
import { loginWithPassword } from '../helpers/auth';
import { COMPACT_VIEW, expectCompactCardCount } from '../helpers/compactCards';
import {
  createPrivateRoom,
  joinRoom,
  loginToMatrix,
  matrixFetch,
  registerAgentAccount,
  sendRoomMessage,
  sendStateEvent,
  type MatrixSession,
} from '../helpers/matrix';
import { closeFilterPopover, openFilterFacet } from '../helpers/threadOverview';
import { launchWebKit, WEBKIT_EXECUTABLE } from '../helpers/webkit';
import { CHROMIUM_WITH_SCROLLBARS } from '../helpers/disposableAccounts';

// The Tags facet in a room with 32 threads and 8 tags lists them most used first with their
// counts. Its search narrows them; two tags chosen by keyboard keep the threads that carry both.
// Chips name the chosen tags, the choice survives a reload, Clear brings every thread back,
// and a tag excluded through search shows checked and marked. On touch, the shared Filters
// popover fits with either facet open and closes on a second tap without a lingering hover tint.
// Classic scrollbars are shown, in Chromium and, when PLAYWRIGHT_WEBKIT_EXECUTABLE names
// Playwright's WebKit, in WebKit.
// Set L28_SHOTS=<directory> to save the L28 screenshots (Chromium only).
const SHOTS = process.env.L28_SHOTS;
const DESKTOP = { width: 1280, height: 800 };
const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };

test.use({
  viewport: DESKTOP,
  launchOptions: CHROMIUM_WITH_SCROLLBARS,
});

const TOPICS = [
  'Fix the login timeout on slow networks',
  'Profile the search API under load',
  'Redesign the settings page header',
  'Dark mode contrast on the composer',
  'Flaky upload test on the build server',
  'Write the backup and restore guide',
  'Crash when a room has no name',
  'Keyboard shortcuts for thread navigation',
  'Typo in the welcome email',
  'Rate limits for the export endpoint',
  'Update the API reference',
  'Compare vector stores for memory',
  'Duplicate notifications after reconnect',
  'Move the staging database to faster disks',
  'Broken link in the onboarding checklist',
  'Retry policy for webhook delivery',
  'New empty state illustrations',
  'Pagination for the members list',
  'Session expires during long uploads',
  'Sidebar collapses on narrow windows',
  'Translate the release notes',
  'Rotate the deploy keys',
  'Wrong time zone in scheduled tasks',
  'Icon set for the canvas toolbar',
  'Memory leak in the sync worker',
  'Document the plugin manifest fields',
  'Search highlights miss accented words',
  'Avatar upload fails above 5 MB',
  'Cache headers for static assets',
  'Disk alerts for the worker nodes',
  'Release checklist for the next version',
  'Interview notes on team workflows',
];

/** The tags of thread `index`: 62 tags over 32 threads, each tag on a different share of them. */
const tagsOf = (index: number): string[] =>
  [
    index % 2 === 0 && 'bug',
    index % 3 === 0 && 'urgent',
    index % 4 === 1 && 'backend',
    index % 4 === 3 && 'frontend',
    index % 5 === 0 && 'docs',
    index % 7 === 2 && 'design',
    index % 8 === 5 && 'infra',
    [1, 11, 31].includes(index) && 'research',
  ].filter((tag): tag is string => typeof tag === 'string');

/** The tags most used first (backend and frontend tie and go by name), with their counts. */
const TAG_COUNTS: Array<[string, number]> = [
  ['bug', 16],
  ['urgent', 11],
  ['backend', 8],
  ['frontend', 8],
  ['docs', 7],
  ['design', 5],
  ['infra', 4],
  ['research', 3],
];

const threadRelation = (rootId: string) => ({
  rel_type: 'm.thread',
  event_id: rootId,
  is_falling_back: true,
  'm.in_reply_to': { event_id: rootId },
});

/** A room with an agent and the 32 tagged threads, each a question of mine and the agent's reply. */
const seedRoom = async (homeserver: string, me: MatrixSession): Promise<string> => {
  const roomId = await createPrivateRoom(homeserver, me.accessToken, {
    name: 'Release planning',
    topic: 'Thirty-two threads and eight tags',
  });
  const agent = await registerAgentAccount(homeserver, 'helper');
  await matrixFetch(homeserver, `/rooms/${encodeURIComponent(roomId)}/invite`, {
    method: 'POST',
    accessToken: me.accessToken,
    body: JSON.stringify({ user_id: agent.userId }),
  });
  await joinRoom(homeserver, agent.accessToken, roomId);
  for (const [index, topic] of TOPICS.entries()) {
    // eslint-disable-next-line no-await-in-loop
    const rootId = await sendRoomMessage(homeserver, me.accessToken, roomId, {
      msgtype: 'm.text',
      body: topic,
    });
    // eslint-disable-next-line no-await-in-loop
    await sendRoomMessage(homeserver, agent.accessToken, roomId, {
      msgtype: 'm.text',
      body: `Looking into it: ${topic.toLowerCase()}.`,
      'm.relates_to': threadRelation(rootId),
    });
    // eslint-disable-next-line no-await-in-loop
    await Promise.all(
      tagsOf(index).map((tag) =>
        sendStateEvent(
          homeserver,
          me.accessToken,
          roomId,
          'com.mindroom.thread.tags',
          JSON.stringify([rootId, tag]),
          { set_by: me.userId, set_at: new Date().toISOString() }
        )
      )
    );
  }
  return roomId;
};

const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
};

/** The titles of the threads whose index passes `keep`. */
const topicsWhere = (keep: (index: number) => boolean) =>
  TOPICS.filter((_topic, index) => keep(index));

const expectCards = async (cards: Locator, topics: string[]) => {
  await expect(cards).toHaveCount(topics.length);
  for (const topic of topics) {
    // eslint-disable-next-line no-await-in-loop
    await expect(cards.filter({ hasText: topic })).toHaveCount(1);
  }
};

/** The seeded room's thread cards and the Tags facet on `page`. */
const tagFilterOf = (page: Page) => {
  const toolbar = page.locator('[data-room-thread-overview]');
  const popover = toolbar.locator('[data-filters-popover]');
  const panel = popover.locator('[data-tag-filter-panel]');
  const option = (tag: string) => panel.locator(`[data-tag-option="${tag}"]`);
  return {
    cards: page.locator('[data-compact-room-view] [data-thread-root-id]'),
    toolbar,
    button: toolbar.locator('[data-filters-button]'),
    popover,
    panel,
    search: panel.locator('[data-tag-filter-search]'),
    options: panel.locator('[data-tag-option]'),
    option,
    box: (tag: string) => option(tag).locator('input[type="checkbox"]'),
  };
};

/** A button's fill. */
const fill = (button: Locator) =>
  button.evaluate((element) => getComputedStyle(element).backgroundColor);

/** Everything the Tags facet does, on a signed-in page that shows the seeded room. */
const checkTagFilter = async (page: Page, engine: string) => {
  const { cards, toolbar, button, popover, search, options, option, box } = tagFilterOf(page);
  const urgentChip = toolbar.getByRole('button', {
    name: 'Remove filter: Tag: urgent',
    exact: true,
  });
  // More cards than the list mounts: its count says how many it has.
  const view = page.locator(COMPACT_VIEW);
  await expectCompactCardCount(view, TOPICS.length, { timeout: 120_000 });

  await expect(button).toHaveAccessibleName('Filters');
  if (engine === 'chromium') {
    await page.mouse.move(1, 1);
    await shot(page, 'L28-thread-tags-closed');
  }

  await openFilterFacet(toolbar, 'Tags');
  const tagsTab = popover.getByRole('tab', { name: /^Tags(?: \(\d+\))?$/ });
  await expect(tagsTab).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(search).toBeFocused();
  await expect(options).toHaveCount(TAG_COUNTS.length);
  expect(
    await options.evaluateAll((rows) => rows.map((row) => row.getAttribute('data-tag-option')))
  ).toEqual(TAG_COUNTS.map(([tag]) => tag));
  for (const [tag, count] of TAG_COUNTS) {
    // eslint-disable-next-line no-await-in-loop
    await expect(option(tag)).toHaveText(`${tag}${count}`);
  }

  // Search, then choose with the keyboard: Space checks one tag, Enter the other.
  await search.fill('ur');
  await expect(options).toHaveCount(1);
  await page.keyboard.press('ArrowDown');
  await expect(box('urgent')).toBeFocused();
  await page.keyboard.press('Space');
  await expect(box('urgent')).toBeChecked();
  await expect(urgentChip).toBeVisible();
  await expectCards(
    cards,
    topicsWhere((index) => index % 3 === 0)
  );
  await search.fill('BU');
  await expect(options).toHaveCount(1);
  await page.keyboard.press('ArrowDown');
  await expect(box('bug')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(box('bug')).toBeChecked();
  await expect(tagsTab).toHaveAccessibleName('Tags (2)');
  await expect(button).toHaveAccessibleName('Filters (2)');
  // The threads that carry both tags.
  const both = topicsWhere((index) => index % 6 === 0);
  await expectCards(cards, both);
  await expect(toolbar.locator('[data-thread-count]')).toHaveText(String(both.length));

  // Up from the search wraps to the last row; Escape empties the search before it closes.
  await search.focus();
  await page.keyboard.press('Escape');
  await expect(search).toHaveValue('');
  await expect(options).toHaveCount(TAG_COUNTS.length);
  await page.keyboard.press('ArrowUp');
  await expect(box('research')).toBeFocused();
  if (engine === 'chromium') {
    await search.focus();
    await shot(page, 'L28-thread-tags-open');
  }
  await closeFilterPopover(toolbar);

  // The choice is stored with the room's other filters.
  await page.reload();
  await expectCards(cards, both);
  await expect(button).toHaveAccessibleName('Filters (2)');

  // With the mouse: unchecking one tag leaves the other chip.
  await openFilterFacet(toolbar, 'Tags');
  await option('bug').click();
  await expect(box('bug')).not.toBeChecked();
  await expect(urgentChip).toBeVisible();
  await expect(cards).toHaveCount(11);

  // Shared Clear brings every thread back and returns focus to the selected tab.
  const clear = popover.getByRole('button', { name: 'Clear facet filters' });
  await clear.click();
  await expect(button).toHaveAccessibleName('Filters');
  await expectCompactCardCount(view, TOPICS.length);
  await expect(clear).toHaveCount(0);
  await expect(tagsTab).toBeFocused();
  // A second press on the trigger closes the shared popover.
  await button.click();
  await expect(popover).toHaveCount(0);

  // A tag excluded in the thread search shows checked and marked; unchecking it drops that filter.
  await toolbar.locator('[data-search-toggle]').click();
  await toolbar.locator('[data-search-input]').fill('-tag:docs');
  const excludedDocsChip = toolbar.getByRole('button', {
    name: 'Remove filter: Excluded tag: docs',
    exact: true,
  });
  await expect(excludedDocsChip).toBeVisible();
  await expectCompactCardCount(view, TOPICS.length - 7);
  await openFilterFacet(toolbar, 'Tags');
  await expect(box('docs')).toBeChecked();
  await expect(option('docs')).toContainText('Excluded');
  await expect(option('bug')).not.toContainText('Excluded');
  await option('docs').click();
  await expectCompactCardCount(view, TOPICS.length);
  await expect(excludedDocsChip).toHaveCount(0);
  await closeFilterPopover(toolbar);
};

/** The shared popover stays within the phone screen, and tapping two tags filters the threads. */
const checkPhone = async (
  browser: Browser,
  baseURL: string | undefined,
  homeserver: string,
  credentials: { username: string; password: string },
  roomId: string,
  engine: string
) => {
  const context = await browser.newContext({ ...PHONE, baseURL });
  try {
    const page = await context.newPage();
    await loginWithPassword(page, { homeserver, ...credentials });
    await page.goto(`/home/${encodeURIComponent(roomId)}`);
    const { cards, button, popover, option } = tagFilterOf(page);
    await expectCompactCardCount(page.locator(COMPACT_VIEW), TOPICS.length, { timeout: 120_000 });
    const rest = await fill(button);
    await button.tap();
    await expect(popover).toBeVisible();
    await button.tap();
    await expect(popover).toHaveCount(0);
    await expect
      .configure({ soft: true })
      .poll(() => fill(button), { message: `${engine}: no lingering hover tint` })
      .toBe(rest);

    await button.tap();
    for (const name of ['People', 'Tags']) {
      const tab = popover.getByRole('tab', { name, exact: true });
      // eslint-disable-next-line no-await-in-loop
      await tab.tap();
      // eslint-disable-next-line no-await-in-loop
      await expect(tab).toHaveAttribute('aria-selected', 'true');
      // eslint-disable-next-line no-await-in-loop
      const bounds = await popover.boundingBox();
      expect(bounds, `${engine} ${name} popover`).not.toBeNull();
      expect(bounds!.x, `${engine} ${name} popover start`).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width, `${engine} ${name} popover end`).toBeLessThanOrEqual(
        PHONE.viewport.width
      );
    }
    await option('bug').tap();
    await option('urgent').tap();
    await expect(button).toHaveAccessibleName('Filters (2)');
    await expectCards(
      cards,
      topicsWhere((index) => index % 6 === 0)
    );
    if (engine === 'chromium') await shot(page, 'L28-thread-tags-phone');
    await button.tap();
    await expect(popover).toHaveCount(0);
  } finally {
    await context.close();
  }
};

test.describe('thread Tags filter', () => {
  test.skip(!hasPrimaryCredentials(), 'Requires a Matrix test account');

  test('searches, keeps the threads with every chosen tag, clears, and fits a phone (Chromium)', async ({
    page,
    browser,
    baseURL,
  }) => {
    // 32 threads with 62 tags, two sign-ins, a reload and a loaded machine.
    test.setTimeout(360_000);
    const homeserver = getHomeserver();
    const credentials = getPrimaryCredentials();
    const me = await loginToMatrix(homeserver, credentials.username, credentials.password);
    const roomId = await seedRoom(homeserver, me);
    await loginWithPassword(page, { homeserver, ...credentials });
    await page.goto(`/home/${encodeURIComponent(roomId)}`);
    await checkTagFilter(page, 'chromium');
    await checkPhone(browser, baseURL, homeserver, credentials, roomId, 'chromium');
  });

  test('searches, keeps the threads with every chosen tag, clears, and fits a phone (WebKit)', async ({
    baseURL,
  }) => {
    test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
    test.setTimeout(360_000);
    const homeserver = getHomeserver();
    const credentials = getPrimaryCredentials();
    const me = await loginToMatrix(homeserver, credentials.username, credentials.password);
    const roomId = await seedRoom(homeserver, me);
    // The runner adds the file's launch options, whose Chromium flag WebKit refuses.
    const browser = await launchWebKit();
    try {
      const context = await browser.newContext({ viewport: DESKTOP, baseURL });
      const page = await context.newPage();
      await loginWithPassword(page, { homeserver, ...credentials });
      await page.goto(`/home/${encodeURIComponent(roomId)}`);
      await checkTagFilter(page, 'webkit');
      await checkPhone(browser, baseURL, homeserver, credentials, roomId, 'webkit');
    } finally {
      await browser.close();
    }
  });
});
