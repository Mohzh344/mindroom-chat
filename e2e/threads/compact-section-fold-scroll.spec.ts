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
  allowActiveRunsState,
  createDefaultThreadFilterState,
  joinRoom,
  publishActiveRuns,
  registerAgentAccount,
  seedRoomOverviewState,
  sendStateEvent,
  sendThreadInRoom,
} from '../helpers/matrix';
import { onWebKitPage, WEBKIT_EXECUTABLE } from '../helpers/webkit';

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
const COUNTS = { needsYou: 15, working: 18, later: 7, done: 40 };
const ACTIVE = COUNTS.needsYou + COUNTS.working;

test.use(PHONE);
test.describe.configure({ timeout: 240_000 });
test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

const enterRoom = async (page: Page, engine: string) => {
  const username = `fold_${engine}_${Date.now().toString(36)}`;
  const reader = await registerDisposableUser(username, 'section-fold-password');
  const agent = await registerAgentAccount(HOMESERVER, 'placeholder');
  const roomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: 'Placeholder Desk',
    invite: [agent.userId],
  });
  await joinRoom(HOMESERVER, agent.accessToken, roomId);
  await allowActiveRunsState(HOMESERVER, reader.accessToken, roomId);
  const running: string[] = [];
  const tagContent = { set_by: reader.userId, set_at: new Date().toISOString() };
  const until = new Date(Date.now() + 86_400_000).toISOString();
  for (const [label, count, tag] of [
    ['Active', COUNTS.needsYou, undefined],
    ['Working', COUNTS.working, undefined],
    ['Later', COUNTS.later, 'snoozed'],
    ['Done', COUNTS.done, 'resolved'],
  ] as const) {
    for (let n = 1; n <= count; n += 1) {
      // eslint-disable-next-line no-await-in-loop
      const { rootId } = await sendThreadInRoom(HOMESERVER, reader.accessToken, roomId, {
        rootBody: `${label} item ${n}`,
        replyBody: 'Placeholder update.',
      });
      if (label === 'Working') running.push(rootId);
      if (!tag) continue;
      // eslint-disable-next-line no-await-in-loop
      await sendStateEvent(
        HOMESERVER,
        reader.accessToken,
        roomId,
        'com.mindroom.thread.tags',
        JSON.stringify([rootId, tag]),
        tag === 'snoozed' ? { ...tagContent, data: { until } } : tagContent
      );
    }
  }
  await publishActiveRuns(HOMESERVER, agent, roomId, running, 600_000);
  await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
  await seedRoomOverviewState({
    page,
    roomId,
    userId: reader.userId,
    viewMode: 'compact',
    filterState: createDefaultThreadFilterState(),
  });
  await page.evaluate((userId) => {
    const choice = { on: true, folded: ['later', 'done'] };
    localStorage.setItem(`compactRoomSections:${userId}`, JSON.stringify(choice));
  }, reader.userId);
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
};

const position = (view: Locator, seek?: 'insideLater' | 'middle' | number) =>
  view.evaluate(async (scroller, seek) => {
    const needsYou = scroller.querySelector<HTMLElement>('[data-compact-section="needsYou"]')!;
    const later = scroller.querySelector<HTMLElement>('[data-compact-section="later"]')!;
    const done = scroller.querySelector<HTMLElement>('[data-compact-section="done"]')!;
    const height = scroller.clientHeight;
    if (typeof seek === 'number') scroller.scrollTop = seek;
    if (seek === 'insideLater') scroller.scrollTop += later.offsetHeight;
    if (seek === 'middle') {
      // Keep Working cards above the tappable Later header, with Done cards below it.
      const inset = parseFloat(getComputedStyle(scroller).paddingTop);
      const offset = later.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      scroller.scrollTop += offset - inset - height / 4;
    }
    const read = () => ({
      top: scroller.scrollTop,
      end: scroller.scrollHeight - scroller.clientHeight,
      needsYouTop: needsYou.getBoundingClientRect().top,
      laterTop: later.getBoundingClientRect().top,
      doneTop: done.getBoundingClientRect().top,
    });
    // Read only after the virtual window and header motion settle.
    let previous = '';
    for (let frame = 0, stable = 0; frame < 90 && stable < 4; frame += 1) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const current = JSON.stringify(read());
      stable = current === previous ? stable + 1 : 0;
      previous = current;
    }
    const hit = (header: HTMLElement) => {
      const button = header.querySelector('button')!;
      const { x, y, width, height } = button.getBoundingClientRect();
      const point = { x: x + width / 2, y: y + height / 2 };
      return button.contains(document.elementFromPoint(point.x, point.y)) ? point : null;
    };
    return { ...read(), height, needsYou: hit(needsYou), later: hit(later), done: hit(done) };
  }, seek);

