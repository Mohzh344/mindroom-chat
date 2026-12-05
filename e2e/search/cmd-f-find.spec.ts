import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  CHROMIUM_WITH_SCROLLBARS,
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
  type DisposableUser,
} from '../helpers/disposableAccounts';
import { seedSettings } from '../helpers/designChoices';
import {
  createPrivateRoom,
  joinRoom,
  matrixFetch,
  seedRoomOverviewState,
  sendMessageEdit,
  sendRoomMessage,
  sendStateEvent,
  type MatrixSession,
} from '../helpers/matrix';
import { closeFilterPopover, openFilterFacet, threadOverview } from '../helpers/threadOverview';

const PASSWORD = 'conversation-find-e2e-password';
const FIND = 'ControlOrMeta+f';
const QUERY = 'Lighthouse telemetry';
const ALL = 'mindroom-find';
const ACTIVE = 'mindroom-find-active';
const primary = (page: Page) => page.getByTestId('thread-column');
const second = (page: Page) => page.getByTestId('second-thread-panel');
const composer = (pane: Locator) => pane.locator('[data-editable-name="RoomInput"]');
const card = (scope: Page | Locator, id: string) => scope.locator(`[data-thread-root-id="${id}"]`);
const row = (scope: Page | Locator, id: string) => scope.locator(`[data-message-id="${id}"]`);
const findBar = (scope: Page | Locator) =>
  scope.getByRole('search', { name: 'Find in conversation', exact: true });
const findBox = (bar: Locator) => bar.getByRole('searchbox', { name: 'Find in conversation' });
const toolbarBox = (page: Page) => threadOverview(page).locator('[data-search-input]');
const toolbarToggle = (page: Page) => threadOverview(page).locator('[data-search-toggle]');

