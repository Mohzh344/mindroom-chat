import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  CHROMIUM_WITH_SCROLLBARS,
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  addRoomToSpace,
  joinRoom,
  listedRooms,
  sendRoomMessage,
  setDirectAccountData,
} from '../helpers/matrix';

// Home groups rooms outside spaces under Rooms first, then renders a nested space tree in rail
// order. Multi-space or mixed Home starts spaces collapsed with subtree unread roll-up; a lone
// space with zero unspaced rooms opens expanded. Set HOME_SPACE_SECTIONS_SHOTS=<directory> to
// capture collapsed.png, expanded.png, single-space.png, rooms-menu.png, and after-dnd.png.
const PASSWORD = 'home-space-sections-spec-password';
const RUN = Date.now().toString(36);
const SHOTS = process.env.HOME_SPACE_SECTIONS_SHOTS;

test.use({ viewport: { width: 1280, height: 800 }, launchOptions: CHROMIUM_WITH_SCROLLBARS });

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

const homeNav = (page: Page) => page.getByRole('navigation', { name: 'Home', exact: true });

/** Rendered room rows inside a page navigation, top to bottom. */
const navRowOrder = (page: Page, navName: string) =>
  page
    .getByRole('navigation', { name: navName, exact: true })
    .locator('[data-room-id]')
    .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-room-id') ?? ''));

/** Rendered section category buttons inside Home, top to bottom. */
const homeSectionLabels = (page: Page) =>
  homeNav(page)
    .locator('button[data-category-id^="home|"]')
    .evaluateAll((buttons) => buttons.map((button) => button.textContent?.trim() ?? ''));

const captureShot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  await page.evaluate(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement) active.blur();
  });
  await page.mouse.move(0, 0);
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
};

