import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  CHROMIUM_WITH_SCROLLBARS,
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
  type DisposableUser,
} from '../helpers/disposableAccounts';
import {
  addRoomToSpace,
  createPrivateRoom,
  createPrivateSpace,
  createThreadFixture,
  joinRoom,
  sendRoomMessage,
  sendThreadInRoom,
  setAccountData,
} from '../helpers/matrix';
import {
  closeFilterPopover,
  filterFacetTab,
  openFilterFacet,
  openFilters,
  saveCurrentThreadFilter,
} from '../helpers/threadOverview';

const PASSWORD = 'all-threads-e2e-password';
const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const SPACE = 'Paper Workshop';
const SKETCH_ROOM = 'Sketch Pad';
const CUTTING_ROOM = 'Cutting Table';
const SKETCH = 'Draw lantern patterns';
const CUTTING = 'Cut folded paper stars';
const UNSPACED = 'Sort envelope samples';
const HUMAN_DM = 'Swap bookmark templates';
const AGENT_DM = 'Choose a paper size';
const TITLES = [SKETCH, CUTTING, UNSPACED, HUMAN_DM, AGENT_DM];
const SAVED_VIEW = 'Workshop this month';
const RENAMED_VIEW = 'Monthly workshop review';
const DAY_MS = 24 * 60 * 60 * 1000;

const overview = (page: Page) => page.getByRole('main').locator('[data-room-thread-overview]');
const list = (page: Page) => page.getByRole('main').locator('[data-space-threads-list]');
const filtersPopover = (page: Page) => overview(page).locator('[data-filters-popover]');
const chips = (page: Page) => filtersPopover(page).locator('[data-active-filter-chips]');
const filtersButton = (page: Page) => overview(page).locator('[data-filters-button]');
const removeChip = (page: Page, label: string) =>
  chips(page).getByRole('button', { name: `Remove filter: ${label}`, exact: true });
const chipLabel = (page: Page, name: string) =>
  chips(page).getByRole('button', { name, exact: true });
const noMatches = (page: Page) =>
  overview(page).getByText('No threads match current filters.', { exact: true });
const expectThreads = async (page: Page, titles: readonly string[]) => {
  for (const title of TITLES) {
    const thread = list(page).getByText(title, { exact: true });
    if (titles.includes(title)) await expect(thread).toBeVisible({ timeout: 20_000 });
    else await expect(thread).toBeHidden();
  }
};

const openScope = async (page: Page) => {
  const popover = await openFilterFacet(overview(page), 'Rooms');
  const panel = popover.locator('[data-room-filter-panel]');
  await expect(panel).toBeVisible();
  return panel;
};

const openViews = (page: Page) => openFilterFacet(overview(page), 'Saved');
const viewButton = (panel: Locator, name: string) =>
  panel.getByRole('tabpanel').getByRole('button', { name, exact: true });

const applyView = async (page: Page, name: string) => {
  const panel = await openViews(page);
  await viewButton(panel, name).click();
  await expect(panel).toBeHidden();
};

const timeControl = (page: Page) => overview(page).locator('[data-time-filter-button]');

const chooseTime = async (page: Page, name: string) => {
  await timeControl(page).click();
  const popover = overview(page).locator('[data-time-filter-popover]');
  await popover.getByRole('button', { name, exact: true }).click();
  await expect(popover).toHaveCount(0);
};

test.use({ viewport: { width: 1440, height: 900 }, launchOptions: CHROMIUM_WITH_SCROLLBARS });

let person: DisposableUser;
let cuttingRoomId: string;
let agentDmId: string;