const shot = async (page: Page, name: string) => {
  const directory = process.env.CMD_F_FIND_SHOTS;
  if (!directory) return;
  await expect(page.locator('html')).toHaveAttribute('data-theme-kind', 'dark');
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${directory}/${name}.png`, animations: 'disabled' });
};

const person = async (name: 'Alice' | 'Bob') => {
  const user = await registerDisposableUser(
    `find_${name.toLowerCase()}_${randomUUID().slice(0, 8)}`,
    PASSWORD
  );
  await matrixFetch(HOMESERVER, `/profile/${encodeURIComponent(user.userId)}/displayname`, {
    method: 'PUT',
    accessToken: user.accessToken,
    body: JSON.stringify({ displayname: name }),
  });
  return user;
};

const say = (who: MatrixSession, roomId: string, body: string, rootId?: string) =>
  sendRoomMessage(HOMESERVER, who.accessToken, roomId, {
    msgtype: 'm.text',
    body,
    ...(rootId && {
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: rootId,
        is_falling_back: true,
        'm.in_reply_to': { event_id: rootId },
      },
    }),
  });

const privateRoom = async (alice: MatrixSession, name: string, bob?: MatrixSession) => {
  const roomId = await createPrivateRoom(HOMESERVER, alice.accessToken, {
    name,
    ...(bob && { invite: [bob.userId] }),
  });
  if (bob) await joinRoom(HOMESERVER, bob.accessToken, roomId);
  return roomId;
};

const openRoom = async (
  page: Page,
  alice: DisposableUser,
  roomId: string,
  viewMode: 'compact' | 'classic' | 'threaded' = 'compact',
  hideThreadFilterBar = false
) => {
  await seedSettings(page, { useSystemTheme: false, themeId: 'dark-theme', hideThreadFilterBar });
  await loginWithPassword(page, { homeserver: HOMESERVER, ...alice });
  await seedRoomOverviewState({ page, roomId, userId: alice.userId, viewMode });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
};

const openTimelineFind = async (page: Page, scope: Page | Locator) => {
  const bar = findBar(scope);
  await expect(bar).toHaveCount(0);
  await page.keyboard.press(FIND);
  await expect(findBox(bar)).toBeFocused();
  return bar;
};

const highlightSize = (page: Page, name: string) =>
  page.evaluate((key) => CSS.highlights.get(key)?.size ?? 0, name);

const expectActiveRange = async (bar: Locator, messageId: string, match: string) => {
  await expect
    .poll(
      () =>
        bar.evaluate(
          (element, { key, id, text }) => {
            const ranges = CSS.highlights.get(key);
            const barBottom = element.getBoundingClientRect().bottom;
            return [...(ranges ?? [])].some((range) => {
              if (!(range instanceof Range)) return false;
              const message = range.startContainer.parentElement?.closest('[data-message-id]');
              if (message?.getAttribute('data-message-id') !== id || range.toString() !== text)
                return false;
              const rect = range.getBoundingClientRect();
              const hit = document.elementFromPoint(
                rect.x + rect.width / 2,
                rect.y + rect.height / 2
              );
              return rect.top >= barBottom && !!hit && message.contains(hit);
            });
          },
          { key: ACTIVE, id: messageId, text: match }
        ),
      { message: `active "${match}" is visible below Find in message ${messageId}` }
    )
    .toBe(true);
};

const expectNoHighlights = async (page: Page) => {
  await expect.poll(() => highlightSize(page, ALL)).toBe(0);
  await expect.poll(() => highlightSize(page, ACTIVE)).toBe(0);
};

const openToolbarFind = async (page: Page) => {
  const search = toolbarBox(page);
  await expect(search).toHaveCount(0);
  await page.keyboard.press(FIND);
  await expect(toolbarToggle(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(search).toBeFocused();
  return search;
};

test.use({
  viewport: { width: 1280, height: 820 },
  launchOptions: CHROMIUM_WITH_SCROLLBARS,
});

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), 'Disposable Matrix homeserver is not running');
});

test('thread Find loads older matches, navigates, reveals folded text and leaves siblings unread', async ({
  page,
}) => {
  const [alice, bob] = await Promise.all([person('Alice'), person('Bob')]);
  const roomId = await privateRoom(alice, 'Release planning', bob);
  const root = await say(alice, roomId, 'Acme Q3 Release');
  const oldest = await say(alice, roomId, `${QUERY} appears in the original brief.`, root);
  // Put the first match past the initial 200-reply history page.
  for (let index = 1; index <= 216; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await say(alice, roomId, `Release note ${index}: sample recorded.`, root);
  }
  const edited = await say(alice, roomId, 'A first draft of the results.', root);
  await sendMessageEdit(
    HOMESERVER,
    alice.accessToken,
    roomId,
    edited,
    `${QUERY} is ready for review.`
  );
  const newer = await say(bob, roomId, `I added ${QUERY} to the release checklist.`, root);
  const folded = await say(
    alice,
    roomId,
    `Release appendix\n\n${'Sample readings were checked against the staging fixtures.\n'.repeat(28)}\n${QUERY} is also in the appendix.`,
    root
  );
  const sibling = await say(alice, roomId, 'Deploy checklist');
  await say(bob, roomId, 'Can you review the rehearsal notes?', sibling);

  await openRoom(page, alice, roomId);
  const unread = card(page, sibling);
  await expect(unread).toHaveAttribute('data-thread-unread', 'true');
  await card(page, root).click();
  const pane = primary(page);
  const collapsedBody = row(pane, folded).locator('[data-expanded]');
  await expect(row(pane, edited)).toContainText(`${QUERY} is ready for review.`);
  await expect(collapsedBody).toHaveAttribute('data-expanded', 'false');
  await expect(row(pane, oldest)).toHaveCount(0);
  await composer(pane).focus();
  const bar = await openTimelineFind(page, pane);
  await findBox(bar).fill(QUERY);
  // Opening the thread can prefetch older replies before Find requests the remaining pages.
  // The final count and the jump back to the unmounted oldest row cover either timing.
  await expect(bar.getByText('2 of 4', { exact: true })).toBeVisible();
  await expect.poll(() => highlightSize(page, ALL)).toBeGreaterThan(1);
  await expect.poll(() => highlightSize(page, ACTIVE)).toBe(1);
  await expectActiveRange(bar, edited, QUERY);

  const step = async (key: string, index: number, id: string) => {
    await page.keyboard.press(key);
    await expect(bar.getByText(`${index} of 4`, { exact: true })).toBeVisible();
    await expectActiveRange(bar, id, QUERY);
  };
  await step('Enter', 3, newer);
  await shot(page, 'thread-find-bar');
  await step('Shift+Enter', 2, edited);
  await step('ControlOrMeta+Shift+g', 1, oldest);
  await step('ControlOrMeta+Shift+g', 4, folded);
  await expect(collapsedBody).toHaveAttribute('data-expanded', 'true');
  await step('Shift+Enter', 3, newer);
  await step('ControlOrMeta+g', 4, folded);

  await page.keyboard.press('Escape');
  await expect(bar).toHaveCount(0);
  await expectNoHighlights(page);
  await expect(composer(pane)).toBeFocused();
  await pane.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(unread).toHaveAttribute('data-thread-unread', 'true');
});

test('Find follows focus between two open threads and keeps both panes highlighted', async ({
  page,
}) => {
  const alice = await person('Alice');
  const roomId = await privateRoom(alice, 'Launch coordination');
  const release = await say(alice, roomId, 'Acme Q3 Release');
  const releaseReply = await say(alice, roomId, `${QUERY} passed the smoke test.`, release);
  const deploy = await say(alice, roomId, 'Deploy checklist');
  const deployReply = await say(alice, roomId, 'Rehearsal confirmed for Tuesday.', deploy);
  await openRoom(page, alice, roomId);
  await card(page, deploy).click({ button: 'right' });
  await page
    .getByRole('menu', { name: 'Thread options' })
    .getByRole('menuitem', { name: 'Open in second column' })
    .click();
  const side = second(page);
  await expect(row(side, deployReply)).toBeVisible();
  await card(page, release).click();
  const main = primary(page);
  await expect(row(main, releaseReply)).toBeVisible();

  await composer(side).click();
  const sideBar = await openTimelineFind(page, side);
  await expect(findBar(main)).toHaveCount(0);
  await findBox(sideBar).fill('Rehearsal');
  await expect(sideBar.getByText('1 of 1', { exact: true })).toBeVisible();
  await expectActiveRange(sideBar, deployReply, 'Rehearsal');

  await composer(main).click();
  const mainBar = await openTimelineFind(page, main);
  await findBox(mainBar).fill(QUERY);
  await expect(mainBar.getByText('1 of 1', { exact: true })).toBeVisible();
  await expect(sideBar.getByText('1 of 1', { exact: true })).toBeVisible();
  await expect.poll(() => highlightSize(page, ALL)).toBe(2);
  await expect.poll(() => highlightSize(page, ACTIVE)).toBe(2);
  await expectActiveRange(mainBar, releaseReply, QUERY);
  await expectActiveRange(sideBar, deployReply, 'Rehearsal');
  await shot(page, 'side-by-side-find');

  await page.keyboard.press('Escape');
  await expect(mainBar).toHaveCount(0);
  await expect.poll(() => highlightSize(page, ACTIVE)).toBe(1);
  await expectActiveRange(sideBar, deployReply, 'Rehearsal');
});

test('Classic room Find searches and navigates the flat room timeline', async ({ page }) => {
  const alice = await person('Alice');
  const roomId = await privateRoom(alice, 'Deployment rehearsal');
  const first = await say(alice, roomId, 'Deploy checklist is ready to review.');
  await say(alice, roomId, 'Please bring the sample readings.');
  const last = await say(alice, roomId, 'Deploy checklist now includes a rollback step.');
  await openRoom(page, alice, roomId, 'classic');
  const timeline = page.getByTestId('room-virtual-inner');
  await expect(row(timeline, last)).toBeVisible();
  const bar = await openTimelineFind(page, page);
  await findBox(bar).fill('Deploy checklist');
  await expect(bar.getByText('1 of 2', { exact: true })).toBeVisible();
  await expectActiveRange(bar, first, 'Deploy checklist');
  await page.keyboard.press('Enter');
  await expect(bar.getByText('2 of 2', { exact: true })).toBeVisible();
  await expectActiveRange(bar, last, 'Deploy checklist');
  await page.keyboard.press('Escape');
  await expect(bar).toHaveCount(0);
  await expectNoHighlights(page);
});

test('Find scrolls a clipped line into view without expanding a collapsed code block', async ({
  page,
}) => {
  const alice = await person('Alice');
  const roomId = await privateRoom(alice, 'Calibration notes');
  const term = 'quartz_calibration';
  const code = Array.from({ length: 30 }, (_, i) => (i === 23 ? term : `sample ${i + 1}`)).join(
    '\n'
  );
  const messageId = await sendRoomMessage(HOMESERVER, alice.accessToken, roomId, {
    msgtype: 'm.text',
    body: `\`\`\`\n${code}\n\`\`\``,
    format: 'org.matrix.custom.html',
    formatted_body: `<pre><code>${code}</code></pre>`,
  });
  await openRoom(page, alice, roomId, 'classic');
  const message = row(page, messageId);
  const scroll = message.getByRole('region', { name: 'Code', exact: true });
  const expand = message.getByRole('button', { name: 'Expand', exact: true });
  await expect(expand).toHaveAttribute('aria-expanded', 'false');
  await expect(scroll).toHaveJSProperty('scrollTop', 0);

  const bar = await openTimelineFind(page, page);
  await findBox(bar).fill(term);
  await expect(bar.getByText('1 of 1', { exact: true })).toBeVisible();
  await expect
    .poll(
      () =>
        scroll.evaluate(
          (scroller, { key, text }) => {
            const top = scroller.getBoundingClientRect().top + scroller.clientTop;
            const bottom = top + scroller.clientHeight;
            return [...(CSS.highlights.get(key) ?? [])].some((range) => {
              if (
                !(range instanceof Range) ||
                !scroller.contains(range.startContainer) ||
                range.toString() !== text
              )
                return false;
              const rect = range.getBoundingClientRect();
              return rect.height > 0 && rect.top >= top && rect.bottom <= bottom;
            });
          },
          { key: ACTIVE, text: term }
        ),
      { message: 'the active code line is inside the code scrollport' }
    )
    .toBe(true);
  await expectActiveRange(bar, messageId, term);
  await expect(expand).toHaveAttribute('aria-expanded', 'false');
});

