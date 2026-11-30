import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { COMPACT_VIEW, expectCompactCardCount } from '../helpers/compactCards';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  joinRoom,
  matrixFetch,
  sendRoomMessage,
  sendThreadInRoom,
  type MatrixSession,
  type ThreadFixture,
} from '../helpers/matrix';
import { setRoomCompact } from '../helpers/roomViewSwitch';
import { closeFilterPopover, openFilterFacet, threadOverview } from '../helpers/threadOverview';

const IGNORED_ACCOUNT_DATA = 'io.mindroom.client.ignored_threads';
const SYNC_TIMEOUT = 30_000;
const cardOf = (list: Locator, { rootId }: ThreadFixture) =>
  list.locator(`button[data-thread-root-id="${rootId}"]`);
const openThread = (page: Page, roomPath: string, rootId: string) =>
  page.goto(`${roomPath}?threadId=${encodeURIComponent(rootId)}`);

const openRoom = async (page: Page) => {
  const run = randomUUID().slice(0, 8);
  const password = randomUUID();
  const [reader, peer] = await Promise.all([
    registerDisposableUser(`ignore_reader_${run}`, password),
    registerDisposableUser(`ignore_peer_${run}`, password),
  ]);
  const roomId = await createRoom(HOMESERVER, peer.accessToken, {
    name: 'Neighborhood bulletin board',
    invite: [reader.userId],
  });
  await joinRoom(HOMESERVER, reader.accessToken, roomId);
  const seed = (rootBody: string, replyBody: string) =>
    sendThreadInRoom(HOMESERVER, peer.accessToken, roomId, { rootBody, replyBody });
  const garden = await seed('Plant the spring peas', 'The seed packets are on the shelf.');
  const bakery = await seed('Bake a batch of rye rolls', 'The dough is ready for shaping.');
  const workshop = await seed('Sand the oak bookends', 'The edges are already rounded.');

  await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
  const roomPath = `/home/${encodeURIComponent(roomId)}/`;
  await page.goto(roomPath);
  await setRoomCompact(page, true);
  const list = page.locator(COMPACT_VIEW);
  await expectCompactCardCount(list, 3, { timeout: 60_000 });
  await expect(cardOf(list, garden)).toBeVisible();
  await expect(cardOf(list, bakery)).toBeVisible();
  await expect(cardOf(list, workshop)).toBeVisible();
  return { reader, peer, roomId, roomPath, list, garden, bakery, workshop };
};

const ignoreFromMenu = async (page: Page, card: Locator) => {
  const options = card.locator('..').getByRole('button', { name: 'Thread options', exact: true });
  await card.hover();
  await options.click();
  await page
    .getByRole('menu', { name: 'Thread options', exact: true })
    .getByRole('menuitem', { name: 'Not for me', exact: true })
    .click();
  await expect(card).toHaveCount(0);
};

const ignoredVisibility = async (overview: Locator, count: number) =>
  (await openFilterFacet(overview, 'Visibility')).getByRole('group', {
    name: `Ignored (${count})`,
    exact: true,
  });

const visibilityLabels = { exclude: 'Hide', any: 'Show', include: 'Only' };
const visibilityOption = (row: Locator, value: keyof typeof visibilityLabels) =>
  row
    .getByRole('button', { name: visibilityLabels[value], exact: true })
    .and(row.locator(`[data-visibility-option="ignored:${value}"]`));

const expectSavedIgnores = (reader: MatrixSession, roomId: string, ...roots: string[]) =>
  expect
    .poll(
      async () => {
        const data = await matrixFetch<{ rooms?: Record<string, Record<string, unknown>> }>(
          HOMESERVER,
          `/user/${encodeURIComponent(reader.userId)}/account_data/${IGNORED_ACCOUNT_DATA}`,
          { accessToken: reader.accessToken }
        ).catch((error: unknown) => {
          if (error instanceof Error && error.message.startsWith('Matrix API 404 ')) return;
          throw error;
        });
        return Object.keys(data?.rooms?.[roomId] ?? {}).sort();
      },
      { message: 'Saved personal ignores for the room', timeout: SYNC_TIMEOUT }
    )
    .toEqual(roots.sort());