test.beforeAll(async () => {
  test.skip(!(await disposableHomeserverIsUp()), 'Disposable Matrix homeserver is not running');
  person = await registerDisposableUser(`home_threads_${RUN}`, PASSWORD);
  const peer = await registerDisposableUser(`home_threads_peer_${RUN}`, PASSWORD);
  const agent = await registerDisposableUser(`mindroom_paper_${RUN}`, PASSWORD);
  const token = person.accessToken;

  const spaceId = await createPrivateSpace(HOMESERVER, token, { name: SPACE });
  const subspaceId = await createPrivateSpace(HOMESERVER, token, { name: 'Pattern Studio' });
  const sketch = await createThreadFixture(HOMESERVER, token, {
    name: SKETCH_ROOM,
    rootBody: SKETCH,
    replyBody: 'Use the round stencil.',
  });
  const cutting = await createThreadFixture(HOMESERVER, token, {
    name: CUTTING_ROOM,
    rootBody: CUTTING,
    replyBody: 'Try the six-point fold.',
  });
  cuttingRoomId = cutting.roomId;
  await addRoomToSpace(HOMESERVER, token, spaceId, subspaceId);
  await addRoomToSpace(HOMESERVER, token, subspaceId, sketch.roomId);
  await addRoomToSpace(HOMESERVER, token, spaceId, cutting.roomId);
  await createThreadFixture(HOMESERVER, token, {
    name: 'Mail Bench',
    rootBody: UNSPACED,
    replyBody: 'The square samples are ready.',
  });

  const dmId = await createPrivateRoom(HOMESERVER, token, {
    name: 'Paper Pal',
    isDirect: true,
    invite: [peer.userId],
  });
  await joinRoom(HOMESERVER, peer.accessToken, dmId);
  await sendThreadInRoom(HOMESERVER, peer.accessToken, dmId, {
    rootBody: HUMAN_DM,
    replyBody: 'I have a striped template to share.',
  });

  agentDmId = await createPrivateRoom(HOMESERVER, token, {
    name: 'Paper Helper',
    isDirect: true,
    invite: [agent.userId],
  });
  await joinRoom(HOMESERVER, agent.accessToken, agentDmId);
  await setAccountData(HOMESERVER, token, person.userId, 'm.direct', {
    [peer.userId]: [dmId],
    [agent.userId]: [agentDmId],
  });
  const rootId = await sendRoomMessage(HOMESERVER, token, agentDmId, {
    msgtype: 'm.text',
    body: AGENT_DM,
  });
  await sendRoomMessage(HOMESERVER, agent.accessToken, agentDmId, {
    msgtype: 'm.text',
    body: 'Which sheet size should I use?',
    'm.relates_to': { rel_type: 'm.thread', event_id: rootId, is_falling_back: true },
    'io.mindroom.interactive': {
      creator_agent: 'paper',
      question_text: 'Which sheet size should I use?',
      options: { '📄': 'Letter', '✉️': 'A4', '1': 'Letter', '2': 'A4' },
      source_event_id: rootId,
    },
  });
});

test.beforeEach(async ({ page }) => {
  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: person.username,
    password: person.password,
  });
});

test('Home opens Welcome and links to the full-width All Threads view', async ({
  page,
}, testInfo) => {
  await page.goto('/home/');
  const homeNav = page.getByRole('navigation', { name: 'Home', exact: true });
  const searchField = homeNav.getByRole('button', { name: 'Find anything', exact: true });
  const allThreads = homeNav.getByRole('link', { name: 'All threads', exact: true });
  await expect(searchField).toBeVisible();
  await expect(allThreads).toHaveAttribute('href', '/threads/');
  await expect(allThreads).not.toHaveAttribute('aria-current', 'page');
  const welcome = page.getByRole('main').getByRole('heading', { level: 1 });
  await expect(welcome).toBeVisible();
  await expect(list(page)).toHaveCount(0);
  const searchBox = (await searchField.boundingBox())!;
  const allThreadsBox = (await allThreads.boundingBox())!;
  expect(allThreadsBox.y - (searchBox.y + searchBox.height)).toBeGreaterThanOrEqual(6);
  const homeNavBox = (await homeNav.boundingBox())!;
  await allThreads.click();
  await expect(page).toHaveURL(/\/threads\/$/);
  await expectThreads(page, TITLES);
  await expect(page.getByRole('button', { name: 'Views', exact: true })).toHaveCount(0);
  await expect(homeNav).toBeHidden();
  await expect(page.getByRole('navigation', { name: 'Threads', exact: true })).toBeHidden();
  expect((await list(page).boundingBox())!.x).toBeLessThan(homeNavBox.x + homeNavBox.width);
  const roomBadges = list(page).locator('[data-space-thread-room-badge]');
  await expect(roomBadges.getByText('DM · Paper Pal', { exact: true })).toBeVisible();
  await expect(roomBadges.getByText('Agent · Paper Helper', { exact: true })).toBeVisible();
  if (process.env.CAPTURE_SHOTS === '1') {
    await page.screenshot({ path: testInfo.outputPath('all-threads.png') });
  }

  await list(page).getByText(SKETCH, { exact: true }).click();
  const banner = page.locator('[data-thread-context-banner="true"]');
  await expect(banner).toBeVisible({ timeout: 20_000 });
  await banner.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page).toHaveURL(/\/threads\/$/);
  await expectThreads(page, TITLES);

  const home = page.getByRole('button', { name: 'Home', exact: true });
  await home.click();
  await expect(page).toHaveURL(/\/home\/$/);
  await expect(welcome).toBeVisible();

  // A recent thread on Welcome returns to its room, not to the Home index.
  const recent = page.getByRole('region', { name: 'Recent threads' });
  await recent.getByRole('button', { name: new RegExp(`^Open thread: ${UNSPACED}`) }).click();
  await expect(page).toHaveURL(/threadId=/);
  const roomPath = new URL(page.url()).pathname;
  await banner.getByRole('button', { name: 'Back', exact: true }).click();
  expect(roomPath).toMatch(/^\/home\/[^/]+\/?$/);
  await expect(page).toHaveURL(
    (url) => url.pathname.startsWith(roomPath) && !url.searchParams.has('threadId')
  );

  await home.click();
  await expect(page).toHaveURL(/\/home\/$/);
  await expect(welcome).toBeVisible();
  await expect(homeNav).toBeVisible();
  await home.click();
  await expect(homeNav).toBeHidden();
  await expect(welcome).toBeVisible();
  await home.click();
  await expect(homeNav).toBeVisible();
  await expect(page).toHaveURL(/\/home\/$/);
});