test('agent room Threads Find reveals the hidden list toolbar and restores pane focus', async ({
  page,
}) => {
  const [alice, agent] = await Promise.all([
    person('Alice'),
    registerDisposableUser(`mindroom_find_${randomUUID().slice(0, 8)}`, PASSWORD),
  ]);
  const roomId = await privateRoom(alice, 'Launch coordination', agent);
  const root = await say(alice, roomId, 'Acme Q3 Release');
  await say(agent, roomId, `${QUERY} is ready to review.`, root);
  await openRoom(page, alice, roomId, 'threaded', true);
  await expect(row(page, root)).toBeVisible();
  const origin = page.locator('[data-editable-name="RoomInput"]');
  await origin.click();
  await expect(toolbarToggle(page)).toHaveCount(0);
  const search = await openToolbarFind(page);
  await expect(findBar(page)).toHaveCount(0);
  await search.fill('Release');
  await expect.poll(() => highlightSize(page, ALL)).toBeGreaterThan(0);
  await expect.poll(() => highlightSize(page, ACTIVE)).toBe(0);
  await page.keyboard.press('Escape');
  await expect.poll(() => highlightSize(page, ALL)).toBe(0);
  await expect(toolbarToggle(page)).toHaveCount(0);
  await expect(origin).toBeFocused();
});