test.use({
  viewport: { width: 1280, height: 800 },
  locale: 'en-US',
  serviceWorkers: 'block',
  reducedMotion: 'reduce',
});
test.describe.configure({ timeout: 180_000 });

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No disposable homeserver at ${HOMESERVER}`);
});

test('personal ignores support hover Undo, reload, room filters, and All threads', async ({
  page,
}) => {
  const { reader, roomId, roomPath, list, garden, bakery, workshop } = await openRoom(page);
  const overview = threadOverview(page.getByRole('main'));
  const gardenCard = cardOf(list, garden);
  const bakeryCard = cardOf(list, bakery);

  await test.step('Undo a hover ignore, then save a menu ignore and reload', async () => {
    await gardenCard.hover();
    const ignore = gardenCard.locator('..').locator('[data-compact-thread-ignore="true"]');
    await expect(ignore).toHaveAccessibleName('Not for me');
    await ignore.click();
    await expect(gardenCard).toHaveCount(0);
    const notice = page.locator('[data-thread-ignore-undo="true"]');
    await expect(notice).toContainText('Thread ignored — wakes on @mention or reply');
    const undo = notice.locator('[data-thread-ignore-undo-button="true"]');
    await expect(undo).toHaveAccessibleName('Undo');
    await undo.click();
    await expect(gardenCard).toBeVisible();
    await expect(notice).toHaveCount(0);

    await ignoreFromMenu(page, bakeryCard);
    await expectSavedIgnores(reader, roomId, bakery.rootId);
    await page.reload();
    await expectCompactCardCount(list, 2, { timeout: 60_000 });
    await expect(gardenCard).toBeVisible();
    await expect(bakeryCard).toHaveCount(0);
  });

  await test.step('Inspect the ignored count and switch between Hide, Show, and Only', async () => {
    await overview.locator('[data-thread-count]').click();
    const count = overview.locator('[data-info-popover]').getByText('Ignored', { exact: true });
    await expect(count.locator('..').getByText('1', { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(overview.locator('[data-info-popover]')).toHaveCount(0);

    const visibility = await ignoredVisibility(overview, 1);
    await expect(visibilityOption(visibility, 'exclude')).toHaveAttribute('aria-pressed', 'true');
    await visibilityOption(visibility, 'any').click();
    await expectCompactCardCount(list, 3, { timeout: SYNC_TIMEOUT });
    await expect(bakeryCard).toBeVisible();
    const chips = overview.locator('[data-filters-popover] [data-active-filter-chips]');
    await expect(
      chips.getByRole('button', { name: 'Remove filter: Show ignored', exact: true })
    ).toBeVisible();
    await visibilityOption(visibility, 'include').click();
    await expectCompactCardCount(list, 1, { timeout: SYNC_TIMEOUT });
    await expect(bakeryCard).toBeVisible();
    await expect(gardenCard).toHaveCount(0);
    await chips.getByRole('button', { name: 'Remove filter: Only ignored', exact: true }).click();
    await closeFilterPopover(overview);
    await expectCompactCardCount(list, 2, { timeout: SYNC_TIMEOUT });
    await expect(gardenCard).toBeVisible();
    await expect(bakeryCard).toHaveCount(0);
  });

  await test.step('All threads respects the ignore; Stop ignoring makes it visible by default', async () => {
    await page.goto('/threads/');
    const all = page.getByRole('main').locator('[data-space-threads-list]');
    await expect(cardOf(all, workshop)).toBeVisible({ timeout: SYNC_TIMEOUT });
    await expect(cardOf(all, bakery)).toHaveCount(0);
    await ignoreFromMenu(page, cardOf(all, garden));
    await ignoreFromMenu(page, cardOf(all, workshop));
    const empty = page.locator('[data-space-threads-empty="all-ignored"]');
    await expect(empty.getByText('All threads are ignored', { exact: true })).toBeVisible();
    await empty.getByRole('button', { name: 'Show ignored', exact: true }).click();
    await expect(cardOf(all, bakery)).toBeVisible({ timeout: SYNC_TIMEOUT });
    await expect(cardOf(all, workshop)).toBeVisible();
    await expectSavedIgnores(reader, roomId, bakery.rootId, garden.rootId, workshop.rootId);

    await openThread(page, roomPath, bakery.rootId);
    const banner = page.locator('[data-thread-context-banner]');
    const ignored = banner.locator('[data-thread-ignored="true"]');
    await expect(ignored).toBeVisible({ timeout: SYNC_TIMEOUT });
    const unignore = banner.locator('[data-thread-unignore="true"]');
    await expect(unignore).toHaveAccessibleName('Stop ignoring');
    await unignore.click();
    await expect(ignored).toHaveCount(0);
    await expectSavedIgnores(reader, roomId, garden.rootId, workshop.rootId);
    await page.goto(roomPath);
    await expect(bakeryCard).toBeVisible({ timeout: SYNC_TIMEOUT });
  });
});

test('room mentions and ordinary replies stay ignored; direct mentions and my replies wake threads', async ({
  page,
}) => {
  const { reader, peer, roomId, roomPath, list, garden, bakery } = await openRoom(page);
  const overview = threadOverview(page.getByRole('main'));
  const gardenCard = cardOf(list, garden);
  await ignoreFromMenu(page, gardenCard);
  await ignoreFromMenu(page, cardOf(list, bakery));
  await expectSavedIgnores(reader, roomId, garden.rootId, bakery.rootId);

  const reply = (body: string, mentions?: { room: true } | { user_ids: string[] }) =>
    sendRoomMessage(HOMESERVER, peer.accessToken, roomId, {
      msgtype: 'm.text',
      body,
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: garden.rootId,
        is_falling_back: true,
        'm.in_reply_to': { event_id: garden.replyId },
      },
      ...(mentions && { 'm.mentions': mentions }),
    });
  const preview = gardenCard.locator('[data-compact-card-preview]');
  const visibility = await ignoredVisibility(overview, 2);
  await visibilityOption(visibility, 'include').click();
  await closeFilterPopover(overview);

  // A new preview in Only ignored proves the client saw the reply without waking the thread.
  const roomMention = 'The pea trellis is ready.';
  await reply(`@room ${roomMention}`, { room: true });
  await expect(preview).toContainText(roomMention, { timeout: SYNC_TIMEOUT });
  const ordinary = 'The soil is ready for planting.';
  await reply(ordinary);
  await expect(preview).toContainText(ordinary, { timeout: SYNC_TIMEOUT });
  await expectSavedIgnores(reader, roomId, garden.rootId, bakery.rootId);

  await ignoredVisibility(overview, 2);
  await visibilityOption(visibility, 'exclude').click();
  await closeFilterPopover(overview);
  await expect(gardenCard).toHaveCount(0);
  const directMention = 'Could you bring the watering can?';
  await reply(directMention, { user_ids: [reader.userId] });
  await expect(preview).toContainText(directMention, { timeout: SYNC_TIMEOUT });
  await expectSavedIgnores(reader, roomId, bakery.rootId);

  await openThread(page, roomPath, bakery.rootId);
  const thread = page.getByTestId('thread-column');
  const ignored = thread.locator('[data-thread-ignored="true"]');
  await expect(ignored).toBeVisible({ timeout: SYNC_TIMEOUT });
  const ownReply = 'I will bring the rye rolls to the picnic.';
  await thread.locator('[data-editable-name="RoomInput"]').fill(ownReply);
  await thread.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(
    thread.locator('[data-message-item][data-message-id^="$"]').getByText(ownReply, { exact: true })
  ).toBeVisible({ timeout: SYNC_TIMEOUT });
  await expect(ignored).toHaveCount(0);
  await expectSavedIgnores(reader, roomId);
  await page.goto(roomPath);
  await expect(cardOf(list, bakery)).toBeVisible({ timeout: SYNC_TIMEOUT });
});