test('default-collapses mixed Home spaces with unread roll-up, nests sub-spaces, persists state, and supports section menus', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const account = await registerDisposableUser(`hss_${RUN}`, PASSWORD);
  const peer = await registerDisposableUser(`hss_peer_${RUN}`, PASSWORD);

  const personalNotes = await createRoom(HOMESERVER, account.accessToken, {
    name: 'Personal Notes',
  });
  const work = await createRoom(HOMESERVER, account.accessToken, { name: 'Work', space: true });
  const designTeam = await createRoom(HOMESERVER, account.accessToken, {
    name: 'Design Team',
    space: true,
  });
  const gardenClub = await createRoom(HOMESERVER, account.accessToken, {
    name: 'Garden Club',
    space: true,
  });
  const weeklyPlanning = await createRoom(HOMESERVER, account.accessToken, {
    name: 'Weekly Planning',
  });
  const sketches = await createRoom(HOMESERVER, account.accessToken, {
    name: 'Sketches',
    invite: [peer.userId],
  });
  const plantCare = await createRoom(HOMESERVER, account.accessToken, { name: 'Plant Care' });

  await joinRoom(HOMESERVER, peer.accessToken, sketches);
  await addRoomToSpace(HOMESERVER, account.accessToken, work, weeklyPlanning);
  await addRoomToSpace(HOMESERVER, account.accessToken, work, designTeam);
  await addRoomToSpace(HOMESERVER, account.accessToken, designTeam, sketches);
  await addRoomToSpace(HOMESERVER, account.accessToken, gardenClub, plantCare);

  await sendRoomMessage(HOMESERVER, account.accessToken, weeklyPlanning, {
    msgtype: 'm.text',
    body: 'Agenda ready',
  });
  await sendRoomMessage(HOMESERVER, peer.accessToken, sketches, {
    msgtype: 'm.text',
    body: 'Wireframes uploaded',
  });

  await loginWithPassword(page, { homeserver: HOMESERVER, ...account });

  const workCategory = homeNav(page).locator(`button[data-category-id="home|space|${work}"]`);
  const designCategory = homeNav(page).locator(
    `button[data-category-id="home|space|${designTeam}"]`
  );
  const gardenCategory = homeNav(page).locator(
    `button[data-category-id="home|space|${gardenClub}"]`
  );

  // 1. Mixed Home starts spaces collapsed with unread rolled up from nested Design Team -> Sketches.
  await expect
    .poll(() => homeSectionLabels(page), { timeout: 30_000 })
    .toEqual(['Rooms', 'Work', 'Garden Club']);
  await expect.poll(() => navRowOrder(page, 'Home'), { timeout: 30_000 }).toEqual([personalNotes]);
  await expect(workCategory).toHaveAttribute('aria-expanded', 'false');
  await expect(gardenCategory).toHaveAttribute('aria-expanded', 'false');
  await expect(workCategory.locator('[data-unread]')).toHaveCount(1);
  await expect(gardenCategory.locator('[data-unread]')).toHaveCount(0);
  await captureShot(page, 'collapsed');

  // 2. Expanding Work reveals Weekly Planning and indented Design Team (collapsed with its unread dot).
  await workCategory.click();
  await expect
    .poll(() => homeSectionLabels(page))
    .toEqual(['Rooms', 'Work', 'Design Team', 'Garden Club']);
  await expect.poll(() => navRowOrder(page, 'Home')).toEqual([personalNotes, weeklyPlanning]);
  await expect(workCategory.locator('[data-unread]')).toHaveCount(0);
  await expect(designCategory).toHaveAttribute('aria-expanded', 'false');
  await expect(designCategory.locator('[data-unread]')).toHaveCount(1);

  const workBox = await workCategory.boundingBox();
  const designBox = await designCategory.boundingBox();
  if (!workBox || !designBox) throw new Error('Expected Work and Design Team bounding boxes');
  expect(designBox.x).toBeGreaterThan(workBox.x);

  await designCategory.click();
  await expect
    .poll(() => navRowOrder(page, 'Home'))
    .toEqual([personalNotes, weeklyPlanning, sketches]);
  await captureShot(page, 'expanded');

  // 3. Reload persists expanded state, and collapsing Work hides Design Team and rolls up unread.
  await page.reload();
  await expect
    .poll(() => homeSectionLabels(page), { timeout: 30_000 })
    .toEqual(['Rooms', 'Work', 'Design Team', 'Garden Club']);
  await expect
    .poll(() => navRowOrder(page, 'Home'), { timeout: 30_000 })
    .toEqual([personalNotes, weeklyPlanning, sketches]);

  await workCategory.click();
  await expect.poll(() => homeSectionLabels(page)).toEqual(['Rooms', 'Work', 'Garden Club']);
  await expect.poll(() => navRowOrder(page, 'Home')).toEqual([personalNotes]);
  await expect(workCategory.locator('[data-unread]')).toHaveCount(1);

  await page.reload();
  await expect
    .poll(() => homeSectionLabels(page), { timeout: 30_000 })
    .toEqual(['Rooms', 'Work', 'Garden Club']);
  await expect.poll(() => navRowOrder(page, 'Home'), { timeout: 30_000 }).toEqual([personalNotes]);

  // Viewing Work directly from the rail still shows Weekly Planning and Sketches expanded.
  const rail = page.getByRole('group', { name: 'Spaces' });
  await rail.locator(`button[data-id="${work}"]`).click();
  await expect
    .poll(() => navRowOrder(page, 'Work'), { timeout: 30_000 })
    .toEqual([weeklyPlanning, sketches]);

  // Return to Home and re-expand Work; Design Team remembers its expanded state.
  await page
    .getByRole('navigation', { name: 'Main', exact: true })
    .getByRole('button', { name: 'Home', exact: true })
    .click();
  await expect.poll(() => navRowOrder(page, 'Home')).toEqual([personalNotes]);
  await workCategory.click();
  await expect
    .poll(() => navRowOrder(page, 'Home'))
    .toEqual([personalNotes, weeklyPlanning, sketches]);

  // 4. Clicking a spaced room on Home stays under /home/<room>; Message Search opens /home/search.
  const weeklyRow = homeNav(page).locator(`[data-room-id="${weeklyPlanning}"]`);
  await weeklyRow.click();
  await expect
    .poll(() => decodeURIComponent(new URL(page.url()).pathname))
    .toBe(`/home/${weeklyPlanning}`);
  await expect(weeklyRow.locator('a[aria-current="page"]')).toBeVisible();

  await weeklyRow.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Message Search', exact: true }).click();
  await expect(page).toHaveURL(/\/home\/search/);

  // 5. Home space section options menu: no Match space / Pin on top-level, WITH Space overview; Recent + times apply.
  await homeNav(page).getByRole('button', { name: 'Work', exact: true }).hover();
  await homeNav(page).getByRole('button', { name: 'Work options' }).click();
  await expect(page.getByRole('menuitemradio', { name: /Match space/ })).toHaveCount(0);
  await expect(
    page.getByRole('menuitem', { name: /Pin to Sidebar|Unpin from Sidebar/ })
  ).toHaveCount(0);
  await expect(page.getByRole('menuitem', { name: 'Space overview', exact: true })).toBeVisible();

  const showTimesToggle = page.getByRole('menuitemcheckbox', { name: 'Show activity times' });
  await showTimesToggle.click();
  await expect(showTimesToggle).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('menuitemradio', { name: 'Recent activity' }).click();

  await page.mouse.move(0, 0);
  await expect(weeklyRow.locator('[data-room-activity-time]')).toBeVisible();
  // Mark Sketches read by opening it briefly (its unread count badge takes the trailing slot while unread).
  await homeNav(page).locator(`[data-room-id="${sketches}"]`).click();
  await page.mouse.move(0, 0);
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  await expect(
    homeNav(page).locator(`[data-room-id="${sketches}"] [data-room-activity-time]`)
  ).toBeVisible();

  // Sub-space menu DOES show Match space (Recent), Pin to Sidebar, and Space overview.
  await homeNav(page).getByRole('button', { name: 'Design Team', exact: true }).hover();
  await homeNav(page).getByRole('button', { name: 'Design Team options' }).click();
  await expect(page.getByRole('menuitemradio', { name: 'Match space (Recent)' })).toHaveAttribute(
    'aria-checked',
    'true'
  );
  await expect(page.getByRole('menuitem', { name: 'Pin to Sidebar', exact: true })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Space overview', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');

  // 6. Move Personal Notes into Garden Club: zero unspaced rooms hides Rooms heading and Home Sort, never shows No Rooms.
  await page.goto('/home');
  await expect(homeNav(page)).toBeVisible({ timeout: 30_000 });
  await addRoomToSpace(HOMESERVER, account.accessToken, gardenClub, personalNotes);
  await expect
    .poll(() => homeSectionLabels(page), { timeout: 30_000 })
    .toEqual(['Work', 'Design Team', 'Garden Club']);
  await expect(homeNav(page).getByTestId('room-nav-category')).toHaveCount(0);
  await expect(homeNav(page).getByRole('button', { name: 'Sort rooms' })).toHaveCount(0);
  await expect(homeNav(page).getByText('No Rooms')).toHaveCount(0);
  await gardenCategory.click();
  await expect
    .poll(() => navRowOrder(page, 'Home'))
    .toEqual([weeklyPlanning, sketches, personalNotes, plantCare]);
});