const seedCards = async () => {
  const [alice, bob] = await Promise.all([person('Alice'), person('Bob')]);
  const roomId = await privateRoom(alice, 'Launch coordination', bob);
  const addCard = async (
    room: string,
    title: string,
    preview: string,
    replier: MatrixSession,
    tags: string[]
  ) => {
    const rootId = await say(alice, room, title);
    await say(replier, room, preview, rootId);
    await Promise.all(
      tags.map((tag) =>
        sendStateEvent(
          HOMESERVER,
          alice.accessToken,
          room,
          'com.mindroom.thread.tags',
          JSON.stringify([rootId, tag]),
          { set_by: alice.userId, set_at: new Date().toISOString() }
        )
      )
    );
    return rootId;
  };
  const release = await addCard(
    roomId,
    'Acme Q3 Release',
    `${QUERY} is ready for the release review.`,
    bob,
    ['release', 'observability']
  );
  const deploy = await addCard(roomId, 'Deploy checklist', 'The rollback notes are ready.', alice, [
    'release',
  ]);
  const design = await addCard(roomId, 'Sketch a welcome screen', 'Try the blue sample.', alice, [
    'design',
  ]);
  const otherRoom = await privateRoom(alice, 'Field lab');
  const dashboard = await addCard(
    otherRoom,
    `${QUERY} dashboards`,
    'The sample charts are ready.',
    alice,
    ['observability']
  );
  return { alice, roomId, release, deploy, design, dashboard };
};

