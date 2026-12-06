import { expect, test, type CDPSession, type Locator, type Page } from '@playwright/test';
import { ALL_THEME_NAMES } from '../../src/app/preferences/themeNames';

const cardGeometry = (page: Page) =>
  page.locator('[data-thread-root-id]').evaluateAll((cards) =>
    cards.map((card) => {
      const rect = (element: Element | null) => element!.getBoundingClientRect();
      const style = getComputedStyle(card);
      const contentLeft =
        rect(card).left +
        Number.parseFloat(style.borderLeftWidth) +
        Number.parseFloat(style.paddingLeft);
      const contentRight =
        rect(card).right -
        Number.parseFloat(style.borderRightWidth) -
        Number.parseFloat(style.paddingRight);
      const [titleRow, previewRow] = Array.from(card.children);
      const title = titleRow!.firstElementChild!;
      const preview = previewRow!.firstElementChild!;
      const metadata = card.querySelector('[data-compact-card-metadata="true"]');
      const menu = card.parentElement!.querySelector('[aria-label="More options"]');
      return {
        contentLeft,
        contentRight,
        titleLeft: rect(title).left,
        previewLeft: rect(preview).left,
        previewRight: rect(preview).right,
        previewHasCount: previewRow!.querySelector('[data-compact-card-reply-count]') !== null,
        metadataCenter: (rect(metadata).top + rect(metadata).bottom) / 2,
        menuCenter: (rect(menu).top + rect(menu).bottom) / 2,
      };
    })
  );

test('compact cards give the title and preview the full width on a phone', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto('/e2e/fixtures/compact-thread-cards.html');
  await page.locator('body[data-fixture-ready="true"]').waitFor();

  const cards = await cardGeometry(page);
  expect(cards).toHaveLength(6);
  cards.forEach((card) => {
    // No reserved unread gutter: title and preview start at the content edge.
    expect(Math.abs(card.titleLeft - card.contentLeft)).toBeLessThanOrEqual(1);
    expect(Math.abs(card.previewLeft - card.contentLeft)).toBeLessThanOrEqual(1);
    // Neither the reply count nor the touch menu button narrows the preview.
    expect(card.previewHasCount).toBe(false);
    expect(Math.abs(card.previewRight - card.contentRight)).toBeLessThanOrEqual(1);
    // The menu button sits on the last row.
    expect(Math.abs(card.menuCenter - card.metadataCenter)).toBeLessThanOrEqual(1);
  });

  // Unread threads are marked by an accent edge, not a dot.
  const unread = page.locator('[data-thread-unread="true"]');
  await expect(unread).toHaveCount(2);
  await expect(unread.first()).not.toHaveCSS('box-shadow', 'none');
  await expect(page.locator('[data-thread-root-id]:not([data-thread-unread])').first()).toHaveCSS(
    'box-shadow',
    'none'
  );
  await page.screenshot({ path: testInfo.outputPath('compact-thread-cards-phone.png') });

  // A resolver name wider than the row ends in an ellipsis inside the card, on the row's shown line.
  const byline = await page
    .locator('[data-compact-card-resolution-byline="true"] span')
    .last()
    .evaluate((label) => {
      label.textContent = `Resolved by ${'A very long display name '.repeat(6)}`;
      const card = label.closest<HTMLElement>('[data-thread-root-id]')!;
      const style = getComputedStyle(card);
      const row = card
        .querySelector('[data-compact-card-metadata="true"]')!
        .getBoundingClientRect();
      const labelBox = label.getBoundingClientRect();
      return {
        onShownLine: labelBox.top >= row.top - 1 && labelBox.bottom <= row.bottom + 1,
        clipped: label.scrollWidth > label.clientWidth,
        textOverflow: getComputedStyle(label).textOverflow,
        labelRight: label.getBoundingClientRect().right,
        contentRight:
          card.getBoundingClientRect().right -
          Number.parseFloat(style.borderRightWidth) -
          Number.parseFloat(style.paddingRight),
      };
    });
  expect(byline.onShownLine).toBe(true);
  expect(byline.clipped).toBe(true);
  expect(byline.textOverflow).toBe('ellipsis');
  expect(byline.labelRight).toBeLessThanOrEqual(byline.contentRight);
});

