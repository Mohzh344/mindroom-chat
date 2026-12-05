import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { joinRoom, sendRoomMessage } from '../helpers/matrix';
import { launchWebKit, WEBKIT_EXECUTABLE } from '../helpers/webkit';
import {
  CHROMIUM_WITH_SCROLLBARS,
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';

const PASSWORD = 'collapse-height-resize-loop-spec-password';
const PHONE = { width: 390, height: 844 };
const REPORT = 'The harbor gauge logged the tide and the berth held through the night.';
let runs = 0;

test.use({ launchOptions: CHROMIUM_WITH_SCROLLBARS });

const seedHarbor = async (engine: string) => {
  const name = `harbor_${engine}_${Date.now().toString(36)}_${runs++}`;
  const reader = await registerDisposableUser(`${name}_reader`, PASSWORD);
  const writer = await registerDisposableUser(`${name}_writer`, PASSWORD);
  const roomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: 'Harbor log',
    invite: [writer.userId],
  });
  await joinRoom(HOMESERVER, writer.accessToken, roomId);
  const post = (body: string, token = writer.accessToken) =>
    sendRoomMessage(HOMESERVER, token, roomId, { msgtype: 'm.text', body });
  for (let index = 1; index <= 64; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await post(`Berth ${index}: lines checked.`, index % 2 === 0 ? reader.accessToken : undefined);
  }
  const tall = await post(
    Array.from({ length: 24 }, (_, index) => `Reading ${index + 1}: ${REPORT}`).join('\n')
  );
  const next = await post('The morning shift checked in.', reader.accessToken);
  await post('The tide is turning.');
  return { reader, roomId, tall, next };
};

const height = (node: Locator) =>
  node.evaluate((element) => element.getBoundingClientRect().height);
const afterPaint = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );

const collapseAtFixedWidth = async (page: Page, engine: string) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  // Chromium reports undelivered ResizeObserver notifications only as window error events.
  await page.addInitScript(() => {
    const errors: string[] = [];
    Object.assign(window, { collapseErrors: errors });
    window.addEventListener('error', (event) => errors.push(event.message));
  });
  const { reader, roomId, tall, next } = await seedHarbor(engine);
  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: reader.username,
    password: PASSWORD,
  });
  await page.evaluate((id) => {
    localStorage.setItem(`roomViewMode:${id}`, JSON.stringify('classic'));
    window.history.pushState(null, '', `/home/${encodeURIComponent(id)}/`);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, roomId);

  const sizer = page.getByTestId('room-virtual-inner');
  const row = sizer.locator(`[data-message-id="${tall}"]`);
  const following = sizer.locator(`[data-message-id="${next}"]`);
  const toggle = row.getByRole('button', { name: /^(Show full message|Show less)$/ });
  const more = row.getByRole('button', { name: 'Show full message', exact: true });
  const less = row.getByRole('button', { name: 'Show less', exact: true });
  await expect(following).toBeInViewport({ timeout: 60_000 });
  await expect(toggle).toBeVisible();
  await afterPaint(page);

  const expandAndCollapse = async () => {
    if ((await toggle.getAttribute('aria-expanded')) === 'false') await more.tap();
    await expect(less).toBeVisible();
    await afterPaint(page);
    const expandedRow = await height(row);
    const expandedSizer = await height(sizer);

    await less.tap();
    await expect(more).toBeVisible();
    // Check the actual height-only change, not just the toggle label.
    await expect.poll(() => height(row)).toBeLessThan(expandedRow - 100);
    await expect.poll(() => height(sizer)).toBeLessThan(expandedSizer - 100);
    await following.scrollIntoViewIfNeeded();
  };
  await expandAndCollapse();
  await expandAndCollapse();
  await afterPaint(page);
  const settledHeight = await height(sizer);
  await expect(sizer).toBeVisible();
  await expect(row).toBeInViewport();
  await expect(following).toBeInViewport();
  await afterPaint(page);
  expect(await height(sizer)).toBe(settledHeight);
  expect(await page.evaluate(() => window.innerWidth)).toBe(PHONE.width);
  await expect(page.getByRole('alert').filter({ hasText: 'Something went wrong.' })).toHaveCount(0);
  expect(pageErrors, 'uncaught page errors').toEqual([]);
  expect(
    await page.evaluate(() => (window as unknown as { collapseErrors: string[] }).collapseErrors),
    'window error events, including ResizeObserver loops'
  ).toEqual([]);
};

const run = async (browser: Browser, baseURL: string | undefined, engine: string) => {
  const context = await browser.newContext({
    viewport: PHONE,
    hasTouch: true,
    isMobile: true,
    baseURL,
  });
  try {
    await collapseAtFixedWidth(await context.newPage(), engine);
  } finally {
    await context.close();
  }
};

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

test('collapsing a tall row at phone width raises no errors (Chromium)', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(180_000);
  await run(browser, baseURL, 'chromium');
});

test('collapsing a tall row at phone width raises no errors (WebKit)', async ({ baseURL }) => {
  test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
  test.setTimeout(180_000);
  const browser = await launchWebKit();
  try {
    await run(browser, baseURL, 'webkit');
  } finally {
    await browser.close();
  }
});
