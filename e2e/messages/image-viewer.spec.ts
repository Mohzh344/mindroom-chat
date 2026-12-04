import { expect, test, type Locator, type Page } from '@playwright/test';

async function transform(image: Locator) {
  return image.evaluate((element) => {
    const matrix = new DOMMatrix(getComputedStyle(element).transform);
    return { scale: matrix.a, x: matrix.e, y: matrix.f };
  });
}

test.describe('image viewer header on phones', { tag: '@webkit' }, () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 4,
  });

  for (const mode of ['single', 'paged']) {
    test(`a long ${mode} caption truncates without squashing the close button`, async ({
      page,
    }) => {
      const caption =
        'Panoramic view of alpine lakes surrounded by snow-capped granite peaks and pine forests at sunrise';
      const single = mode === 'single' ? '&single' : '';
      await page.goto(
        `/e2e/fixtures/image-viewer.html?phone&theme=dark${single}&alt=${encodeURIComponent(caption)}`
      );

      const header = page.locator('[data-image-viewer] header');
      const title = header.getByText(caption, { exact: true });
      const close = header.getByRole('button', { name: 'Close', exact: true });
      const svg = close.locator('svg');
      await svg.waitFor({ state: 'visible' });
      await page.evaluate(() => document.fonts.ready);

      const box = (await close.boundingBox())!;
      const svgBox = (await svg.boundingBox())!;
      const widths = (element: Element) => ({
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
      });
      const headerWidths = await header.evaluate(widths);
      const titleWidths = await title.evaluate(widths);

      expect(box.width).toBeGreaterThanOrEqual(24);
      expect(Math.abs(box.width - box.height)).toBeLessThanOrEqual(1);
      expect(svgBox.width).toBeGreaterThanOrEqual(15);
      expect(Math.abs(svgBox.width - svgBox.height)).toBeLessThanOrEqual(1);
      expect(headerWidths.scrollWidth).toBeLessThanOrEqual(headerWidths.clientWidth);
      expect(titleWidths.scrollWidth).toBeGreaterThan(titleWidths.clientWidth);
      await expect(close).toHaveCSS('flex-shrink', '0');
      await expect(header.getByText('2 / 3', { exact: true })).toHaveCount(
        mode === 'paged' ? 1 : 0
      );
    });
  }
});

test.describe('image viewer touch gestures', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('pinch, continue dragging with one finger, and start another drag', async ({ page }) => {
    await page.goto('/e2e/fixtures/image-viewer.html');
    const image = page.getByRole('img', { name: 'Test image' });
    await expect(image).toBeVisible();
    const session = await page.context().newCDPSession(page);
    const touch = async (
      type: 'touchStart' | 'touchMove' | 'touchEnd',
      points: [number, number, number][]
    ) => {
      await session.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: points.map(([id, x, y]) => ({ id, x, y })),
      });
    };

    await touch('touchStart', [[1, 150, 400]]);
    await touch('touchStart', [
      [1, 150, 400],
      [2, 250, 400],
    ]);
    await touch('touchMove', [
      [1, 100, 400],
      [2, 300, 400],
    ]);
    await expect.poll(async () => (await transform(image)).scale).toBeCloseTo(2);
    // CDP touchEnd lists the fingers being lifted, not the remaining touches.
    await touch('touchEnd', [[2, 300, 400]]);
    const before = await transform(image);
    await touch('touchMove', [[1, 150, 440]]);
    await expect.poll(async () => (await transform(image)).x).toBeCloseTo(before.x + 50);
    await expect.poll(async () => (await transform(image)).y).toBeCloseTo(before.y + 40);
    await expect(image).toHaveCSS('transition-duration', '0s');
    await touch('touchEnd', []);

    await touch('touchStart', [[3, 200, 450]]);
    await touch('touchMove', [[3, 170, 420]]);
    await touch('touchEnd', []);
    await expect.poll(async () => (await transform(image)).x).toBeCloseTo(before.x + 20);
    await expect.poll(async () => (await transform(image)).y).toBeCloseTo(before.y + 10);
    expect(await page.evaluate(() => window.visualViewport?.scale)).toBe(1);

    await page.getByText('200%', { exact: true }).click();
    await expect.poll(() => transform(image)).toEqual({ scale: 1, x: 0, y: 0 });
  });
});

