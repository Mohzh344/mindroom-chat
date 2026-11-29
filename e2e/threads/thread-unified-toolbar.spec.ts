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
  registerAgentAccount,
  sendRoomMessage,
  sendStateEvent,
} from '../helpers/matrix';
import { closeFilterPopover, openFilterFacet, selectThreadLayout } from '../helpers/threadOverview';

const SHOTS = process.env.UNIFIED_TOOLBAR_SHOTS;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const CARD = 'button[data-thread-root-id]';

// Tuwunel reserves the send endpoint's `ts` parameter for appservices. Keep real Matrix events
// and receipts, but age the fixture's message timestamps on their way to the browser, including
// copies in thread bundles. A fixed UTC noon makes Today independent of when the suite runs.
const setFixtureTime = async (page: Page, now: Date, timestamps: Map<string, number>) => {
  const ageMessages = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    const event = value as Record<string, unknown>;
    const ts = typeof event.event_id === 'string' ? timestamps.get(event.event_id) : undefined;
    if (ts !== undefined && typeof event.origin_server_ts === 'number') event.origin_server_ts = ts;
    Object.values(event).forEach(ageMessages);
  };
  await page.clock.setFixedTime(now);
  await page.route('**/_matrix/client/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (
      url.origin !== HOMESERVER ||
      request.method() !== 'GET' ||
      !/\/(sync|messages|threads|event|context|relations)(\/|$)/.test(url.pathname)
    ) {
      await route.continue();
      return;
    }
    const response = await route.fetch({ timeout: 60_000 }).catch(() => undefined);
    if (!response) {
      await route.abort().catch(() => {});
      return;
    }
    if (!response.ok()) {
      await route.fulfill({ response });
      return;
    }
    const json: unknown = await response.json();
    ageMessages(json);
    await route.fulfill({ response, json });
  });
};

const openRoom = async (page: Page) => {
  const reader = await registerDisposableUser(
    `toolbar_${randomUUID().slice(0, 8)}`,
    'toolbar-spec-password'
  );
  const agent = await registerAgentAccount(HOMESERVER, 'garden');
  const roomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: 'Community garden',
    invite: [agent.userId],
  });
  await joinRoom(HOMESERVER, agent.accessToken, roomId);
  await matrixFetch(HOMESERVER, `/profile/${encodeURIComponent(agent.userId)}/displayname`, {
    method: 'PUT',
    accessToken: agent.accessToken,
    body: JSON.stringify({ displayname: 'Garden Helper' }),
  });
  const now = new Date();
  now.setUTCHours(12, 0, 0, 0);
  const timestamps = new Map<string, number>();
  const seed = async (
    title: string,
    reply: string,
    age: number,
    tag: string,
    state?: 'read' | 'done'
  ) => {
    const root = await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
      msgtype: 'm.text',
      body: title,
    });
    const replyId = await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
      msgtype: 'm.text',
      body: reply,
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: root,
        'm.in_reply_to': { event_id: root },
        is_falling_back: true,
      },
    });
    const ts = now.getTime() - age;
    timestamps.set(root, ts - 1000);
    timestamps.set(replyId, ts);
    const tagThread = (name: string) =>
      sendStateEvent(
        HOMESERVER,
        reader.accessToken,
        roomId,
        'com.mindroom.thread.tags',
        JSON.stringify([root, name]),
        {
          set_by: reader.userId,
          set_at: new Date(ts).toISOString(),
        }
      );
    await tagThread(tag);
    if (state === 'done') await tagThread('resolved');
    if (state === 'read') {
      await matrixFetch(
        HOMESERVER,
        `/rooms/${encodeURIComponent(roomId)}/receipt/m.read/${encodeURIComponent(replyId)}`,
        {
          method: 'POST',
          accessToken: reader.accessToken,
          body: JSON.stringify({ thread_id: root }),
        }
      );
    }
    return root;
  };
  const older = await seed(
    'Draft a planting guide',
    'The seed list is ready to check.',
    8 * DAY_MS,
    'planning'
  );
  const done = await seed(
    'Order new garden labels',
    'The labels have arrived.',
    3 * HOUR_MS,
    'supplies',
    'done'
  );
  const read = await seed(
    'Price a new watering can',
    'There are two options at the shop.',
    2 * HOUR_MS,
    'supplies',
    'read'
  );
  const today = await seed(
    'Plan the potting bench',
    'The sketches are ready for review.',
    HOUR_MS,
    'supplies'
  );
  await setFixtureTime(page, now, timestamps);
  await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  const overview = page.locator('[data-room-thread-overview]');
  const toolbar = overview.getByRole('toolbar');
  const compact = page.locator(COMPACT_VIEW);
  await expectCompactCardCount(compact, 3, { timeout: 60_000 });
  await expect(toolbar.locator('[data-layout-option="list"]')).toHaveAttribute(
    'aria-pressed',
    'true'
  );
  const storedFilters = () =>
    page.evaluate(
      (key) => localStorage.getItem(key),
      `mindroom.roomThreadFilter:${encodeURIComponent(reader.userId)}:${encodeURIComponent(roomId)}`
    );
  return { overview, toolbar, compact, older, today, done, read, storedFilters };
};