test('opens a single-space all-spaced Home expanded by default without Rooms header or No Rooms', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const single = await registerDisposableUser(`hss_single_${RUN}`, PASSWORD);

  const studio = await createRoom(HOMESERVER, single.accessToken, {
    name: 'Studio',
    space: true,
  });
  const prototypes = await createRoom(HOMESERVER, single.accessToken, {
    name: 'Prototypes',
    space: true,
  });
  const lounge = await createRoom(HOMESERVER, single.accessToken, { name: 'Lounge' });
  const mockups = await createRoom(HOMESERVER, single.accessToken, { name: 'Mockups' });

  await addRoomToSpace(HOMESERVER, single.accessToken, studio, lounge);
  await addRoomToSpace(HOMESERVER, single.accessToken, studio, prototypes);
  await addRoomToSpace(HOMESERVER, single.accessToken, prototypes, mockups);

  await loginWithPassword(page, { homeserver: HOMESERVER, ...single });

  await expect
    .poll(() => homeSectionLabels(page), { timeout: 30_000 })
    .toEqual(['Studio', 'Prototypes']);
  await expect
    .poll(() => navRowOrder(page, 'Home'), { timeout: 30_000 })
    .toEqual([lounge, mockups]);
  await expect(homeNav(page).getByTestId('room-nav-category')).toHaveCount(0);
  await expect(homeNav(page).getByRole('button', { name: 'Sort rooms' })).toHaveCount(0);
  await expect(homeNav(page).getByText('No Rooms')).toHaveCount(0);

  const studioCategory = homeNav(page).locator(`button[data-category-id="home|space|${studio}"]`);
  const prototypesCategory = homeNav(page).locator(
    `button[data-category-id="home|space|${prototypes}"]`
  );
  const studioBox = await studioCategory.boundingBox();
  const prototypesBox = await prototypesCategory.boundingBox();
  if (!studioBox || !prototypesBox) {
    throw new Error('Expected Studio and Prototypes bounding boxes');
  }
  expect(prototypesBox.x).toBeGreaterThan(studioBox.x);
  await captureShot(page, 'single-space');
});

