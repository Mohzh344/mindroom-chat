import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  createThreadFixture,
  joinRoom,
  registerAgentAccount,
  sendRoomMessage,
} from '../helpers/matrix';
import { closePanel, openPanel, panelLocator } from '../helpers/sidePanels';
import { serveBuild } from '../helpers/staticBuildServer';
import { onWebKitPage, WEBKIT_EXECUTABLE } from '../helpers/webkit';

const DESKTOP = { viewport: { width: 1440, height: 900 }, reducedMotion: 'no-preference' } as const;
const COMPUTER_API = 'http://127.0.0.1:28179';
const ITEM = 'https://example.org/panel-items/tide-chart';
// Allow rounding in both measured row heights and the browser scroll offset.
const TOLERANCE = 2;
const NOTE =
  'Check the tide marks along the wooden pilings before launching the survey boat. Record the direction of the wind, the height of the waves at the stone breakwater, and the color of the marker at each channel entrance.';
const CHECKLIST = ['[x] Pack the dry bag.', '[ ] Test the radio.', '[ ] Refill the water jug.'];
const paragraphs = (label: string, count: number) =>
  Array.from({ length: count }, (_, i) => `${label} ${i + 1}: ${NOTE}`);
const paragraphHtml = (lines: string[]) => lines.map((line) => `<p>${line}</p>`).join('');
const message = (id: string) => `[data-message-id="${id}"]`;
const CASES = [
  'unmeasured thread',
  'tall message',
  'checklist above wrapping paragraphs',
  'checklist below wrapping paragraphs',
  'checklist in the final reply',
  'latest message',
  'Classic history',
] as const;
type Scenario = (typeof CASES)[number] | 'message link';
type Growth = 'above' | 'below';

const seed = async (scenario: Scenario) => {
  const viewer = await registerDisposableUser(`tide_${randomUUID().slice(0, 8)}`, randomUUID());
  const agent = await registerAgentAccount(HOMESERVER, 'tide');
  const room = await createThreadFixture(HOMESERVER, viewer.accessToken, {
    name: 'Tide survey',
    rootBody: 'Survey the south inlet',
    replyBody: 'The survey boat is ready.',
    invite: [agent.userId],
  });
  await joinRoom(HOMESERVER, agent.accessToken, room.roomId);
  const send = (body: string, own = false, html?: string) =>
    sendRoomMessage(HOMESERVER, (own ? viewer : agent).accessToken, room.roomId, {
      msgtype: 'm.text',
      body,
      ...(html ? { format: 'org.matrix.custom.html', formatted_body: html } : {}),
      ...(scenario === 'Classic history'
        ? {}
        : { 'm.relates_to': { rel_type: 'm.thread', event_id: room.rootId } }),
    });
  const fill = async (label: string, count: number) => {
    let first: string | undefined;
    for (let i = 1; i <= count; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const id = await send(paragraphs(`${label} ${i}`, 3).join('\n\n'), i % 2 === 0);
      first ??= id;
    }
    return first;
  };
  const history =
    scenario === 'unmeasured thread' ||
    scenario === 'Classic history' ||
    scenario === 'latest message';
  const oldest = history ? await fill('Survey entry', 35) : undefined;
  const guide = paragraphs('Inlet guide', 24);
  let linkEvent: string | undefined;
  let block: { id: string; growth: Growth } | undefined;
  if (scenario === 'tall message') {
    const ending = ['Return to the dock.', 'Tie off the boat.', 'Check the mooring.'];
    await send([...guide, ...ending].join('\n\n'));
  } else if (scenario === 'message link') {
    const link = `<p><a href="${ITEM}">View the tide chart</a></p><ul><li>Pack a dry bag.</li></ul>`;
    linkEvent = await send(
      [...guide, ITEM, 'Pack a dry bag.'].join('\n\n'),
      false,
      paragraphHtml(guide) + link
    );
  } else if (
    scenario === 'checklist above wrapping paragraphs' ||
    scenario === 'checklist below wrapping paragraphs' ||
    scenario === 'checklist in the final reply'
  ) {
    const wrapping = guide.map((line) => `${line} ${NOTE}`);
    // Keep the other side of the checklist long enough to fill the view, without rewrapping.
    // In the final reply the short lines alone must leave enough room to scroll up from latest.
    const shortCount = scenario === 'checklist in the final reply' ? 36 : 20;
    const short = Array.from({ length: shortCount }, (_, i) => `Sounding ${i + 1} logged.`);
    const growsAbove = scenario !== 'checklist above wrapping paragraphs';
    const [before, after] = growsAbove ? [wrapping, short] : [short, wrapping];
    const list = `<ul>${CHECKLIST.map((line) => `<li>${line}</li>`).join('')}</ul>`;
    const id = await send(
      [...before, CHECKLIST.map((line) => `- ${line}`).join('\n'), ...after].join('\n\n'),
      false,
      paragraphHtml(before) + list + paragraphHtml(after)
    );
    block = { id, growth: growsAbove ? 'above' : 'below' };
    // No tail rows: the wrapped reply can overflow the old virtual sizer before measurement.
    if (scenario === 'checklist in the final reply')
      return { ...room, viewer, agent, oldest, target: id, newest: id, linkEvent, block };
  }
  const target = await send('The north marker is blue.', true);
  await fill('Follow-up', 8); // Keep the target well above latest without having to page back.
  const latest = scenario === 'latest message' ? `${NOTE} ${NOTE} ${NOTE}` : 'Log complete.';
  const newest = await send(latest, true);
  return { ...room, viewer, agent, oldest, target, newest, linkEvent, block };
};