test.describe('on phones', () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    reducedMotion: 'reduce',
  });

  test('All threads opens from the drawer and Back works at /threads without a trailing slash', async ({
    page,
  }) => {
    await page.goto('/home/');
    const drawer = page.locator('#phone-nav-drawer');
    await drawer.getByRole('link', { name: 'All threads', exact: true }).tap();
    await expect(page).toHaveURL(/\/threads\/$/);
    await expect(drawer).toBeHidden();

    // The drawer uses the canonical URL; open the same page from a slashless deep link.
    await page.goto('/threads');
    const card = list(page).getByText(SKETCH, { exact: true });
    await card.tap();
    const banner = page.locator('[data-thread-context-banner="true"]');
    await banner.getByRole('button', { name: 'Back', exact: true }).tap();
    await expect(page).toHaveURL(/\/threads$/);
    await expect(card).toBeVisible();

    await page.getByRole('main').getByRole('button', { name: 'Back', exact: true }).tap();
    await expect(page).toHaveURL(/\/home\/$/);
    await expect(drawer).toBeVisible();
    await page.locator('#phone-nav-menu-button').tap();
    await expect(page.getByRole('main').getByRole('heading', { level: 1 })).toBeVisible();
  });
});

test('scope includes a Space subtree, excludes individual rooms, and exposes removable filters', async ({
  page,
}, testInfo) => {
  await page.goto('/threads/');
  await expectThreads(page, TITLES);
  const panel = await openScope(page);
  const includeSpace = panel.getByRole('checkbox', { name: `Include: ${SPACE}`, exact: true });
  await includeSpace.click();
  await expect(includeSpace).toBeChecked();
  await expectThreads(page, [SKETCH, CUTTING]);

  const excludeCutting = panel.getByRole('button', {
    name: `Exclude: ${CUTTING_ROOM}`,
    exact: true,
  });
  await excludeCutting.click();
  await expect(excludeCutting).toHaveAttribute('aria-pressed', 'true');
  await expect(includeSpace).toBeChecked();
  await expectThreads(page, [SKETCH]);
  if (process.env.CAPTURE_SHOTS === '1') {
    await page.screenshot({ path: testInfo.outputPath('all-threads-scope-include-exclude.png') });
  }

  await panel.getByRole('button', { name: `Exclude: ${SKETCH_ROOM}`, exact: true }).click();
  await closeFilterPopover(overview(page));
  await expect(noMatches(page)).toBeVisible();
  await openFilters(overview(page));
  await removeChip(page, 'Rooms (3)').click();
  await expect(chips(page)).toBeHidden();
  await expectThreads(page, TITLES);

  await openScope(page);
  const sketchRoom = panel.getByRole('checkbox', { name: `Include: ${SKETCH_ROOM}`, exact: true });
  await sketchRoom.click();
  await panel.getByRole('checkbox', { name: `Include: ${CUTTING_ROOM}`, exact: true }).click();
  await expectThreads(page, [SKETCH, CUTTING]);
  const popover = await openFilterFacet(overview(page), 'Visibility');
  await expect(removeChip(page, 'Rooms (2)')).toBeVisible();
  await chipLabel(page, 'Rooms (2)').click();
  await expect(filterFacetTab(popover, 'Rooms')).toHaveAttribute('aria-selected', 'true');
  await expect(sketchRoom).toBeChecked();
});