test('provider badges fit at the trailing avatar corner on a 375px phone in either direction', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 900 });
  await page.goto('/e2e/fixtures/compact-thread-cards.html');
  const cards = page.locator('[data-thread-root-id]');
  const badge = '[data-compact-card-model-badge="true"]';
  await expect(cards.nth(0).locator(badge)).toHaveAttribute('data-model-provider', 'anthropic');
  await expect(cards.nth(1).locator(badge)).toHaveCount(1);
  await expect(cards.nth(2).locator(badge)).toHaveAttribute('data-model-provider', 'openai');
  await expect(cards.nth(3).locator(badge)).toHaveCount(0);

  for (const dir of ['ltr', 'rtl']) {
    await page.evaluate((direction) => {
      document.documentElement.dir = direction;
    }, dir);
    const corners = await cards
      .nth(2)
      .locator(badge)
      .evaluate((mark, direction) => {
        const frame = mark.parentElement!.getBoundingClientRect();
        const badgeBox = mark.getBoundingClientRect();
        const card = mark.closest('[data-thread-root-id]')!.getBoundingClientRect();
        return {
          width: badgeBox.width,
          overhang: direction === 'rtl' ? frame.left - badgeBox.left : badgeBox.right - frame.right,
          clearance: card.bottom - badgeBox.bottom,
        };
      }, dir);
    expect(corners.width).toBeCloseTo(14);
    expect(corners.overhang).toBeCloseTo(2);
    expect(corners.clearance).toBeGreaterThan(2);
  }
});

// Three writers, tags and a plugin's pull request chips on each card once squeezed the tags to
// blank ovals and pushed the reply count under the menu button.
test("a phone card's last row shows each mark whole or not at all, clear of the menu", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto('/e2e/fixtures/compact-thread-cards.html?crowded=1&theme=dark');
  await page.locator('body[data-fixture-ready="true"]').waitFor();

  const cards = await page.locator('[data-thread-root-id]').evaluateAll((cards) =>
    cards.map((card) => {
      const metadata = card.querySelector('[data-compact-card-metadata="true"]')!;
      const row = metadata.getBoundingClientRect();
      const count = card.querySelector('[data-compact-card-reply-count]')!.getBoundingClientRect();
      const menu = card
        .parentElement!.querySelector('[aria-label="More options"]')!
        .getBoundingClientRect();
      const marks = Array.from(
        metadata.querySelectorAll('.thread-tag-pill, [data-fixture-plugin-chips]')
      ).map((mark) => {
        const rect = mark.getBoundingClientRect();
        // Shown means painted: a mark on the hidden line is clipped, so its middle hits the card.
        const hit = document.elementFromPoint(
          (rect.left + rect.right) / 2,
          (rect.top + rect.bottom) / 2
        );
        // A tag clips its label, not its pill; the plugin's chips clip their group.
        const clipper = mark.matches('.thread-tag-pill') ? mark.firstElementChild! : mark;
        return {
          plugin: mark.matches('[data-fixture-plugin-chips]'),
          inRow: rect.top >= row.top - 1 && rect.bottom <= row.bottom + 1,
          shown: hit !== null && mark.contains(hit),
          squeezed: clipper.scrollWidth > clipper.clientWidth + 1,
          right: rect.right,
        };
      });
      const scheduled = card.querySelector('[aria-label^="Next task"]') !== null;
      return { countRight: count.right, menuLeft: menu.left, marks, scheduled };
    })
  );
  expect(cards).toHaveLength(5);
  cards.forEach(({ countRight, menuLeft, marks }) => {
    expect(countRight).toBeLessThan(menuLeft);
    marks.forEach((mark) => {
      // Only a mark on the row's line is painted.
      expect(mark.shown).toBe(mark.inRow);
      if (!mark.shown) return;
      expect(mark.squeezed).toBe(false);
      expect(mark.right).toBeLessThan(countRight);
    });
  });
  // The pull request chips come first, so each card keeps them, but for one whose long schedule
  // leaves no room: the marks give way before the stats.
  cards
    .filter(({ scheduled }) => !scheduled)
    .forEach(({ marks }) =>
      expect(marks.filter((mark) => mark.plugin).map((mark) => mark.shown)).toEqual([true])
    );
  expect(cards.filter(({ scheduled }) => scheduled)).toHaveLength(1);
  // No keyboard on a phone, so Find anything names no shortcut.
  await expect(page.getByRole('button', { name: 'Find anything' }).locator('kbd')).toBeHidden();
  await page.screenshot({ path: testInfo.outputPath('compact-thread-cards-crowded-phone.png') });
});

type TouchPoint = { x: number; y: number };
const dragTouch = async (touch: CDPSession, points: TouchPoint[], { release = true } = {}) => {
  const [first, ...rest] = points;
  await touch.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ ...first!, id: 1 }],
  });
  for (const point of rest) {
    await touch.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ ...point, id: 1 }],
    });
  }
  if (release) await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
};