const placeNearTop = async (scroller: Locator, selector: string, inset: number) => {
  // End the opening pin before positioning the reading line, as in the phone regression spec.
  await scroller.dispatchEvent('pointerdown');
  await scroller.dispatchEvent('pointerup');
  const position = () =>
    scroller.evaluate(
      (area, { match, offset }) => {
        const box = area.querySelector(match)?.getBoundingClientRect();
        if (!box) return Number.POSITIVE_INFINITY;
        const padding = Number.parseFloat(getComputedStyle(area).scrollPaddingTop) || 0;
        const delta = box.top - area.getBoundingClientRect().top - padding - offset;
        if (Math.abs(delta) > 1) area.scrollTop += delta;
        return Math.abs(delta);
      },
      { match: selector, offset: inset }
    );
  await expect.poll(position).toBeLessThanOrEqual(1);
};

type ProbeWindow = Window & {
  afterResizeObserver?: () => void;
  resizeLoops?: string[];
};

type Sample = {
  width: number;
  gap: number;
  y: number | null;
  block?: Record<Growth, number> & { spansUpperHalf: boolean };
};
const measureMotion = async (
  scroller: Locator,
  {
    selector,
    pinned,
    label,
    phase,
    growth,
  }: { selector: string; pinned: boolean; label: string; phase: 'open' | 'close'; growth?: Growth },
  action: () => Promise<void>
) => {
  const probe = await scroller.evaluateHandle(
    (area, { match, latest, readBlock }) => {
      const frames: Sample[] = [];
      const read = (): Sample => {
        const target = area.querySelector(match);
        const box = target?.getBoundingClientRect();
        const view = area.getBoundingClientRect();
        const style = getComputedStyle(area);
        const bottom = view.bottom - (Number.parseFloat(style.scrollPaddingBottom) || 0);
        const top = view.top + (Number.parseFloat(style.scrollPaddingTop) || 0);
        const visible =
          target &&
          box &&
          box.width > 0 &&
          box.height > 0 &&
          box.bottom > top &&
          box.top < bottom &&
          box.right > view.left &&
          box.left < view.right &&
          getComputedStyle(target).visibility === 'visible';
        const row = readBlock
          ? target?.closest('[data-index]')?.getBoundingClientRect()
          : undefined;
        return {
          width: view.width,
          gap: area.scrollHeight - area.clientHeight - area.scrollTop,
          y: visible ? (latest ? bottom - box.bottom : box.top - view.top) : null,
          block:
            row && box
              ? {
                  above: box.top - row.top,
                  below: row.bottom - box.bottom,
                  spansUpperHalf: row.top < top && row.bottom > (top + bottom) / 2,
                }
              : undefined,
        };
      };
      const before = read();
      const win = window as ProbeWindow;
      // The last ResizeObserver read replaces the provisional rAF read for that paint.
      win.afterResizeObserver = () => {
        if (frames.length) frames[frames.length - 1] = read();
      };
      const observer = new ResizeObserver(() => {});
      observer.observe(area);
      let frame = requestAnimationFrame(function sample() {
        frames.push(read());
        frame = requestAnimationFrame(sample);
      });
      return async () => {
        // Leave both settle frames and their ResizeObserver callbacks in the sample.
        await new Promise<void>((done) => {
          requestAnimationFrame(() =>
            requestAnimationFrame(() => requestAnimationFrame(() => done()))
          );
        });
        cancelAnimationFrame(frame);
        const after = read();
        win.afterResizeObserver = undefined;
        observer.disconnect();
        return { before, frames, after };
      };
    },
    { match: selector, latest: pinned, readBlock: !!growth }
  );
  await action();
  const { before, frames, after } = await probe.evaluate((finish) => finish());
  await probe.dispose();
  const delta = (y: number | null) => (y === null || before.y === null ? NaN : y - before.y);
  const peak = Math.max(0, ...frames.map(({ y }) => Math.abs(delta(y))).filter(Number.isFinite));
  const final = delta(after.y);
  const missing = [before, ...frames, after].filter(({ y }) => y === null).length;
  const direction = phase === 'open' ? 1 : -1;
  const title = `${label} ${phase}`;
  // eslint-disable-next-line no-console
  console.log(
    `[${title}] drift=${final.toFixed(2)}px peak=${peak.toFixed(2)}px missing=${missing}`
  );
  expect.soft(missing, `${title}: target stayed mounted and in view`).toBe(0);
  expect.soft(peak, `${title}: peak painted-frame drift (px)`).toBeLessThanOrEqual(TOLERANCE);
  expect.soft(Math.abs(final), `${title}: final drift (px)`).toBeLessThanOrEqual(TOLERANCE);
  const [low, high] = [Math.min(before.width, after.width), Math.max(before.width, after.width)];
  expect
    .soft((before.width - after.width) * direction, `${title}: conversation resized`)
    .toBeGreaterThan(100);
  const animated = frames.some(({ width }) => width > low + 1 && width < high - 1);
  expect.soft(animated, `${title}: intermediate panel width`).toBe(true);
  if (growth) {
    const other = growth === 'above' ? 'below' : 'above';
    expect
      .soft(
        before.block?.spansUpperHalf && after.block?.spansUpperHalf,
        `${title}: no following row can anchor in the upper half`
      )
      .toBe(true);
    const change = (side: Growth) => (after.block?.[side] ?? NaN) - (before.block?.[side] ?? NaN);
    expect
      .soft(change(growth) * direction, `${title}: message rewrapped ${growth} the checklist`)
      .toBeGreaterThan(TOLERANCE);
    expect
      .soft(Math.abs(change(other)), `${title}: message did not rewrap ${other} the checklist`)
      .toBeLessThanOrEqual(TOLERANCE);
  }
  if (pinned) {
    // A held-height pass may expose a temporary spacer; the message above the composer is
    // the per-frame invariant. The actual end also has to match once the panel settles.
    const gap = Math.max(Math.abs(before.gap), Math.abs(after.gap));
    expect.soft(gap, `${title}: distance from latest (px)`).toBeLessThanOrEqual(TOLERANCE);
  } else expect.soft(before.gap, `${title}: away from the latest`).toBeGreaterThan(300);
};