test('creates a space without leaving Home and drags rooms across editable sections only', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const account = await registerDisposableUser(`hss_drag_${RUN}`, PASSWORD);
  const owner = await registerDisposableUser(`hss_readonly_${RUN}`, PASSWORD);
  const notes = await createRoom(HOMESERVER, account.accessToken, { name: 'Personal Notes' });
  const work = await createRoom(HOMESERVER, account.accessToken, { name: 'Work', space: true });
  const design = await createRoom(HOMESERVER, account.accessToken, { name: 'Design', space: true });
  await addRoomToSpace(HOMESERVER, account.accessToken, work, design);
  const invite = [account.userId];
  const readOnly = await createRoom(HOMESERVER, owner.accessToken, {
    name: 'Read-only Space',
    space: true,
    invite,
  });
  const bulletin = await createRoom(HOMESERVER, owner.accessToken, { name: 'Bulletin', invite });
  await addRoomToSpace(HOMESERVER, owner.accessToken, readOnly, bulletin);
  await joinRoom(HOMESERVER, account.accessToken, readOnly);
  await joinRoom(HOMESERVER, account.accessToken, bulletin);

  await loginWithPassword(page, { homeserver: HOMESERVER, ...account });
  const home = homeNav(page);
  const header = (name: string) => home.getByRole('button', { name, exact: true });
  const section = (name: string) => header(name).locator('xpath=../..');
  const notesRow = `[data-room-id="${notes}"]`;
  await header('Rooms').hover();
  const homeUrl = page.url();
  await home.getByLabel('Add rooms', { exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'New Space', exact: true })).toBeVisible();
  await captureShot(page, 'rooms-menu');
  await page.keyboard.press('Escape');

  await header('New Space').click();
  const dialog = page.getByRole('dialog', { name: 'Create Space' });
  await dialog.getByRole('textbox', { name: 'Name' }).fill('New Studio');
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(header('New Studio')).toHaveAttribute('aria-expanded', 'false');
  await expect(section('New Studio').locator('[data-room-id]')).toHaveCount(0);
  await expect(page).toHaveURL(homeUrl);

  const drag = async (from: string, to: string, allowed = true) => {
    const start = await section(from).locator(notesRow).boundingBox();
    const target = await header(to).boundingBox();
    if (!start || !target) throw new Error(`Could not drag notes from ${from} to ${to}`);
    const x = start.x + start.width / 2;
    const y = start.y + start.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + 12, { steps: 4 });
    await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 12 });
    const highlight = expect(section(to));
    if (allowed) await highlight.toHaveAttribute('data-section-drop-target', 'true');
    else await expect(home.locator('[data-section-drop-target]')).toHaveCount(0);
    await page.mouse.up();
  };

  await drag('Rooms', 'New Studio');
  await expect(header('Rooms')).toHaveCount(0);
  await page.reload();
  await expect(header('New Studio')).toHaveAttribute('aria-expanded', 'false');
  await header('New Studio').click();
  await expect(section('New Studio').locator(notesRow)).toBeVisible();

  await header('Work').click();
  await header('Design').click();
  await drag('New Studio', 'Design');
  await expect(section('Design').locator(notesRow)).toBeVisible();
  await expect(section('New Studio').locator(notesRow)).toHaveCount(0);
  await captureShot(page, 'after-dnd');

  await drag('Design', 'Read-only Space', false);
  await expect(section('Design').locator(notesRow)).toBeVisible();
  await expect
    .poll(() => listedRooms(HOMESERVER, account.accessToken, readOnly))
    .toEqual([bulletin]);

  await drag('Design', 'New Space', false);
  await drag('Design', 'Add rooms');
  await expect(header('Rooms')).toBeVisible();
  await expect(section('Rooms').locator(notesRow)).toBeVisible();
  await expect(section('Design').locator(notesRow)).toHaveCount(0);
  await expect(page).toHaveURL(homeUrl);
});