const expectCardOrder = (scope: Locator, ...ids: string[]) =>
  expect
    .poll(() =>
      scope
        .locator(CARD)
        .evaluateAll((cards) => cards.map((card) => card.getAttribute('data-thread-root-id')))
    )
    .toEqual(ids);

const expectTimeBands = async (scope: Locator, ...rows: string[]) => {
  await expect(scope.locator('[data-time-band]')).toHaveText(['Today', 'Older']);
  await expect
    .poll(() =>
      scope
        .locator(`[data-compact-section], [data-time-band], ${CARD}`)
        .evaluateAll((items) =>
          items.map(
            (item) =>
              item.getAttribute('data-compact-section') ??
              item.getAttribute('data-time-band') ??
              item.getAttribute('data-thread-root-id')
          )
        )
    )
    .toEqual(rows);
};

const tabAcrossOlderDivider = async (
  page: Page,
  scope: Locator,
  older: string,
  previous: string
) => {
  const olderCard = scope.locator(`[data-thread-root-id="${older}"]`);
  await olderCard.focus();
  await page.keyboard.press('Shift+Tab');
  // The previous card can have its own actions. The divider is not a separate Tab stop.
  await expect(scope.locator(`[data-scroll-anchor="${previous}"] :focus`)).toHaveCount(1);
  await page.keyboard.press('Tab');
  await expect(olderCard).toBeFocused();
};

const shot = async (page: Page, name: string, panelOpen = false) => {
  if (!SHOTS) return;
  await page.mouse.move(0, 0);
  // Blurring a non-modal panel would dismiss it.
  if (!panelOpen) await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect(page.getByTestId('client-sync-status')).toBeHidden();
  await page.screenshot({ path: `${SHOTS}/after-${name}.png`, animations: 'disabled' });
};