const dragPath = (from: TouchPoint, dx: number, dy: number) =>
  Array.from({ length: 9 }, (_, step) => ({
    x: from.x + (dx * step) / 8,
    y: from.y + (dy * step) / 8,
  }));

test.describe('compact card swipe', () => {
  test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 500 } });

  test('the card list holds the one touch-action, and nothing in a card has its own', async ({
    page,
  }) => {
    await page.goto('/e2e/fixtures/compact-thread-cards.html');
    await page.locator('body[data-fixture-ready="true"]').waitFor();
    // One on every card costs WebKit on iOS a touch region a card (CompactCardSwipe.css.ts).
    const list = page.locator('[data-compact-room-view="true"] > div').first();
    await expect(list).toHaveCSS('touch-action', 'pan-y pinch-zoom');
    await expect(list.locator('[data-thread-root-id]')).toHaveCount(6);
    expect(
      await list.evaluate(
        (element) =>
          [...element.querySelectorAll('*')].filter(
            (child) => getComputedStyle(child).touchAction !== 'auto'
          ).length
      )
    ).toBe(0);
  });

  test('a touch swipe toward the start resolves a card and leaves taps and scrolling alone', async ({
    page,
  }, testInfo) => {
    await page.goto('/e2e/fixtures/compact-thread-cards.html');
    await page.locator('body[data-fixture-ready="true"]').waitFor();
    const touch = await page.context().newCDPSession(page);
    const card = page.locator('[data-thread-root-id="$thread-2"]');
    const bounds = await card.boundingBox();
    if (!bounds) throw new Error('Card has no bounds');
    const y = bounds.y + bounds.height / 2;
    const across = (fromX: number, toX: number, atY = y) =>
      Array.from({ length: 9 }, (_, step) => ({ x: fromX + ((toX - fromX) * step) / 8, y: atY }));
    const notResolved = async () => {
      await expect(card).not.toHaveAttribute('data-attention-state', 'resolved');
      await expect(page.locator('[data-compact-card-swipe="action"]')).toHaveCount(0);
    };

    // A short swipe springs back.
    await dragTouch(touch, across(bounds.x + bounds.width - 30, bounds.x + bounds.width - 90));
    await notResolved();

    // A touch that starts at the screen edge belongs to the edge swipe.
    await dragTouch(touch, across(385, 150));
    await notResolved();

    // Past the threshold the strip arms; letting go resolves the card.
    await dragTouch(touch, across(bounds.x + bounds.width - 30, bounds.x + 60), { release: false });
    await expect(page.locator('[data-compact-card-swipe="action"]')).toHaveAttribute(
      'data-armed',
      'true'
    );
    await page.screenshot({ path: testInfo.outputPath('compact-card-swipe-armed.png') });
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(card).toHaveAttribute('data-attention-state', 'resolved');
    await expect(page.locator('[data-compact-card-swipe="action"]')).toHaveCount(0);
    await expect(page.locator('body')).not.toHaveAttribute('data-opened-thread');

    // The same swipe on a resolved card reopens it.
    await dragTouch(touch, across(bounds.x + bounds.width - 30, bounds.x + 60));
    await expect(card).not.toHaveAttribute('data-attention-state', 'resolved');

    // A vertical drag still scrolls the list and resolves nothing.
    const view = page.locator('[data-compact-room-view="true"]');
    await view.evaluate((element) => {
      element.style.height = '300px';
    });
    const box = await view.boundingBox();
    if (!box) throw new Error('View has no bounds');
    await dragTouch(
      touch,
      Array.from({ length: 13 }, (_, step) => ({
        x: box.x + box.width / 2,
        y: box.y + box.height * 0.75 - step * 15,
      }))
    );
    await expect.poll(() => view.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    await notResolved();

    // A tap still opens the thread.
    await card.tap();
    await expect(page.locator('body')).toHaveAttribute('data-opened-thread', '$thread-2');
    await touch.detach();
  });

  test('an overflowing Columns board pans from a card in either direction without swiping it', async ({
    page,
  }) => {
    // At 50% zoom, 420px clears the Columns minimum but cannot fit three open columns.
    await page.setViewportSize({ width: 420, height: 500 });
    await page.goto('/e2e/fixtures/compact-thread-cards.html?columns=1');
    await page.locator('body[data-fixture-ready="true"]').waitFor();
    const board = page.locator('[data-compact-columns-board]');
    const bodies = board.locator('[data-compact-column-body]');
    await expect(bodies).toHaveCount(3);
    const horizontalOverflow = () => board.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(await horizontalOverflow()).toBeGreaterThan(1);
    expect(
      await bodies.evaluateAll((els) => els.map((el) => getComputedStyle(el).touchAction))
    ).toEqual(['auto', 'auto', 'auto']);

    const touch = await page.context().newCDPSession(page);
    const card = board.locator('[data-thread-root-id="$thread-24"]');
    const cardCenter = async (target: Locator) => {
      const box = await target.boundingBox();
      if (!box) throw new Error('Card has no bounds');
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    };
    const scrollLeft = () => board.evaluate((el) => el.scrollLeft);
    const swipeAction = board.locator('[data-compact-card-swipe="action"]');

    await dragTouch(touch, dragPath(await cardCenter(card), -145, 0), { release: false });
    await expect.poll(scrollLeft).toBeGreaterThan(0);
    await expect(swipeAction).toHaveCount(0);
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    const scrolled = await scrollLeft();
    await dragTouch(touch, dragPath(await cardCenter(card), 145, 0));
    await expect.poll(scrollLeft).toBeLessThan(scrolled);
    await expect(card).not.toHaveAttribute('data-attention-state', 'resolved');
    await expect(swipeAction).toHaveCount(0);

    const column = bodies.first();
    expect(await column.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0);
    const box = await column.boundingBox();
    if (!box) throw new Error('Column body has no bounds');
    // Chromium consumes a tap during a fling. Wait for native scrolling to finish before folding.
    await column.evaluate((el) => {
      el.addEventListener('scrollend', () => el.setAttribute('data-scroll-settled', 'true'), {
        once: true,
      });
    });
    await dragTouch(
      touch,
      dragPath({ x: box.x + box.width / 2, y: box.y + box.height * 0.75 }, 0, -150)
    );
    await expect.poll(() => column.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await expect(column).toHaveAttribute('data-scroll-settled', 'true');

    // Folding the middle column makes the board fit, so card swipes are available again.
    await board.locator('[data-compact-column-header="working"]').tap();
    await expect(board.locator('[data-compact-column-rail="working"]')).toBeVisible();
    await expect.poll(horizontalOverflow).toBeLessThanOrEqual(1);
    await expect(column).toHaveCSS('touch-action', 'pan-y pinch-zoom');
    const fittingCard = board.locator('[data-thread-root-id="$thread-25"]');
    await dragTouch(touch, dragPath(await cardCenter(fittingCard), -145, 0));
    await expect(fittingCard).toHaveAttribute('data-attention-state', 'resolved');
    await touch.detach();
  });

  test('a pinch over an armed card resolves nothing', async ({ page }) => {
    await page.goto('/e2e/fixtures/compact-thread-cards.html');
    await page.locator('body[data-fixture-ready="true"]').waitFor();
    const touch = await page.context().newCDPSession(page);
    const card = page.locator('[data-thread-root-id="$thread-2"]');
    const bounds = await card.boundingBox();
    if (!bounds) throw new Error('Card has no bounds');
    const y = bounds.y + bounds.height / 2;
    const swipeFinger = (x: number) => ({ id: 1, x, y });

    // The swipe arms, then that finger holds still while a second one lands away from the card
    // and pinches: the pinch changes the page zoom, and the card lets go of its swipe.
    const start = bounds.x + bounds.width - 30;
    await touch.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [swipeFinger(start)],
    });
    for (let step = 1; step <= 8; step += 1) {
      // eslint-disable-next-line no-await-in-loop
      await touch.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [swipeFinger(start + ((bounds.x + 60 - start) * step) / 8)],
      });
    }
    await expect(page.locator('[data-compact-card-swipe="action"]')).toHaveAttribute(
      'data-armed',
      'true'
    );
    const held = swipeFinger(bounds.x + 60);
    await touch.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [held, { id: 2, x: 200, y: 480 }],
    });
    await touch.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [held, { id: 2, x: 200, y: 440 }],
    });
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

    await expect(page.locator('[data-compact-card-swipe="action"]')).toHaveCount(0);
    await expect(card).not.toHaveAttribute('data-attention-state', 'resolved');
    await touch.detach();
  });
});