const check = async (page: Page, engine: string, scenario: Scenario, origin?: string) => {
  const room = await seed(scenario);
  const classic = scenario === 'Classic history';
  const pinned = scenario === 'latest message';
  // Members has a header button before it has been shown; Computer starts in the room menu.
  const core = pinned ? 'members' : 'computer';
  const errors: string[] = [];
  page.on('pageerror', ({ message: text }) => {
    if (/ResizeObserver loop/.test(text)) errors.push(text);
  });
  await page.addInitScript(() => {
    if (window !== window.top) return;
    const win = window as ProbeWindow;
    win.resizeLoops = [];
    window.addEventListener('error', (event) => {
      if (/ResizeObserver loop/.test(event.message)) win.resizeLoops?.push(event.message);
    });
    // Like the splitter drag probe: read after every app observer and its queued layout work.
    const read = () => win.afterResizeObserver?.();
    const Native = window.ResizeObserver;
    window.ResizeObserver = class extends Native {
      constructor(callback: ResizeObserverCallback) {
        super((entries, observer) => {
          try {
            callback(entries, observer);
          } finally {
            read();
            queueMicrotask(() => {
              read();
              queueMicrotask(read);
            });
          }
        });
      }
    };
    localStorage.setItem('settings', JSON.stringify({ isPeopleDrawer: false }));
  });
  await page.route(`${COMPUTER_API}/**`, (route) => route.fulfill({ status: 400, json: {} }));
  await page.route('**/config.json', async (route) => {
    const config = await (await route.fetch()).json();
    const mindroom = { ...config.mindroom, computers: { apiUrl: COMPUTER_API } };
    await route.fulfill({ json: { ...config, mindroom } });
  });
  if (room.linkEvent)
    await page.context().route('https://example.org/**', (route) => route.abort());
  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    ...room.viewer,
    baseUrl: origin,
    showToolCalls: false,
  });
  if (classic) {
    await page.evaluate(
      (id) => localStorage.setItem(`roomViewMode:${id}`, '"classic"'),
      room.roomId
    );
  }
  const query = classic ? '' : `?threadId=${encodeURIComponent(room.rootId)}`;
  const path = `/home/${encodeURIComponent(room.roomId)}${query}`;
  await page.goto(origin ? new URL(path, origin).href : path);
  const scroller = classic
    ? page.getByTestId('room-virtual-inner').locator('xpath=../..')
    : page.locator('[data-testid="thread-column"] [data-thread-header-scroller]');
  await expect(scroller.locator(message(room.newest))).toBeVisible({ timeout: 60_000 });
  const selector = room.linkEvent
    ? `${message(room.linkEvent)} a[href="${ITEM}"]`
    : room.block
      ? `${message(room.block.id)} ul[role="list"] > li:first-child`
      : message(pinned ? room.newest : room.target);
  if (pinned) {
    await expect
      .poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
      .toBeLessThanOrEqual(TOLERANCE);
  } else {
    // In the tall case, leave only the guide's short ending in view just above the target.
    // In the block cases, the checklist starts just below the top reading line.
    await placeNearTop(scroller, selector, room.block ? 2 : scenario === 'tall message' ? 60 : 6);
  }
  if (room.oldest) await expect(scroller.locator(message(room.oldest))).toHaveCount(0);

  const readLoops = () => page.evaluate(() => (window as ProbeWindow).resizeLoops ?? []);
  const loopsBefore = (await readLoops()).length;
  const pageErrorsBefore = errors.length;
  const panel = panelLocator(page, room.linkEvent ? 'plugin' : core);
  const title = `${engine} ${scenario}`;
  const anchor = { selector, pinned, label: title, growth: room.block?.growth };
  await measureMotion(scroller, { ...anchor, phase: 'open' }, async () => {
    if (room.linkEvent) {
      await scroller.locator(selector).click();
      await expect(panel.getByTestId('example-panel-item')).toHaveText(
        'Example panel item tide-chart'
      );
    } else await openPanel(page, room, core);
    await expect(panel).not.toHaveAttribute('data-panel-motion', 'enter');
  });
  await measureMotion(scroller, { ...anchor, phase: 'close' }, async () => {
    // The link's second click follows its URL; close from the panel and track the link's geometry.
    if (room.linkEvent) {
      await panel.getByRole('button', { name: 'Close Example panel', exact: true }).click();
      await expect(panel).toHaveCount(0);
    } else await closePanel(page, core);
  });
  expect(
    [...(await readLoops()).slice(loopsBefore), ...errors.slice(pageErrorsBefore)],
    `${title}: ResizeObserver loop errors while changing panel width`
  ).toEqual([]);
};