test.use({ locale: 'en-US', timezoneId: 'UTC', serviceWorkers: 'block', reducedMotion: 'reduce' });
test.describe.configure({ timeout: 180_000 });

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No disposable homeserver at ${HOMESERVER}`);
});

test('unified Compact toolbar controls the list, workflow layouts and filter chips', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { overview, toolbar, compact, older, today, done, read, storedFilters } =
    await openRoom(page);
  const chips = overview.locator('[data-active-filter-chips]');
  const chip = (label: string) =>
    chips.getByRole('button', { name: `Remove filter: ${label}`, exact: true });
  const stats = toolbar.locator('[data-thread-count]');
  const statsPanel = toolbar.locator('[data-info-popover]');
  const time = toolbar.locator('[data-time-filter-button]');
  const timePanel = toolbar.locator('[data-time-filter-popover]');
  const filters = toolbar.locator('[data-filters-button]');
  const sort = toolbar.locator('button[data-sort-by]');
  const freeze = toolbar.locator('[data-thread-sort-freeze]');
  const doneCard = compact.locator(`[data-thread-root-id="${done}"]`);
  const todayRows = ['today', today, read, 'older', older];

  await test.step('List starts without chips; stats returns focus on Escape', async () => {
    await expect(chips).toHaveCount(0);
    await stats.click();
    await expect(statsPanel.getByText('Showing 3 of 4', { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(statsPanel).toHaveCount(0);
    await expect(stats).toBeFocused();
    await expectTimeBands(compact, ...todayRows);
    await tabAcrossOlderDivider(page, compact, older, read);
    await shot(page, 'list');
  });

  await test.step('Group and Columns show folded Done without changing List filters', async () => {
    await expect(sort).toHaveAttribute('data-sort-direction', 'desc');
    await sort.click();
    await expect(sort).toHaveAttribute('data-sort-direction', 'asc');
    await expectCardOrder(compact, older, read, today);
    await expect(freeze).toHaveAttribute('aria-pressed', 'false');
    await freeze.click();
    await expect(freeze).toHaveAttribute('aria-pressed', 'true');
    const saved = await storedFilters();
    expect(saved).not.toBeNull();

    await selectThreadLayout(toolbar, 'group');
    await expect(sort).toHaveCount(0);
    await expect(freeze).toHaveCount(0);
    await expect(compact.locator('[data-compact-section="done"] button')).toHaveAttribute(
      'aria-expanded',
      'false'
    );
    await expect(doneCard).toHaveCount(0);
    await expectTimeBands(compact, 'needsYou', ...todayRows, 'done');
    await tabAcrossOlderDivider(page, compact, older, read);
    await shot(page, 'group');
    expect(await storedFilters()).toBe(saved);

    await selectThreadLayout(toolbar, 'columns');
    await expect(sort).toHaveCount(0);
    await expect(freeze).toHaveCount(0);
    const needsYou = compact.locator('[data-compact-column="needsYou"]');
    const doneRail = compact.locator('[data-compact-column-rail="done"]');
    await expect(doneRail).toHaveAttribute('aria-expanded', 'false');
    await expect(doneCard).toHaveCount(0);
    await expectTimeBands(needsYou, ...todayRows);
    await tabAcrossOlderDivider(page, needsYou, older, read);
    await shot(page, 'columns');
    await doneRail.click();
    await expect(doneCard).toBeVisible();
    expect(await storedFilters()).toBe(saved);

    await selectThreadLayout(toolbar, 'list');
    await expect(sort).toHaveAttribute('data-sort-direction', 'asc');
    await expect(freeze).toBeVisible();
    await expectCardOrder(compact, older, read, today);
    await expect(chips).toHaveCount(0);
    expect(await storedFilters()).toBe(saved);
  });

  await test.step('Time presets and custom days filter by activity and are removable', async () => {
    await time.click();
    await expect(timePanel.getByRole('button', { name: 'Any time', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    await shot(page, 'time-popover', true);
    await timePanel.getByRole('button', { name: 'Today (24h)', exact: true }).click();
    await expect(time).toHaveText('24h');
    await expect(time).toHaveAccessibleName('Time: Today (24h)');
    await expect(chip('Time: Today (24h)')).toBeVisible();
    await expectCardOrder(compact, read, today);

    await time.click();
    await timePanel.getByRole('spinbutton', { name: 'Custom days' }).fill('9');
    await timePanel.getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(time).toHaveText('9d');
    await expect(time).toHaveAccessibleName('Time: Last 9 days');
    await expectCardOrder(compact, older, read, today);
    await chip('Time: Last 9 days').click();
    await expect(time).toHaveAccessibleName('Time');
    await expect(chips).toHaveCount(0);
  });

  await test.step('Tag search and Visibility combine, with badges and a shared Clear', async () => {
    const tags = await openFilterFacet(toolbar, 'Tags');
    await expect(tags.getByRole('tablist')).toHaveAttribute('aria-orientation', 'vertical');
    await expect(tags.locator('[data-tag-option="planning"]')).toBeVisible();
    await tags.getByRole('searchbox', { name: 'Search tags' }).fill('supp');
    await expect(tags.locator('[data-tag-option="planning"]')).toHaveCount(0);
    await tags.locator('[data-tag-option="supplies"]').click();
    await expect(tags.getByRole('tab', { name: 'Tags 1', exact: true })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    await expect(filters).toHaveAccessibleName('Filters 1');
    await expectCardOrder(compact, read, today);

    const visibility = await openFilterFacet(toolbar, 'Visibility');
    await visibility
      .getByRole('group', { name: 'Status' })
      .getByRole('button', { name: 'All' })
      .click();
    await expect(doneCard).toBeVisible();
    await visibility.getByRole('button', { name: 'Unread', exact: true }).click();
    await expect(
      visibility.getByRole('tab', { name: 'Visibility 2', exact: true })
    ).toHaveAttribute('aria-selected', 'true');
    await expect(filters).toHaveAccessibleName('Filters 3');
    await expectCardOrder(compact, done, today);
    await expect(chip('Tag: supplies')).toBeVisible();
    await expect(chip('Include Done')).toBeVisible();
    await expect(chip('Unread only')).toBeVisible();
    if (SHOTS) {
      await shot(page, 'visibility-popover', true);
      await openFilterFacet(toolbar, 'Tags');
      await shot(page, 'filters-popover', true);
    }
    await closeFilterPopover(toolbar);

    await chip('Tag: supplies').click();
    await expect(filters).toHaveAccessibleName('Filters 2');
    await expect(chip('Tag: supplies')).toHaveCount(0);
    await expectCardOrder(compact, older, done, today);
    await chips.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(filters).toHaveAccessibleName('Filters');
    await expect(chips).toHaveCount(0);
    await expectCardOrder(compact, today, read, older);
  });
});

const expectInsideViewport = async (panel: Locator) => {
  await expect(panel).toBeVisible();
  await expect
    .poll(() =>
      panel.evaluate((el) => {
        const { left, right, top, bottom } = el.getBoundingClientRect();
        return left >= 0 && right <= window.innerWidth && top >= 0 && bottom <= window.innerHeight;
      })
    )
    .toBe(true);
};

test.describe('375 px', () => {
  test.use({ viewport: { width: 375, height: 844 }, hasTouch: true, isMobile: true });

  test('the phone toolbar fits and its grouped chips scroll on one row', async ({ page }) => {
    const { overview, toolbar } = await openRoom(page);
    await expectInsideViewport(toolbar);
    await expect
      .poll(() => toolbar.evaluate((bar) => bar.scrollWidth - bar.clientWidth))
      .toBeLessThanOrEqual(0);
    await toolbar.locator('[data-thread-count]').click();
    await expectInsideViewport(toolbar.locator('[data-info-popover]'));
    await page.keyboard.press('Escape');
    await expect(toolbar.locator('[data-info-popover]')).toHaveCount(0);
    await toolbar.locator('[data-time-filter-button]').click();
    await expectInsideViewport(toolbar.locator('[data-time-filter-popover]'));
    await page.keyboard.press('Escape');
    await expect(toolbar.locator('[data-time-filter-popover]')).toHaveCount(0);
    const filters = await openFilterFacet(toolbar, 'Visibility');
    await expectInsideViewport(filters);
    await expect(filters.getByRole('tablist')).toHaveAttribute('aria-orientation', 'horizontal');
    await closeFilterPopover(toolbar);
    await shot(page, 'narrow');

    await openFilterFacet(toolbar, 'Visibility');
    await filters.locator('[data-visibility-option="resolved:any"]').tap();
    await filters.locator('[data-visibility-option="unread:include"]').tap();
    const tags = await openFilterFacet(toolbar, 'Tags');
    await tags.locator('[data-tag-option="planning"]').tap();
    await tags.locator('[data-tag-option="supplies"]').tap();
    const people = await openFilterFacet(toolbar, 'People');
    const personOptions = people.locator('[data-person-option]');
    await expect(personOptions).toHaveCount(2);
    await personOptions.first().tap();
    await personOptions.last().tap();
    await closeFilterPopover(toolbar);

    const strip = overview.getByRole('group', { name: 'Active thread filters', exact: true });
    await expect(strip.getByRole('button', { name: 'Remove filter: Tags (2)' })).toBeVisible();
    await expect(strip.getByRole('button', { name: 'Remove filter: People (2)' })).toBeVisible();
    await strip.getByRole('button', { name: 'Tags (2)', exact: true }).tap();
    await expect(tags.getByRole('tab', { name: 'Tags 2', exact: true })).toBeFocused();
    await closeFilterPopover(toolbar);
    await strip.getByRole('button', { name: 'People (2)', exact: true }).tap();
    await expect(people.getByRole('tab', { name: 'People 2', exact: true })).toBeFocused();
    await closeFilterPopover(toolbar);

    const { centers, scrolls, documentWidth } = await strip.evaluate((el) => {
      const centers = Array.from(el.querySelectorAll('button'), (button) => {
        const { top, height } = button.getBoundingClientRect();
        return top + height / 2;
      });
      el.scrollLeft = el.scrollWidth;
      return {
        centers,
        scrolls: el.scrollLeft > 0 && ['auto', 'scroll'].includes(getComputedStyle(el).overflowX),
        documentWidth: document.documentElement.scrollWidth,
      };
    });
    expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(1);
    expect(scrolls).toBe(true);
    expect(documentWidth).toBeLessThanOrEqual(375);

    await strip.getByRole('button', { name: 'Save filter', exact: true }).tap();
    await expectInsideViewport(filters);
    await expect(filters.getByRole('tab', { name: 'Saved', exact: true })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    const name = filters.getByRole('textbox', { name: 'View name', exact: true });
    await expect(name).toBeFocused();
    await name.press('Escape');
    await expect(filters).toHaveCount(0);
    await expect(toolbar.locator('[data-filters-button]')).toBeFocused();
  });
});
