import { expect, test, type Page } from '@playwright/test';
import { getHomeserver, getPrimaryCredentials, hasPrimaryCredentials } from '../env';
import { loginWithPassword } from '../helpers/auth';
import {
  createPrivateRoom,
  joinRoom,
  loginToMatrix,
  matrixFetch,
  registerAgentAccount,
  sendRoomMessage,
} from '../helpers/matrix';
import {
  closeFilterPopover,
  enableUnreadOnly,
  openFilterFacet,
  threadOverview,
} from '../helpers/threadOverview';

const SCREENSHOT = process.env.E2E_SCREENSHOT_DIR;

const threadRelation = (rootId: string) => ({
  rel_type: 'm.thread',
  event_id: rootId,
  is_falling_back: true,
  'm.in_reply_to': { event_id: rootId },
});

const openRoom = async (page: Page, roomId: string) => {
  await page.goto(`/home/${encodeURIComponent(roomId)}`);
};

/** The text of every room timeline row, in the order the rows stand in the document. */
const timelineRowTexts = (page: Page) =>
  page.locator('[data-message-item]').evaluateAll((rows) => rows.map((row) => row.textContent));

test.describe('room view defaults', () => {
  test.skip(!hasPrimaryCredentials(), 'Requires a Matrix test account');

  test('a room of people opens in plain Threads and an agent room as Compact cards with filters', async ({
    page,
  }, testInfo) => {
    // Two rooms, two room loads and a reload on a loaded machine.
    test.setTimeout(360_000);
    const homeserver = getHomeserver();
    const credentials = getPrimaryCredentials();
    const { accessToken } = await loginToMatrix(
      homeserver,
      credentials.username,
      credentials.password
    );
    const stamp = Date.now();

    // A room of people: a root, a reply in its thread, then a later root.
    const peopleRoomId = await createPrivateRoom(homeserver, accessToken, {
      name: `People room ${stamp}`,
      topic: 'A room without agents',
    });
    const firstRoot = `First root ${stamp}`;
    const threadReply = `Reply inside the thread ${stamp}`;
    const laterRoot = `Later root ${stamp}`;
    const firstRootId = await sendRoomMessage(homeserver, accessToken, peopleRoomId, {
      msgtype: 'm.text',
      body: firstRoot,
    });
    await sendRoomMessage(homeserver, accessToken, peopleRoomId, {
      msgtype: 'm.text',
      body: threadReply,
      'm.relates_to': threadRelation(firstRootId),
    });
    await sendRoomMessage(homeserver, accessToken, peopleRoomId, {
      msgtype: 'm.text',
      body: laterRoot,
    });

    // A room with an agent and one thread it answered.
    const agentRoomId = await createPrivateRoom(homeserver, accessToken, {
      name: `Agent room ${stamp}`,
      topic: 'A room with an agent',
    });
    const agent = await registerAgentAccount(homeserver, 'helper');
    await matrixFetch(homeserver, `/rooms/${encodeURIComponent(agentRoomId)}/invite`, {
      method: 'POST',
      accessToken,
      body: JSON.stringify({ user_id: agent.userId }),
    });
    await joinRoom(homeserver, agent.accessToken, agentRoomId);
    const agentRootId = await sendRoomMessage(homeserver, accessToken, agentRoomId, {
      msgtype: 'm.text',
      body: `Please check the logs ${stamp}`,
    });
    await sendRoomMessage(homeserver, agent.accessToken, agentRoomId, {
      msgtype: 'm.text',
      body: 'The logs look fine.',
      'm.relates_to': threadRelation(agentRootId),
    });

    await loginWithPassword(page, { homeserver, ...credentials });

    // The room of people opens in Threads: its roots in the order sent, the reply in its thread.
    await openRoom(page, peopleRoomId);
    const rows = page.locator('[data-message-item]');
    await expect(rows.filter({ hasText: laterRoot })).toHaveCount(1, { timeout: 60_000 });
    await expect(rows.filter({ hasText: firstRoot })).toHaveCount(1);
    await expect(rows.filter({ hasText: threadReply })).toHaveCount(0);
    const texts = await timelineRowTexts(page);
    const firstIndex = texts.findIndex((text) => text?.includes(firstRoot));
    const laterIndex = texts.findIndex((text) => text?.includes(laterRoot));
    expect(firstIndex).toBeGreaterThanOrEqual(0);
    expect(laterIndex).toBeGreaterThan(firstIndex);
    await expect(page.locator('[data-compact-room-view]')).toHaveCount(0);
    const overview = threadOverview(page);
    const viewSwitch = page.locator('[data-room-view-switch]');
    const filterButton = page.locator('[data-thread-filter-bar-toggle]');
    await expect(viewSwitch).toHaveAttribute('aria-pressed', 'false');
    await expect(overview).toHaveCount(0);
    await expect(filterButton).toHaveCount(0);
    if (SCREENSHOT) await page.screenshot({ path: `${SCREENSHOT}/V1-people-room-threads.png` });
    await testInfo.attach('people room', {
      body: await page.screenshot(),
      contentType: 'image/png',
    });

    // The switch goes to Compact (with its filter bar and button) and back to Threads.
    await viewSwitch.click();
    await expect(page.locator('[data-compact-room-view]')).toBeVisible();
    await expect(viewSwitch).toHaveAttribute('aria-pressed', 'true');
    await expect(filterButton).toHaveAttribute('aria-pressed', 'true');
    const compactVisibility = await openFilterFacet(overview, 'Visibility');
    await expect(compactVisibility.getByRole('group', { name: 'Activity' })).toHaveCount(0);
    await closeFilterPopover(overview);
    await viewSwitch.click();
    await expect(page.locator('[data-compact-room-view]')).toHaveCount(0);
    await expect(viewSwitch).toHaveAttribute('aria-pressed', 'false');
    await expect(filterButton).toHaveCount(0);
    await expect(overview).toHaveCount(0);
    await expect(rows.filter({ hasText: laterRoot })).toHaveCount(1);
    await expect(rows.filter({ hasText: threadReply })).toHaveCount(0);

    // The room with an agent opens as Compact cards in List, with no active filter chips.
    await openRoom(page, agentRoomId);
    const compactView = page.locator('[data-compact-room-view]');
    await expect(compactView).toBeVisible({ timeout: 60_000 });
    await expect(viewSwitch).toHaveAttribute('aria-pressed', 'true');
    await expect(overview.locator('[data-layout-option="list"]')).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    await expect(overview.locator('[data-thread-count]')).toBeVisible();
    await expect(overview.locator('[data-time-filter-button]')).toBeVisible();
    const chips = overview.locator('[data-active-filter-chips]');
    const visibility = await openFilterFacet(overview, 'Visibility');
    await expect(chips).toHaveCount(0);
    await expect(visibility.getByRole('button', { name: 'Open', pressed: true })).toBeVisible();
    await closeFilterPopover(overview);
    if (SCREENSHOT) await page.screenshot({ path: `${SCREENSHOT}/V3-agent-room-toolbar.png` });
    await testInfo.attach('unified toolbar', {
      body: await page.screenshot(),
      contentType: 'image/png',
    });

    // Hiding the default toolbar does not imply a user-chosen filter.
    const hiddenFiltersDot = page.locator('[data-hidden-filters-dot]');
    await filterButton.click();
    await expect(overview).toHaveCount(0);
    await expect(hiddenFiltersDot).toHaveCount(0);
    await filterButton.click();

    // A chosen filter keeps applying while the toolbar is hidden, and reload preserves both.
    await enableUnreadOnly(overview);
    const filters = overview.locator('[data-filters-button]');
    await expect(filters).toHaveAccessibleName('Filters 1');
    await expect(hiddenFiltersDot).toHaveCount(0);
    await filterButton.click();
    await expect(overview).toHaveCount(0);
    await expect(hiddenFiltersDot).toBeVisible();
    await expect(filterButton).toHaveAccessibleName('Thread filters (active)');
    await page.reload();
    await expect(compactView).toBeVisible({ timeout: 120_000 });
    await expect(filterButton).toHaveAttribute('aria-pressed', 'false');
    await expect(overview).toHaveCount(0);
    await expect(hiddenFiltersDot).toBeVisible();
    await filterButton.click();
    await expect(filterButton).toHaveAttribute('aria-pressed', 'true');
    await expect(hiddenFiltersDot).toHaveCount(0);
    await openFilterFacet(overview, 'Visibility');
    const unreadChip = chips.getByRole('button', { name: 'Remove filter: Unread only' });
    await expect(unreadChip).toBeVisible();
    await unreadChip.click();
    await expect(chips).toHaveCount(0);

    // With an agent too, the view switch goes from Compact to Threads (roots with their thread
    // chips, the filter bar above them), not to Classic, which would show the reply in the room.
    await viewSwitch.click();
    await expect(viewSwitch).toHaveAttribute('aria-pressed', 'false');
    await expect(compactView).toHaveCount(0);
    await expect(rows.filter({ hasText: `Please check the logs ${stamp}` })).toHaveCount(1, {
      timeout: 60_000,
    });
    await expect(rows.filter({ hasText: 'The logs look fine.' })).toHaveCount(0);
    await expect(overview).toBeVisible();
    await expect(filterButton).toHaveAttribute('aria-pressed', 'true');
    await viewSwitch.click();
    await expect(compactView).toBeVisible();
    await expect(viewSwitch).toHaveAttribute('aria-pressed', 'true');
  });
});