const onDesktop = (scenario: Scenario, origin?: () => string) => {
  test(`${scenario} keeps its place beside an animated panel (Chromium)`, ({ page }) =>
    check(page, 'Chromium', scenario, origin?.()));
  test(`${scenario} keeps its place beside an animated panel (WebKit)`, async ({ baseURL }) => {
    test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
    await onWebKitPage({ ...DESKTOP, baseURL }, (page) =>
      check(page, 'WebKit', scenario, origin?.())
    );
  });
};

test.use({ ...DESKTOP, serviceWorkers: 'block' });
test.describe.configure({ timeout: 120_000 });
test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});
for (const scenario of CASES) onDesktop(scenario);

test.describe('example client plugin', () => {
  let server: Awaited<ReturnType<typeof serveBuild>> | undefined;
  test.beforeAll(async () => {
    if (!(await disposableHomeserverIsUp())) return;
    test.setTimeout(10 * 60_000);
    const build = join(test.info().project.outputDir, `side-panel-plugin-${randomUUID()}`);
    const plugin = resolve('src/app/plugins/__fixtures__/example-plugin');
    const result = spawnSync('npx', ['vite', 'build', '--outDir', build, '--emptyOutDir'], {
      env: { ...process.env, MINDROOM_CLIENT_PLUGINS: plugin },
      encoding: 'utf8',
      timeout: 9 * 60_000,
    });
    if (result.status !== 0) {
      throw new Error(
        `Example plugin build failed: ${(result.stderr || result.stdout).slice(-3000)}`
      );
    }
    server = await serveBuild(build);
  });
  test.afterAll(() => server?.close());
  onDesktop('message link', () => {
    if (!server) throw new Error('Example plugin server did not start');
    return server.origin;
  });
});