test.describe('image viewer left-edge close on phones', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  /** One finger from `fromX` to `toX` at mid-height, in moves of 16 px as a finger makes them. */
  const swipe = async (page: Page, fromX: number, toX: number) => {
    const session = await page.context().newCDPSession(page);
    const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', x?: number) =>
      session.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: x === undefined ? [] : [{ id: 1, x, y: 420 }],
      });
    await send('touchStart', fromX);
    for (let x = fromX + 16; x <= toX; x += 16) await send('touchMove', x);
    await send('touchEnd');
    await session.detach();
  };
  const state = (page: Page) => page.locator('#viewer-state');

  test('a swipe from the left edge closes it, and does not also step back', async ({ page }) => {
    await page.goto('/e2e/fixtures/image-viewer.html?phone');
    await expect(page.getByRole('img', { name: 'Test image' })).toBeVisible();
    await swipe(page, 4, 200);
    await expect(state(page)).toHaveText('closed 1');
    await expect(page.locator('[data-image-viewer]')).toHaveCount(0);
  });

  test('a swipe away from the edge still steps, and zoomed in an edge drag pans', async ({
    page,
  }) => {
    await page.goto('/e2e/fixtures/image-viewer.html?phone');
    await expect(page.getByRole('img', { name: 'Test image' })).toBeVisible();
    await swipe(page, 120, 320);
    await expect(state(page)).toHaveText('open 0');

    await page.getByText('100%', { exact: true }).click();
    await expect(page.getByText('200%', { exact: true })).toBeVisible();
    await swipe(page, 4, 200);
    await expect(state(page)).toHaveText('open 0');
    await expect(page.locator('[data-image-viewer]')).toHaveCount(1);
  });
});

test('mouse dragging follows the cursor at double zoom and releases outside the image', async ({
  page,
}) => {
  await page.goto('/e2e/fixtures/image-viewer.html');
  const image = page.getByRole('img', { name: 'Test image' });
  await page.getByText('100%', { exact: true }).click();
  await expect.poll(async () => (await transform(image)).scale).toBe(2);
  await page.mouse.move(400, 350);
  await page.mouse.down();
  await page.mouse.move(440, 380);
  await expect.poll(async () => (await transform(image)).x).toBe(40);
  await expect.poll(async () => (await transform(image)).y).toBe(30);
  await expect(image).toHaveCSS('transition-duration', '0s');
  await page.mouse.move(440, 5);
  await page.mouse.up();
  const released = await transform(image);
  await page.mouse.move(500, 300);
  await expect.poll(() => transform(image)).toEqual(released);
});

test('ctrl with the wheel zooms toward the cursor, which the hint tells of', async ({ page }) => {
  await page.goto('/e2e/fixtures/image-viewer.html');
  const image = page.getByRole('img', { name: 'Test image' });
  await expect(image).toBeVisible();
  // Measured once laid out at its decoded size, which a cold dev server can lag behind.
  await image.evaluate((element: HTMLImageElement) => element.decode());
  // Chromium plays a Mac on a Mac, where the viewer names the command key.
  const key = process.platform === 'darwin' ? '⌘' : 'Ctrl';
  const hint = page.getByText(`${key} + scroll to zoom`, { exact: true });
  await expect(hint).toBeVisible();

  const start = (await image.boundingBox())!;
  const cursor = { x: start.x + start.width * 0.25, y: start.y + start.height * 0.75 };
  // Where the cursor sits on the picture, as a share of its width and height.
  const spot = async () => {
    const box = (await image.boundingBox())!;
    return [(cursor.x - box.x) / box.width, (cursor.y - box.y) / box.height];
  };
  await page.mouse.move(cursor.x, cursor.y);
  await page.keyboard.down('ControlOrMeta');
  await page.mouse.wheel(0, -100);
  await page.mouse.wheel(0, -100);
  await page.keyboard.up('ControlOrMeta');

  await expect.poll(async () => (await transform(image)).scale).toBeCloseTo(1.4);
  await expect.poll(async () => (await spot())[0]).toBeCloseTo(0.25, 2);
  await expect.poll(async () => (await spot())[1]).toBeCloseTo(0.75, 2);
  await expect(hint).toBeHidden();
});

test('desktop dark viewer modal has no glass rim and keeps its borders', async ({ page }) => {
  await page.goto('/e2e/fixtures/image-viewer.html?theme=dark');
  const dialog = page.getByRole('dialog', { name: 'Test image' });
  await expect(dialog).toBeVisible();
  expect(await dialog.evaluate((element) => getComputedStyle(element, '::before').content)).toBe(
    'none'
  );
  await expect(dialog).toHaveCSS('backdrop-filter', 'none');
  await expect(dialog).toHaveCSS('border-top-width', '1px');
  await expect(dialog).toHaveCSS('border-top-style', 'solid');

  const header = dialog.locator('header');
  await expect(header).toHaveCSS('border-bottom-width', '1px');
  await expect(header).toHaveCSS('border-bottom-style', 'solid');
  await expect(header).not.toHaveAttribute('data-glass-flat');
});