const laterFixture = '/e2e/fixtures/compact-thread-cards.html?later=1';
const beforeLater = process.env.TRIGGER_LATER_BEFORE === '1';
const phonePalettes = new Set(['light', 'dark', 'matcha', 'catppuccinLatte', 'orange']);
const shotPalettes = new Set(['light', 'dark', 'matcha', 'orange']);

for (const theme of ALL_THEME_NAMES) {
  test(`Later card grid: resting, unread and accessible in ${theme}`, async ({
    page,
  }, testInfo) => {
    test.skip(
      beforeLater && !shotPalettes.has(theme),
      'Only the comparison palettes need before shots'
    );
    await page.setViewportSize({ width: phonePalettes.has(theme) ? 390 : 800, height: 920 });
    await page.goto(`${laterFixture}&theme=${theme}`);
    const cards = page.locator('[data-thread-root-id]');
    await expect(cards).toHaveCount(8);
    if (shotPalettes.has(theme)) {
      await page.screenshot({
        path: testInfo.outputPath(`${beforeLater ? 'before' : 'after'}-card-grid-${theme}.png`),
      });
    }
    if (beforeLater) return;

    const neutral = await cards.last().evaluate((card) => getComputedStyle(card).backgroundColor);
    for (const index of [3, 4]) {
      const card = cards.nth(index);
      await expect(card).toHaveCSS('background-color', neutral);
      await expect(card).not.toHaveCSS('box-shadow', 'none');
      await expect(card.locator('[data-compact-card-later-badge]')).toHaveAttribute(
        'data-compact-card-later-badge',
        index === 3 ? 'scheduled' : 'trigger'
      );
    }
    await expect(cards.nth(1)).not.toHaveCSS('background-color', neutral);
    await expect(cards.nth(2)).toHaveCSS(
      'background-color',
      await cards.nth(1).evaluate((card) => getComputedStyle(card).backgroundColor)
    );
    await expect(cards.nth(0).locator('[data-compact-card-later-badge]')).toHaveCount(0);
    await expect(cards.nth(0).locator('[data-thread-snoozed]')).toBeVisible();
    await expect(cards.nth(5).locator('[data-compact-card-resolved-badge]')).toHaveCount(1);
    await expect(cards.nth(5).locator('[data-compact-card-later-badge]')).toHaveCount(0);
    const both = cards.nth(6);
    await expect(both.locator('[data-compact-card-later-badge]')).toHaveAttribute(
      'data-compact-card-later-badge',
      'scheduled'
    );
    await expect(both.getByRole('img', { name: /Next task/ })).toBeVisible();
    await expect(both.locator('[data-thread-triggers]')).toHaveAttribute(
      'title',
      /documentation project/
    );

    // Measure the painted preview after compositing its opacity over the tinted card surface.
    const { previewContrast, badgeContrast } = await cards.nth(2).evaluate((card) => {
      const preview = getComputedStyle(card.querySelector('[data-compact-card-preview]')!);
      const rgb = (color: string) => (color.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
      const luminance = (channels: number[]) =>
        channels.reduce((sum, channel, index) => {
          const s = channel / 255;
          return (
            sum +
            ([0.2126, 0.7152, 0.0722][index] ?? 0) *
              (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4)
          );
        }, 0);
      const background = rgb(getComputedStyle(card).backgroundColor);
      const alpha = Number(preview.opacity);
      const foreground = rgb(preview.color).map(
        (channel, index) => alpha * channel + (1 - alpha) * (background[index] ?? 0)
      );
      const contrast = (first: number[], second: number[]) => {
        const levels = [luminance(first), luminance(second)];
        return (Math.max(...levels) + 0.05) / (Math.min(...levels) + 0.05);
      };
      const badge = getComputedStyle(card.querySelector('[data-compact-card-model-badge]')!);
      return {
        previewContrast: contrast(background, foreground),
        badgeContrast: contrast(rgb(badge.backgroundColor), rgb(badge.color)),
      };
    });
    expect(previewContrast).toBeGreaterThanOrEqual(4.5);
    expect(badgeContrast).toBeGreaterThanOrEqual(3);
    for (const index of [0, 1, 5, 7]) {
      const ringMatchesCard = await cards
        .nth(index)
        .evaluate((card) =>
          getComputedStyle(
            card.querySelector('[data-compact-card-model-badge]')!
          ).boxShadow.includes(getComputedStyle(card).backgroundColor)
        );
      expect(ringMatchesCard).toBe(true);
    }
    if (phonePalettes.has(theme)) {
      const { indicatorRight, menuLeft } = await both.evaluate((card) => ({
        indicatorRight: card
          .querySelector('[data-compact-card-reply-count]')!
          .getBoundingClientRect().right,
        menuLeft: card
          .parentElement!.querySelector('[aria-label="More options"]')!
          .getBoundingClientRect().left,
      }));
      expect(indicatorRight).toBeLessThan(menuLeft);
    }
  });
}