test('cross-room search works with Space, DM, and waiting tokens', async ({ page }) => {
  await page.goto('/threads/');
  await expectThreads(page, TITLES);
  await overview(page).locator('[data-search-toggle]').click();
  const search = overview(page).locator('[data-search-input]');
  await search.fill(`in:"${SPACE}"`);
  await expectThreads(page, [SKETCH, CUTTING]);
  await search.fill('is:dm');
  await expectThreads(page, [HUMAN_DM, AGENT_DM]);
  await search.fill('is:dm from:me');
  await expectThreads(page, [AGENT_DM]);
  await search.fill('is:dm -is:waiting');
  await expectThreads(page, [HUMAN_DM]);
  await search.fill('is:waiting');
  await expectThreads(page, [AGENT_DM]);
  await openFilters(overview(page));
  await filtersPopover(page).getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(search).toHaveValue('');
  await expectThreads(page, TITLES);
});

test('built-in views replace the current filters', async ({ page }) => {
  await page.goto('/threads/');
  await expectThreads(page, TITLES);
  await applyView(page, 'Waiting on me');
  await expectThreads(page, [AGENT_DM]);
  await applyView(page, 'Unread');
  await expectThreads(page, [HUMAN_DM, AGENT_DM]);
  await applyView(page, 'Agents only');
  await expectThreads(page, [AGENT_DM]);
  await applyView(page, 'Humans only');
  await expectThreads(page, [SKETCH, CUTTING, UNSPACED, HUMAN_DM]);
  await applyView(page, 'Everything');
  await expectThreads(page, TITLES);
  const saved = await openViews(page);
  await expect(chips(page)).toHaveCount(0);
  await expect(viewButton(saved, 'Everything')).toHaveAttribute('aria-pressed', 'true');
  await expect(viewButton(saved, 'Unread')).toHaveAttribute('aria-pressed', 'false');
});

test('time filters seeded events and named views persist across devices and reload', async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  // Age the fixture without sleeps or homeserver timestamp overrides.
  await page.clock.setFixedTime(Date.now() + 8 * DAY_MS);
  await page.goto('/threads/');
  await expectThreads(page, TITLES);

  await chooseTime(page, 'Today (24h)');
  await expect(noMatches(page)).toBeVisible();
  await chooseTime(page, 'Any time');
  await expectThreads(page, TITLES);
  await chooseTime(page, 'Last 7 days');
  await expect(noMatches(page)).toBeVisible();
  await chooseTime(page, 'Last 30 days');
  await expectThreads(page, TITLES);

  const panel = await openScope(page);
  await panel.getByRole('checkbox', { name: `Include: ${SPACE}`, exact: true }).click();
  await closeFilterPopover(overview(page));
  await expectThreads(page, [SKETCH, CUTTING]);

  const secondContext = await browser.newContext({ baseURL, viewport: page.viewportSize()! });
  try {
    const second = await secondContext.newPage();
    await loginWithPassword(second, { homeserver: HOMESERVER, ...person });
    await second.goto('/threads/');
    await expectThreads(second, TITLES);
    const secondViews = await openViews(second);
    await expect(viewButton(secondViews, SAVED_VIEW)).toHaveCount(0);

    const views = await saveCurrentThreadFilter(overview(page), SAVED_VIEW);
    await expect(views.getByText('Saved views', { exact: true })).toBeVisible();
    await expect(chipLabel(page, SAVED_VIEW)).toBeVisible();
    await expect(removeChip(page, `Include: ${SPACE}`)).toHaveCount(0);
    await expect(removeChip(page, 'Time: Last 30 days')).toHaveCount(0);
    // This context was already signed in. Its open panel can only learn the view from Matrix.
    await viewButton(secondViews, SAVED_VIEW).click({ timeout: 30_000 });
    await expectThreads(second, [SKETCH, CUTTING]);
    await expect(timeControl(second)).toHaveAccessibleName('Time: Last 30 days');

    await expect(filtersButton(page)).toHaveAccessibleName(`Filters ${SAVED_VIEW}`);
    const clear = overview(page).locator('[data-filters-clear]');
    await expect(views.getByRole('button', { name: 'Clear facet filters' })).toHaveCount(0);
    await expect(clear).toHaveAccessibleName(`Remove filter: ${SAVED_VIEW}`);
    await clear.press('Enter');
    await expect(views).toHaveCount(0);
    await expect(filtersButton(page)).toBeFocused();
    await expect(timeControl(page)).toHaveAccessibleName('Time');
    await expectThreads(page, TITLES);
    await page.reload();
    await expectThreads(page, TITLES);
    await expect(timeControl(page)).toHaveAccessibleName('Time');
    await applyView(page, SAVED_VIEW);
    await expectThreads(page, [SKETCH, CUTTING]);
    await expect(timeControl(page)).toHaveAccessibleName('Time: Last 30 days');

    await overview(page).locator('[data-search-toggle]').click();
    const search = overview(page).locator('[data-search-input]');
    await search.fill('lantern');
    await expect(filtersButton(page)).toHaveAccessibleName('Filters 1');
    await expectThreads(page, [SKETCH]);
    await openFilters(overview(page));
    await expect(removeChip(page, `Include: ${SPACE}`)).toBeVisible();
    await closeFilterPopover(overview(page));
    await search.fill('');
    await expect(filtersButton(page)).toHaveAccessibleName(`Filters ${SAVED_VIEW}`);
    await openFilters(overview(page));

    await chipLabel(page, SAVED_VIEW).click();
    await expect(filterFacetTab(views, 'Saved')).toHaveAttribute('aria-selected', 'true');
    await viewButton(views, `Rename ${SAVED_VIEW}`).click();
    const rename = views.getByRole('textbox', { name: `Rename ${SAVED_VIEW}`, exact: true });
    await expect(rename).toBeFocused();
    await expect(rename).toHaveValue(SAVED_VIEW);
    await rename.fill(RENAMED_VIEW);
    await rename.press('Enter');
    await expect(viewButton(views, RENAMED_VIEW)).toBeVisible();
    await expect(chipLabel(page, RENAMED_VIEW)).toBeVisible();
    await expect(filtersButton(second)).toHaveAccessibleName(`Filters ${RENAMED_VIEW}`, {
      timeout: 30_000,
    });
    if (process.env.CAPTURE_SHOTS === '1') {
      await page.screenshot({ path: test.info().outputPath('all-threads-saved-views.png') });
    }

    await viewButton(views, `Delete ${RENAMED_VIEW}`).click();
    await expect(filterFacetTab(views, 'Saved')).toHaveAttribute('aria-selected', 'true');
    await expect(viewButton(views, RENAMED_VIEW)).toHaveCount(0);
    await expect(chipLabel(page, RENAMED_VIEW)).toHaveCount(0);
    await expect(filtersButton(second)).toHaveAccessibleName('Filters 1', { timeout: 30_000 });
    await openFilters(overview(second));
    await expect(removeChip(second, `Include: ${SPACE}`)).toBeVisible();
    await expect(removeChip(page, `Include: ${SPACE}`)).toBeVisible();
    await expect(removeChip(page, 'Time: Last 30 days')).toBeVisible();
    await expectThreads(page, [SKETCH, CUTTING]);
  } finally {
    await secondContext.close();
  }
});