type Position = Awaited<ReturnType<typeof position>>;
const near = (actual: number, expected: number, label: string) =>
  expect(Math.abs(actual - expected), `${label}: ${actual} vs ${expected}`).toBeLessThanOrEqual(1);
const stayed = (before: Position, after: Position, id: 'needsYou' | 'later' = 'later') => {
  near(after.top, before.top, 'scrollTop stays put');
  near(after[`${id}Top`], before[`${id}Top`], `${id} header stays put`);
};

const check = async (page: Page, engine: 'chromium' | 'webkit') => {
  await enterRoom(page, engine);
  const shots = engine === 'webkit' ? process.env.SECTION_FOLD_SHOTS : undefined;
  const shot = async (name: string) => {
    if (shots) await page.screenshot({ path: `${shots}/${name}.png`, scale: 'css' });
  };
  const view = page.locator(`${COMPACT_VIEW}:not([inert] *)`);
  const header = (id: string, expanded: boolean) =>
    view.locator(`[data-compact-section="${id}"]`).getByRole('button', { expanded });
  const ready = (count: number) => expectCompactCardCount(view, count, { timeout: 60_000 });
  const virtual = () => expect(view.locator('[data-compact-spacer]').first()).toBeAttached();
  for (const [id, count] of Object.entries(COUNTS)) {
    const button = header(id, id !== 'later' && id !== 'done');
    // eslint-disable-next-line no-await-in-loop
    await expect(button).toHaveAccessibleName(new RegExp(`· ${count}$`), { timeout: 60_000 });
  }
  await ready(ACTIVE);

  const toggle = async (
    id: 'needsYou' | 'later' | 'done',
    before: Position,
    open: boolean,
    count: number
  ) => {
    const point = before[id];
    if (!point) throw new Error(`${id} header is not tappable at scrollTop ${before.top}`);
    // Locator.tap() could scroll the button, invalidating the measured starting position.
    await page.touchscreen.tap(point.x, point.y);
    await expect(header(id, open)).toBeAttached();
    await ready(count);
    return position(view);
  };

  // With no card above the tapped header, unfolding must not anchor a card in the next section.
  const top = await position(view, 0);
  await toggle('needsYou', top, false, COUNTS.working);
  const topFolded = await position(view, 10);
  near(topFolded.top, 10, 'start slightly scrolled with Needs you folded');
  await shot('top-before-unfold');
  const topOpen = await toggle('needsYou', topFolded, true, ACTIVE);
  await shot('top-after-unfold');
  stayed(topFolded, topOpen, 'needsYou');
  await expect(
    view
      .locator('[data-scroll-anchor]:not([inert])')
      .filter({ hasText: /Active item \d+/ })
      .first()
  ).toBeInViewport();
  const topFoldedAgain = await toggle('needsYou', topOpen, false, COUNTS.working);
  await shot('top-after-fold');
  stayed(topOpen, topFoldedAgain, 'needsYou');
  await toggle('needsYou', topFoldedAgain, true, ACTIVE);

  // End mounts the final virtual window before seeking to the bottom.
  await view.getByRole('scrollbar').dispatchEvent('keydown', { key: 'End' });
  const bottom = await position(view);
  near(bottom.top, bottom.end, 'start at the true bottom');
  await virtual();
  await shot('bottom-before-unfold');
  const bottomOpen = await toggle('later', bottom, true, ACTIVE + COUNTS.later);
  await shot('bottom-after-unfold');
  stayed(bottom, bottomOpen);
  const inside = await position(view, 'insideLater');
  expect(inside.top).toBeGreaterThan(bottom.end + 1);
  const clamped = await toggle('later', inside, false, ACTIVE);
  near(clamped.top, clamped.end, 'folding clamps to the true bottom');
  expect(clamped.later && clamped.done, 'both folded headers are unobscured').toBeTruthy();

  await toggle('done', clamped, true, ACTIVE + COUNTS.done);
  const middle = await position(view, 'middle');
  expect(middle.top).toBeGreaterThan(middle.height);
  expect(middle.end - middle.top).toBeGreaterThan(middle.height);
  await virtual();
  await shot('middle-before-unfold');
  const open = await toggle('later', middle, true, ACTIVE + COUNTS.later + COUNTS.done);
  await shot('middle-after-unfold');
  stayed(middle, open);
  const folded = await toggle('later', open, false, ACTIVE + COUNTS.done);
  await shot('middle-after-fold');
  stayed(open, folded);
};

test('section folds keep place (Chromium)', ({ page }) => check(page, 'chromium'));
test('section folds keep place (WebKit)', async ({ baseURL }) => {
  test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
  await onWebKitPage({ ...PHONE, baseURL }, (page) => check(page, 'webkit'));
});
