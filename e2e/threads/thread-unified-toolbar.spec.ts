import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { COMPACT_VIEW, expectCompactCardCount } from '../helpers/compactCards';
import { createRoom } from '../helpers/createRoom';
import { seedSettings } from '../helpers/designChoices';
import {
  contrastRatio,
  pixelDifference,
  sampleScreenshot,
  type Rgba,
} from '../helpers/glassVisual';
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
import {
  closeFilterPopover,
  openFilterFacet,
  openFilters,
  saveCurrentThreadFilter,
  selectThreadLayout,
} from '../helpers/threadOverview';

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

const openRoom = async (page: Page, cleanupEligible = false) => {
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
    (cleanupEligible ? 35 : 8) * DAY_MS,
    'planning',
    cleanupEligible ? 'read' : undefined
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

// Compare the real resolved card's blurred transition with its edge through tint alone.
const expectFrostedCard = async (page: Page, panel: Locator, card: Locator) => {
  const panelBox = (await panel.boundingBox())!;
  const cardBox = (await card.boundingBox())!;
  const x = panelBox.x + panelBox.width / 2;
  const bottom = Math.floor(cardBox.y + cardBox.height);
  const points = [
    { x, y: cardBox.y + cardBox.height / 2 },
    { x, y: panelBox.y + panelBox.height - 24 },
    ...Array.from({ length: 17 }, (_, i) => ({ x, y: bottom - 8 + i })),
  ];
  // Keep the focused control in the focus tree so the popover stays open.
  const style = await page.addStyleTag({
    content: '[data-filters-popover] > * { opacity: 0 !important; }',
  });
  try {
    await expect(panel).not.toHaveCSS('backdrop-filter', 'none');
    const [overCard, overPage, ...frostedEdge] = await sampleScreenshot(page, points);
    const green = ([r, g, b]: Rgba) => g - (r + b) / 2;
    expect(green(overCard!), 'the card contributes green to the glass').toBeGreaterThan(
      green(overPage!)
    );
    await style.evaluate((element) => {
      element.textContent += '[data-filters-popover] { backdrop-filter: none !important; }';
    });
    await expect(panel).toHaveCSS('backdrop-filter', 'none');
    const strongestEdge = (edge: Rgba[]) =>
      Math.max(...edge.slice(1).map((pixel, i) => pixelDifference(edge[i]!, pixel)));
    await expect
      .poll(async () => strongestEdge((await sampleScreenshot(page, points)).slice(2)), {
        message: 'glass softens the card edge',
      })
      .toBeGreaterThan(strongestEdge(frostedEdge));
  } finally {
    await style.evaluate((element) => element.parentNode?.removeChild(element));
  }
};

const expectLayoutPill = async (layouts: Locator, controlHeight: number) => {
  await expect
    .poll(async () => {
      const { aligned, fullHeight, colors } = await layouts.evaluate((track, expectedHeight) => {
        const pill = track.querySelector(':scope > [aria-hidden=true]')!;
        const pressed = track.querySelector('[aria-pressed=true]')!;
        const { x, y, width, height } = pill.getBoundingClientRect();
        const button = pressed.getBoundingClientRect();
        const rail = track.getBoundingClientRect();
        const pillStyle = getComputedStyle(pill);
        // Normalize computed rgb() and color(srgb ...) without sampling the page's contents.
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const ctx = canvas.getContext('2d')!;
        const rgba = (css: string): Rgba => {
          ctx.clearRect(0, 0, 1, 1);
          ctx.fillStyle = css;
          ctx.fillRect(0, 0, 1, 1);
          const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
          return [r!, g!, b!, a! / 255];
        };
        return {
          aligned: Math.abs(x - button.x) < 1 && Math.abs(width - button.width) < 1,
          fullHeight: y === rail.y && height === expectedHeight && height === rail.height,
          colors: {
            rim: rgba(pillStyle.borderInlineStartColor),
            fill: rgba(pillStyle.backgroundColor),
            track: rgba(getComputedStyle(track).backgroundColor),
            ink: rgba(getComputedStyle(pressed).color),
          },
        };
      }, controlHeight);
      return {
        aligned,
        fullHeight,
        rimContrast: contrastRatio(colors.rim, colors.track) >= 3,
        textContrast: contrastRatio(colors.ink, colors.fill) >= 4.5,
      };
    })
    .toEqual({ aligned: true, fullHeight: true, rimContrast: true, textContrast: true });
};

const expectCoarseTouchHeight = (button: Locator) =>
  expect
    .poll(() =>
      button.evaluate((el) => {
        const { x, y, width, height } = el.getBoundingClientRect();
        // Probe just inside both ends of a centered 44 px hit target, not its visual border.
        return [-21.5, 21.5].map((offset) =>
          el.contains(document.elementFromPoint(x + width / 2, y + height / 2 + offset))
        );
      })
    )
    .toEqual([true, true]);

test.use({ locale: 'en-US', timezoneId: 'UTC', serviceWorkers: 'block', reducedMotion: 'reduce' });
test.describe.configure({ timeout: 180_000 });

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No disposable homeserver at ${HOMESERVER}`);
});

test.afterEach(async ({ page }) => {
  // A long-poll sync can still be in flight when Playwright disposes its response.
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('unified Compact toolbar controls the list, workflow layouts and filter chips', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { overview, toolbar, compact, older, today, done, read, storedFilters } =
    await openRoom(page);
  const filtersPanel = overview.locator('[data-filters-popover]');
  const chips = filtersPanel.locator('[data-active-filter-chips]');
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

  await test.step('the neutral pill sits flush with every segment in either direction', async () => {
    const layouts = toolbar.getByRole('group', { name: 'Thread layout' });
    for (const direction of ['ltr', 'rtl']) {
      await layouts.evaluate((el, dir) => el.setAttribute('dir', dir), direction);
      for (const layout of ['list', 'group', 'columns'] as const) {
        await selectThreadLayout(toolbar, layout);
        await expectLayoutPill(layouts, 32);
      }
    }
    await layouts.evaluate((el) => el.removeAttribute('dir'));
    await selectThreadLayout(toolbar, 'list');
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
    await expect(filters).toHaveAccessibleName('Filters');
    await openFilters(toolbar);
    await expect(chip('Time: Today (24h)')).toBeVisible();
    await closeFilterPopover(toolbar);
    await expectCardOrder(compact, read, today);

    await time.click();
    await timePanel.getByRole('spinbutton', { name: 'Custom days' }).fill('9');
    await timePanel.getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(time).toHaveText('9d');
    await expect(time).toHaveAccessibleName('Time: Last 9 days');
    await expectCardOrder(compact, older, read, today);
    await openFilters(toolbar);
    await chip('Time: Last 9 days').press('Enter');
    await expect(filtersPanel.getByRole('tab', { selected: true })).toBeFocused();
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
    await expectFrostedCard(page, filtersPanel, doneCard);
    if (SHOTS) {
      await shot(page, 'visibility-popover', true);
      await openFilterFacet(toolbar, 'Tags');
      await shot(page, 'filters-popover', true);
    }
    await expect(filtersPanel.getByRole('button', { name: 'Clear facet filters' })).toHaveCount(0);
    await chip('Tag: supplies').click();
    await expect(filters).toHaveAccessibleName('Filters 2');
    await expect(chip('Tag: supplies')).toHaveCount(0);
    await expectCardOrder(compact, older, done, today);
    await filtersPanel.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(filtersPanel.getByRole('tab', { selected: true })).toBeFocused();
    await expect(filters).toHaveAccessibleName('Filters');
    await expect(chips).toHaveCount(0);
    await expectCardOrder(compact, today, read, older);
  });
});

test('Filters stays glassy and the layout pill stays legible in dark mode', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await seedSettings(page, { useSystemTheme: false, themeId: 'dark-theme' });
  const { toolbar, compact, done } = await openRoom(page);
  await expect(page.locator('body')).toHaveClass(/\bdark-theme\b/);
  await expectLayoutPill(toolbar.getByRole('group', { name: 'Thread layout' }), 32);
  const filters = await openFilterFacet(toolbar, 'Visibility');
  await filters.locator('[data-visibility-option="resolved:any"]').click();
  await filters.locator('[data-visibility-option="unread:include"]').click();
  await expect(compact.locator(`[data-thread-root-id="${done}"]`)).toBeVisible();
  await expect(filters).not.toHaveCSS('backdrop-filter', 'none');
  await shot(page, 'dark-visibility-popover', true);
});

test('Compact List keeps collapsed Search on one row with counted and saved filters', async ({
  page,
}) => {
  await seedSettings(page, { isPeopleDrawer: false });
  await page.setViewportSize({ width: 550, height: 800 });
  const { overview, toolbar } = await openRoom(page);
  const trigger = toolbar.locator('[data-filters-button]');
  const search = toolbar.locator('[data-search-toggle]');
  const expectSearchOnRow = async (minWidth: number, maxWidth: number, controlHeight = 28) => {
    await expect(search).toBeVisible();
    await expect(search).toHaveAttribute('aria-expanded', 'false');
    await expect
      .poll(() =>
        toolbar.evaluate(
          (bar, [min, max]) => {
            const { width, height, y } = bar.getBoundingClientRect();
            const searchBox = bar.querySelector('[data-search-toggle]')?.getBoundingClientRect();
            return {
              height,
              searchOffset: (searchBox?.y ?? 0) - y,
              inWidthRange: width >= min && width <= max,
            };
          },
          [minWidth, maxWidth] as const
        )
      )
      .toEqual({ height: controlHeight, searchOffset: 0, inWidthRange: true });
  };
  await expectSearchOnRow(480, 550);

  const tags = await openFilterFacet(toolbar, 'Tags');
  await tags.locator('[data-tag-option="supplies"]').click();
  await closeFilterPopover(toolbar);
  await expect(trigger).toHaveAccessibleName('Filters 1');
  await expectSearchOnRow(480, 550);

  await test.step('the count badge opens Filters without hitting Clear on a tight toolbar', async () => {
    await page.setViewportSize({ width: 687, height: 800 });
    // A long duration makes this row more crowded while keeping a single facet active.
    const time = toolbar.locator('[data-time-filter-button]');
    const timePanel = toolbar.locator('[data-time-filter-popover]');
    await time.click();
    await timePanel.getByRole('spinbutton', { name: 'Custom days' }).fill('3650');
    await timePanel.getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(time).toHaveText('3650d');
    const barWidth = (await toolbar.boundingBox())!.width;
    expect(barWidth).toBeGreaterThan(640);
    expect(barWidth).toBeLessThanOrEqual(650);

    const badge = trigger.getByText('1', { exact: true });
    const clear = toolbar.locator('[data-filters-clear]');
    const box = (await badge.boundingBox())!;
    expect(box.x + box.width).toBeLessThan((await clear.boundingBox())!.x);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect(tags).toBeVisible();
    await expect(trigger).toHaveAccessibleName('Filters 1');
    await closeFilterPopover(toolbar);
    await time.click();
    await timePanel.getByRole('button', { name: 'Any time', exact: true }).click();
  });

  await page.setViewportSize({ width: 580, height: 800 });
  const view = 'Sample view with a long name';
  await saveCurrentThreadFilter(overview, view);
  await closeFilterPopover(toolbar);
  await expect(trigger).toHaveAccessibleName(`Filters ${view}`);
  await expectSearchOnRow(480, 550);

  // With room navigation visible, this viewport leaves about 726 px for the toolbar.
  await page.setViewportSize({ width: 1100, height: 800 });
  await expectSearchOnRow(716, 736, 32);
  const constrainedWidth = (await trigger.locator('..').boundingBox())!.width;

  await page.setViewportSize({ width: 1280, height: 800 });
  await expectSearchOnRow(850, 1280, 32);
  const { width, controlsWidth } = await trigger.evaluate((button) => {
    const pill = button.parentElement!;
    const clear = pill.querySelector('[data-filters-clear]')!;
    const { borderInlineStartWidth, borderInlineEndWidth } = getComputedStyle(pill);
    return {
      width: pill.getBoundingClientRect().width,
      controlsWidth:
        button.getBoundingClientRect().width +
        clear.getBoundingClientRect().width +
        parseFloat(borderInlineStartWidth) +
        parseFloat(borderInlineEndWidth),
    };
  });
  expect(width).toBeGreaterThan(constrainedWidth);
  expect(width).toBeCloseTo(controlsWidth, 1);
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

  test('the phone toolbar stays on one row while chips wrap inside Filters', async ({ page }) => {
    await seedSettings(page, { useSystemTheme: false, themeId: 'light-theme' });
    const { overview, toolbar, compact } = await openRoom(page, true);
    await expect(page.locator('body')).toHaveClass(/\blight-theme\b/);
    const barHeight = (await overview.boundingBox())!.height;
    const expectSingleRow = async () => {
      await expectInsideViewport(toolbar);
      const dimensions = await toolbar.evaluate((bar) => ({
        height: bar.getBoundingClientRect().height,
        widths: [...bar.children].map((child) => Math.round(child.getBoundingClientRect().width)),
        overflow: bar.scrollWidth - bar.clientWidth,
        documentWidth: document.documentElement.scrollWidth,
      }));
      expect(dimensions.height, `control widths: ${dimensions.widths.join(', ')}`).toBe(28);
      expect(dimensions.overflow).toBeLessThanOrEqual(0);
      expect(dimensions.documentWidth).toBeLessThanOrEqual(375);
      expect((await overview.boundingBox())!.height).toBe(barHeight);
    };
    const robot = toolbar.getByRole('button', { name: 'Agents only' });
    await robot.tap();
    await expect(robot).toHaveAttribute('aria-pressed', 'true');
    const toolbarCleanup = toolbar.locator('[data-stale-cleanup-trigger="toolbar"]');
    await expect(toolbarCleanup).toHaveCount(1);
    await expect(toolbarCleanup).toBeHidden();
    await expectSingleRow();
    const review = compact.locator('[data-stale-cleanup-trigger="divider"]');
    await expect(review).toBeVisible();
    await review.tap();
    const cleanupDialog = page.getByRole('dialog', { name: 'Resolve inactive threads' });
    await expect(
      cleanupDialog.getByRole('checkbox', { name: 'Draft a planting guide' })
    ).toBeChecked();
    await cleanupDialog.getByRole('button', { name: 'Close' }).tap();
    await expect(cleanupDialog).toBeHidden();
    const sort = toolbar.locator('[data-sort-by]');
    await expect(sort).toHaveAttribute('data-sort-direction', 'desc');
    await sort.tap();
    await expect(sort).toHaveAttribute('data-sort-direction', 'asc');
    await expect(review).toHaveCount(0);
    await expectSingleRow();
    const threadCount = toolbar.locator('[data-thread-count]');
    await threadCount.tap();
    const info = toolbar.locator('[data-info-popover]');
    await expectInsideViewport(info);
    await info.locator('[data-stale-cleanup-trigger="info-popover"]').tap();
    await expect(info).toHaveCount(0);
    await expect(
      cleanupDialog.getByRole('checkbox', { name: 'Draft a planting guide' })
    ).toBeChecked();
    await cleanupDialog.getByRole('button', { name: 'Close' }).tap();
    await expect(cleanupDialog).toBeHidden();
    await expect(threadCount).toBeFocused();
    await sort.tap();
    await expect(sort).toHaveAttribute('data-sort-direction', 'desc');
    await robot.tap();
    await expect(robot).toHaveAttribute('aria-pressed', 'false');
    await expectSingleRow();
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    const barY = (await toolbar.boundingBox())!.y;
    for (const name of ['For me', 'Agents only', 'Time', 'Search threads', 'List', 'Group']) {
      const button = toolbar.getByRole('button', { name, exact: true });
      const box = await button.boundingBox();
      expect(box, name).toMatchObject({ y: barY, width: 28, height: 28 });
      await expect(button.locator('svg:visible')).toHaveCSS('width', '14px');
      await expectCoarseTouchHeight(button);
    }
    const layouts = toolbar.getByRole('group', { name: 'Thread layout' });
    await expect(layouts.getByRole('button')).toHaveCount(2);
    await expect(layouts).toHaveCSS('width', '56px');
    await expectLayoutPill(layouts, 28);
    const group = layouts.getByRole('button', { name: 'Group' });
    await group.tap();
    await expect(group).toHaveAttribute('aria-pressed', 'true');
    await expectLayoutPill(layouts, 28);
    await selectThreadLayout(toolbar, 'list');
    await toolbar.locator('[data-thread-count]').click();
    await expectInsideViewport(toolbar.locator('[data-info-popover]'));
    await page.keyboard.press('Escape');
    await expect(toolbar.locator('[data-info-popover]')).toHaveCount(0);
    const time = toolbar.locator('[data-time-filter-button]');
    const timePanel = toolbar.locator('[data-time-filter-popover]');
    await time.tap();
    await expectInsideViewport(timePanel);
    await timePanel.getByRole('button', { name: 'Last 7 days', exact: true }).tap();
    await expect(timePanel).toHaveCount(0);
    await expect(time.getByText('7d', { exact: true })).toBeVisible();
    await expectSingleRow();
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
    const trigger = toolbar.locator('[data-filters-button]');
    await expect(trigger).toHaveAccessibleName('Filters 6');
    await expect(overview.locator('[data-active-filter-chips]')).toHaveCount(0);
    await expectSingleRow();
    await openFilters(toolbar);
    await expectInsideViewport(filters);
    expect((await filters.boundingBox())!.y).toBeGreaterThanOrEqual(
      (await overview.boundingBox())!.y + barHeight
    );

    const strip = filters.getByRole('group', { name: 'Active thread filters', exact: true });
    await expect(strip.getByRole('button', { name: 'Remove filter: Tags (2)' })).toBeVisible();
    await expect(strip.getByRole('button', { name: 'Remove filter: People (2)' })).toBeVisible();
    const chipBoxes = await strip
      .locator('[data-active-filter-chip]')
      .evaluateAll((chips) => chips.map((chip) => chip.getBoundingClientRect().height));
    for (const height of chipBoxes) expect(height).toBeLessThanOrEqual(32);
    await openFilterFacet(toolbar, 'Visibility');
    await shot(page, 'phone-filters-popover', true);

    await test.step('the chip header stays pinned while the facet body scrolls', async () => {
      const viewport = page.viewportSize()!;
      await page.setViewportSize({ ...viewport, height: 440 });
      await openFilterFacet(toolbar, 'Visibility');
      await expectInsideViewport(filters);
      const headerY = (await strip.boundingBox())!.y;
      const body = filters.getByRole('tablist').locator('..');
      await expect
        .poll(() =>
          body.evaluate((el) => {
            el.scrollTop = el.scrollHeight;
            return el.scrollTop;
          })
        )
        .toBeGreaterThan(0);
      await expect(strip).toBeVisible();
      expect((await strip.boundingBox())!.y).toBe(headerY);
      await page.setViewportSize(viewport);
    });

    await test.step('the whole popover scrolls when the viewport is short', async () => {
      const viewport = page.viewportSize()!;
      await page.setViewportSize({ ...viewport, height: 300 });
      const tabs = filters.getByRole('tablist');
      expect((await tabs.locator('..').boundingBox())!.height).toBeGreaterThan(0);
      await tabs.getByRole('tab', { name: 'Tags 2', exact: true }).tap();
      await tabs.getByRole('tab', { name: 'Visibility 2', exact: true }).tap();
      const panel = filters.getByRole('tabpanel', { name: 'Visibility 2' });
      expect((await panel.boundingBox())!.height).toBeGreaterThan(0);
      const hideIgnored = panel.locator('[data-visibility-option="ignored:exclude"]');
      await hideIgnored.tap();
      await expect(hideIgnored).toBeInViewport();
      expect(await filters.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
      await page.setViewportSize(viewport);
    });

    await strip.getByRole('button', { name: 'Tags (2)', exact: true }).tap();
    await expect(
      tags.getByRole('tab', { name: 'Tags 2', exact: true, selected: true })
    ).toBeFocused();
    await strip.getByRole('button', { name: 'People (2)', exact: true }).tap();
    await expect(
      people.getByRole('tab', { name: 'People 2', exact: true, selected: true })
    ).toBeFocused();
    const chipRows = await strip
      .locator('[data-active-filter-chip]')
      .evaluateAll((chips) => new Set(chips.map((chip) => chip.getBoundingClientRect().top)).size);
    expect(chipRows).toBeGreaterThan(1);

    await strip.getByRole('button', { name: 'Remove filter: People (2)', exact: true }).tap();
    await expect(strip.getByRole('button', { name: 'People (2)', exact: true })).toHaveCount(0);
    await expect(trigger).toHaveAccessibleName('Filters 4');

    await filters.getByRole('button', { name: 'Save filter', exact: true }).tap();
    await expectInsideViewport(filters);
    await expect(filters.getByRole('tab', { name: 'Saved', exact: true })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    const name = filters.getByRole('textbox', { name: 'View name', exact: true });
    await expect(name).toBeFocused();
    await filters.getByRole('button', { name: 'Clear', exact: true }).tap();
    await expect(strip).toHaveCount(0);
    await expect(filters.getByRole('tab', { name: 'Saved', selected: true })).toBeFocused();
    await expect(time).toHaveAccessibleName('Time');
    await closeFilterPopover(toolbar);

    await time.tap();
    await timePanel.getByRole('button', { name: 'Last 7 days', exact: true }).tap();
    await openFilterFacet(toolbar, 'Tags');
    await filters.locator('[data-tag-option="supplies"]').tap();
    const clear = toolbar.locator('[data-filters-clear]');
    await expect(clear).toHaveAccessibleName('Clear facet filters');
    expect(await clear.boundingBox()).toMatchObject({ width: 26, height: 26 });
    await expectCoarseTouchHeight(clear);
    const { x, y, width } = (await clear.boundingBox())!;
    // The split controls extend their hit area above the painted button on touch.
    await page.touchscreen.tap(x + width / 2, y - 3);
    await expect(filters).toHaveCount(0);
    await expect(clear).toHaveCount(0);
    await expect(trigger).toHaveAccessibleName('Filters');
    await expect(trigger).toBeFocused();
    await expect(time.getByText('7d', { exact: true })).toBeVisible();
    await expectSingleRow();

    await openFilterFacet(toolbar, 'Tags');
    await filters.locator('[data-tag-option="supplies"]').tap();
    const savedName = 'Sample view with a long name';
    await saveCurrentThreadFilter(overview, savedName);
    await closeFilterPopover(toolbar);
    await expect(trigger).toHaveAccessibleName(`Filters ${savedName}`);
    await expect(trigger.getByText(savedName, { exact: true })).toHaveAttribute('title', savedName);
    await expectSingleRow();
  });
});