test('moves keyboard focus to the first Space when the empty Home opener disappears', async ({
  page,
}) => {
  const account = await registerDisposableUser(`hss_first_${RUN}`, PASSWORD);
  await loginWithPassword(page, { homeserver: HOMESERVER, ...account });

  const home = homeNav(page);
  const createSpace = home.getByRole('button', { name: 'Create Space', exact: true });
  await createSpace.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Create Space' });
  await dialog.getByRole('textbox', { name: 'Name' }).fill('First Studio');
  await dialog.getByRole('button', { name: 'Create', exact: true }).press('Enter');

  await expect(dialog).toBeHidden();
  await expect(createSpace).toHaveCount(0);
  await expect(home.getByRole('button', { name: 'First Studio', exact: true })).toBeFocused();
  await expect(page).toHaveURL(/\/home\/?$/);

  // Cancelling on populated Home still gives focus back to the surviving opener.
  const newSpace = home.getByRole('button', { name: 'New Space', exact: true });
  await newSpace.press('Enter');
  await dialog.getByRole('button', { name: 'Close', exact: true }).press('Escape');
  await expect(newSpace).toBeFocused();
});

test('returns keyboard focus to New Space after creating the first Space on DM-only Home', async ({
  page,
}) => {
  const account = await registerDisposableUser(`hss_dm_${RUN}`, PASSWORD);
  const dm = await createRoom(HOMESERVER, account.accessToken, { name: 'Notes to myself' });
  await setDirectAccountData(HOMESERVER, account.accessToken, account.userId, account.userId, dm);
  await loginWithPassword(page, { homeserver: HOMESERVER, ...account });

  const home = homeNav(page);
  await expect(
    home
      .getByTestId('home-direct-section')
      .locator(`a[href*="${encodeURIComponent(dm)}"], a[href*="${dm}"]`)
  ).toBeVisible();
  await expect.poll(() => homeSectionLabels(page)).toEqual([]);
  const opener = home.getByRole('button', { name: 'New Space', exact: true });
  await opener.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Create Space' });
  await dialog.getByRole('textbox', { name: 'Name' }).fill('First Studio');
  await dialog.getByRole('button', { name: 'Create', exact: true }).press('Enter');

  await expect(dialog).toBeHidden();
  await expect(home.getByRole('button', { name: 'First Studio', exact: true })).toBeVisible();
  await expect(opener).toBeFocused();
  await expect(page).toHaveURL(/\/home\/?$/);
});