test('Compact overview Find highlights card fields, opens on Enter and keeps tag filters on Escape', async ({
  page,
}) => {
  const { alice, roomId, release, deploy, design } = await seedCards();
  await openRoom(page, alice, roomId);
  const overview = threadOverview(page);
  await expect(card(page, design)).toBeVisible();
  const filters = await openFilterFacet(overview, 'Tags');
  const releaseTag = filters.locator('[data-tag-option="release"]');
  await releaseTag.click();
  await expect(releaseTag.getByRole('checkbox')).toBeChecked();
  await closeFilterPopover(overview);
  await expect(card(page, design)).toHaveCount(0);

  const search = await openToolbarFind(page);
  await search.fill('observability');
  await expect(card(page, release).locator('mark')).toHaveText('observability');
  await expect(card(page, deploy)).toHaveCount(0);
  await search.fill('Bob');
  const bob = card(page, release).getByTitle('Bob', { exact: true });
  await expect(bob).toHaveCSS('outline-style', 'solid');
  await expect(card(page, deploy)).toHaveCount(0);
  await search.fill('Lighthouse');
  await expect(card(page, release).locator('[data-compact-card-preview] mark')).toHaveText(
    'Lighthouse'
  );
  await expect(card(page, deploy)).toHaveCount(0);
  await shot(page, 'overview-find-highlights');

  // Enter must use the draft, not the previously filtered (Acme Q3 Release) list.
  await search.fill('rollback');
  await page.keyboard.press('Enter');
  await expect(primary(page).getByText('The rollback notes are ready.')).toBeVisible();
  await primary(page).getByRole('button', { name: 'Back', exact: true }).click();
  await expect(card(page, deploy)).toBeVisible();
  await page.keyboard.press(FIND);
  await expect(search).toBeFocused();
  await search.fill('Lighthouse');
  await expect(card(page, release).locator('mark')).toHaveText('Lighthouse');
  await expect(card(page, deploy)).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(search).toHaveCount(0);
  await expect(toolbarToggle(page)).toBeFocused();
  await expect(card(page, release)).toBeVisible();
  await expect(card(page, release).locator('mark')).toHaveCount(0);
  await expect(card(page, deploy)).toBeVisible();
  await expect(card(page, design)).toHaveCount(0);
  await openFilterFacet(overview, 'Tags');
  await expect(releaseTag.getByRole('checkbox')).toBeChecked();
});

test('All Threads Find matches and highlights across rooms and Enter opens the top match', async ({
  page,
}) => {
  const { alice, roomId, release, deploy, dashboard } = await seedCards();
  await openRoom(page, alice, roomId);
  await page.goto('/home/');
  await page
    .getByRole('navigation', { name: 'Home', exact: true })
    .getByRole('link', { name: 'All threads', exact: true })
    .click();
  const list = page.locator('[data-space-threads-list]');
  await expect(card(list, deploy)).toBeVisible();
  await expect(card(list, dashboard)).toBeVisible();
  let search = await openToolbarFind(page);
  await search.fill('tag:release alpha');
  await expect(card(list, release)).toHaveCount(0);
  await page.keyboard.press(FIND);
  await page.keyboard.type('beta');
  await expect(search).toHaveValue('tag:release beta');
  await page.keyboard.press('Escape');
  await expect(card(list, release)).toBeVisible();
  await expect(card(list, dashboard)).toHaveCount(0);
  search = await openToolbarFind(page);
  await page.keyboard.type('beta');
  await expect(search).toHaveValue('tag:release beta');
  await search.fill('observability');
  await expect(card(list, release).locator('mark')).toHaveText('observability');
  await expect(card(list, dashboard).locator('mark')).toHaveText('observability');
  await expect(card(list, deploy)).toHaveCount(0);
  await search.fill('Lighthouse');
  await expect(card(list, release).locator('mark')).toHaveText('Lighthouse');
  await expect(card(list, dashboard).locator('mark')).toHaveText('Lighthouse');
  await shot(page, 'all-threads-find');

  await search.fill('Bob');
  await expect(card(list, release).getByTitle('Bob', { exact: true })).toHaveCSS(
    'outline-style',
    'solid'
  );
  await expect(card(list, dashboard)).toHaveCount(0);
  await search.fill('dashboards');
  await page.keyboard.press('Enter');
  await expect(primary(page).getByText('The sample charts are ready.')).toBeVisible();
});
