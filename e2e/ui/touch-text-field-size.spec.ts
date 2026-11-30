import { mkdirSync } from 'node:fs';
import path from 'node:path';
import {
  expect,
  test,
  type Browser,
  type BrowserContextOptions,
  type Locator,
  type Page,
} from '@playwright/test';
import { buildLoginPath } from '../env';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { roomMoreOptions } from '../helpers/roomMenu';
import { setRoomCompact } from '../helpers/roomViewSwitch';
import { launchWebKit, WEBKIT_EXECUTABLE } from '../helpers/webkit';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
  CHROMIUM_WITH_SCROLLBARS,
} from '../helpers/disposableAccounts';

// On a phone (390 by 844, touch), sign-in fields, invite search, and compact thread search keep
// their desktop design sizes below 16 px. The server and command palette fields scale with Page Zoom.
// Checked in Chromium and, when PLAYWRIGHT_WEBKIT_EXECUTABLE names Playwright's
// WebKit, in WebKit. Set TEXT_FIELD_SHOTS=<directory> to save the screens.
const PASSWORD = 'touch-text-field-size-spec-password';
const RUN = Date.now().toString(36);
const SHOTS = process.env.TEXT_FIELD_SHOTS;
const PHONE: BrowserContextOptions = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
};
const DESKTOP: BrowserContextOptions = { viewport: { width: 1280, height: 800 } };
const ROOM = 'Design studio';

test.use({
  launchOptions: CHROMIUM_WITH_SCROLLBARS,
});

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

/** A reader with a room to invite into. */
const seed = async (engine: string) => {
  const username = `ttf_${engine}_${RUN}`;
  const session = await registerDisposableUser(username, PASSWORD);
  const roomId = await createRoom(HOMESERVER, session.accessToken, { name: ROOM });
  return { username, roomId };
};

const fontSize = (field: Locator) =>
  field.evaluate((element) => Number.parseFloat(getComputedStyle(element).fontSize));

const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
};

/**
 * A page in a new context. Chromium on macOS now and then starts a touch context without its touch
 * emulation (a fine pointer that hovers); such a context is replaced, twice at most.
 */
const newPage = async (browser: Browser, options: BrowserContextOptions) => {
  for (let attempt = 1; ; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const context = await browser.newContext(options);
    // eslint-disable-next-line no-await-in-loop
    const page = await context.newPage();
    const coarse = () => matchMedia('(hover: none) and (pointer: coarse)').matches;
    // eslint-disable-next-line no-await-in-loop
    if (!options.hasTouch || (await page.evaluate(coarse))) return { context, page };
    // eslint-disable-next-line no-await-in-loop
    await context.close();
    if (attempt === 3) throw new Error('Phone context did not report a coarse pointer');
    console.log(`context ${attempt} started without touch emulation; replacing it`);
  }
};

const SIGN_IN_FIELDS = ['serverInput', 'usernameInput', 'passwordInput'];

/** Measure and capture the fields before comparing sizes across devices. */
const sizes = async (
  browser: Browser,
  baseURL: string | undefined,
  options: BrowserContextOptions,
  { username, roomId }: Awaited<ReturnType<typeof seed>>,
  name: string
) => {
  const { context, page } = await newPage(browser, { ...options, baseURL });
  try {
    await page.goto(buildLoginPath(HOMESERVER, false));
    const found: Record<string, number> = {};
    for (const field of SIGN_IN_FIELDS) {
      const input = page.locator(`input[name="${field}"]`);
      // eslint-disable-next-line no-await-in-loop
      await expect(input).toBeVisible({ timeout: 30_000 });
      // eslint-disable-next-line no-await-in-loop
      found[field] = await fontSize(input);
    }
    await shot(page, `${name}-sign-in`);
    await loginWithPassword(page, { homeserver: HOMESERVER, username, password: PASSWORD });
    await page.goto(`/home/${encodeURIComponent(roomId)}`);
    await roomMoreOptions(page).click({ timeout: 60_000 });
    await page.getByRole('menuitem', { name: 'Invite', exact: true }).click();
    const invite = page.getByRole('dialog', { name: /^Invite/ });
    const search = invite.getByRole('searchbox');
    await expect(search).toBeVisible();
    found.inviteSearch = await fontSize(search);
    await shot(page, `${name}-invite`);

    await invite.getByRole('button', { name: 'Close', exact: true }).click();
    await setRoomCompact(page, true);
    const toolbar = page.getByRole('toolbar', { name: 'Thread filters' });
    await toolbar.getByRole('button', { name: 'Search threads', exact: true }).click();
    const threadSearch = toolbar.locator('[data-search-input]');
    await expect(threadSearch).toBeVisible();
    found.threadSearch = await fontSize(threadSearch);
    await shot(page, `${name}-thread-search`);
    console.log(`${name}: ${JSON.stringify(found)}`);
    return found;
  } finally {
    await context.close();
  }
};

/** Check the server and command palette fields on a phone whose Page Zoom is 75 %. */
const checkZoomedSize = async (
  browser: Browser,
  baseURL: string | undefined,
  username: string,
  expectedServerSize: number
) => {
  const { context, page } = await newPage(browser, { ...PHONE, baseURL });
  try {
    await page.addInitScript(() => {
      const stored = JSON.parse(localStorage.getItem('settings') ?? '{}') as object;
      localStorage.setItem('settings', JSON.stringify({ ...stored, pageZoom: 75 }));
    });
    await page.goto(buildLoginPath(HOMESERVER, false));
    const input = page.locator('input[name="serverInput"]');
    await expect(input).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(() => fontSize(input), { message: 'Server field follows Page Zoom' })
      .toBe(expectedServerSize);

    await loginWithPassword(page, { homeserver: HOMESERVER, username, password: PASSWORD });
    await page.getByRole('button', { name: 'Find anything', exact: true }).tap();
    const combobox = page
      .getByRole('dialog', { name: 'Command palette', exact: true })
      .getByRole('combobox');
    await expect(combobox, 'Command palette font size follows Page Zoom').toHaveCSS(
      'font-size',
      '12px'
    );
    await expect(combobox).toHaveCSS('line-height', '18px');
  } finally {
    await context.close();
  }
};

const run = async (browser: Browser, baseURL: string | undefined, engine: string) => {
  const data = await seed(engine);
  const phone = await sizes(browser, baseURL, PHONE, data, `${engine}-phone`);
  const desktop = await sizes(browser, baseURL, DESKTOP, data, `${engine}-desktop`);
  for (const [field, size] of Object.entries(phone)) {
    expect.soft(size, `${engine}: ${field} matches desktop`).toBe(desktop[field]);
    expect
      .soft(desktop[field], `${engine}: ${field} keeps its design size below 16 px`)
      .toBeLessThan(16);
  }
  await checkZoomedSize(browser, baseURL, data.username, desktop.serverInput! * 0.75);
};

test('text fields keep their design sizes on touch screens (Chromium)', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(240_000);
  await run(browser, baseURL, 'chromium');
});

test('text fields keep their design sizes on touch screens (WebKit)', async ({ baseURL }) => {
  test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
  test.setTimeout(240_000);
  // The runner adds the file's launch options, whose Chromium flag WebKit refuses.
  const browser = await launchWebKit();
  try {
    await run(browser, baseURL, 'webkit');
  } finally {
    await browser.close();
  }
});