test('applying a saved visibility filter restores Done status', async ({ page }) => {
  await page.goto('/threads/');
  await expectThreads(page, TITLES);
  const toolbar = overview(page);
  const visibility = await openFilterFacet(toolbar, 'Visibility');
  await visibility.locator('[data-visibility-option="resolved:include"]').click();
  await closeFilterPopover(toolbar);
  await expect(noMatches(page)).toBeVisible();

  await saveCurrentThreadFilter(overview(page), 'Completed sketches');
  await applyView(page, 'Everything');
  await expectThreads(page, TITLES);

  await applyView(page, 'Completed sketches');
  await expect(filtersButton(page)).toHaveAccessibleName('Filters Completed sketches');
  await expect(noMatches(page)).toBeVisible();
});

test('composer follows the audience and keeps the last post ahead of a more recent visit', async ({
  page,
}) => {
  await page.goto('/threads/');
  await expectThreads(page, TITLES);
  const composer = page.locator('[data-space-composer="true"]');
  const target = 'data-space-composer-active-target';
  await applyView(page, 'Agents only');
  await expect(composer).toHaveAttribute(target, agentDmId);
  await applyView(page, 'Humans only');
  await expect(composer).not.toHaveAttribute(target, agentDmId);

  await composer.locator('[data-space-composer-picker] button').click();
  await page.getByRole('menuitemradio', { name: CUTTING_ROOM, exact: true }).click();
  const note = 'Fold a paper sample';
  const editor = composer.locator('[contenteditable="true"]');
  await editor.fill(note);
  await editor.press('Enter');
  await expect(page).toHaveURL(new RegExp(encodeURIComponent(cuttingRoomId)), { timeout: 20_000 });
  await expect(page.getByText(note, { exact: true }).first()).toBeVisible();

  await page.goto('/threads/');
  await applyView(page, 'Everything');
  await list(page).getByText(AGENT_DM, { exact: true }).click();
  await page.locator('[data-thread-context-banner]').getByRole('button', { name: 'Back' }).click();
  await expect(page).toHaveURL(/\/threads\/$/);
  await page.reload();
  await expect(composer).toHaveAttribute(target, cuttingRoomId);
});
