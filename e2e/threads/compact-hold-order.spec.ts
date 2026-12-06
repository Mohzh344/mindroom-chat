import { expect, test, type Browser, type Locator, type Page, type Route } from '@playwright/test';
import { getHomeserver, getPrimaryCredentials, hasPrimaryCredentials } from '../env';
import { expectLoggedInShellStable, loginWithPassword } from '../helpers/auth';
import { COMPACT_VIEW, walkCompactCards } from '../helpers/compactCards';
import {
  createDefaultThreadFilterState,
  createPrivateRoom,
  joinRoom,
  loginToMatrix,
  matrixFetch,
  registerAgentAccount,
  seedRoomOverviewState,
  sendRoomMessage,
  type MatrixSession,
} from '../helpers/matrix';
import { launchWebKit, WEBKIT_EXECUTABLE } from '../helpers/webkit';
import { CHROMIUM_WITH_SCROLLBARS } from '../helpers/disposableAccounts';
import { selectThreadLayout, threadOverview, withPressedCard } from '../helpers/threadOverview';

// Compact cards sorted by last reply keep their order through a press, mouse movement or an open
// menu (THR-04). The reader's own actions can move their card during the mouse-only hold.
// Chromium and, when PLAYWRIGHT_WEBKIT_EXECUTABLE names Playwright's WebKit, WebKit; 1280x800,
// classic scrollbars shown.
const DESKTOP = { width: 1280, height: 800 };
const THREAD_COUNT = 30;
const TOPICS = [
  'Draft the onboarding email',
  'Profile the search API under load',
  'Deploy checklist for the release',
  'Translate the help center batch',
  'Rotate the staging keys',
];

test.use({
  viewport: DESKTOP,
  serviceWorkers: 'block',
  launchOptions: CHROMIUM_WITH_SCROLLBARS,
});

const threadRelation = (rootId: string) => ({
  rel_type: 'm.thread',
  event_id: rootId,
  is_falling_back: true,
  'm.in_reply_to': { event_id: rootId },
});

type SeededRoom = { roomId: string; rootIds: string[]; agent: MatrixSession; userId: string };

/** 30 threads, oldest first: each a question of mine and the agent's answer. */
const seedRoom = async (homeserver: string, me: MatrixSession): Promise<SeededRoom> => {
  const roomId = await createPrivateRoom(homeserver, me.accessToken, {
    name: `Held order ${Date.now()}`,
    topic: 'Thirty threads sorted by last reply',
  });
  const agent = await registerAgentAccount(homeserver, 'helper');
  await matrixFetch(homeserver, `/rooms/${encodeURIComponent(roomId)}/invite`, {
    method: 'POST',
    accessToken: me.accessToken,
    body: JSON.stringify({ user_id: agent.userId }),
  });
  await joinRoom(homeserver, agent.accessToken, roomId);
  const rootIds: string[] = [];
  for (let index = 0; index < THREAD_COUNT; index += 1) {
    const title = `${TOPICS[index % TOPICS.length]} ${index}`;
    // eslint-disable-next-line no-await-in-loop
    const rootId = await sendRoomMessage(homeserver, me.accessToken, roomId, {
      msgtype: 'm.text',
      body: title,
    });
    // eslint-disable-next-line no-await-in-loop
    await sendRoomMessage(homeserver, agent.accessToken, roomId, {
      msgtype: 'm.text',
      body: `Looking into ${title.toLowerCase()} now.`,
      'm.relates_to': threadRelation(rootId),
    });
    rootIds.push(rootId);
  }
  return { roomId, rootIds, agent, userId: me.userId };
};

const cardOf = (page: Page, rootId: string) =>
  page.locator(`[data-compact-room-view] [data-thread-root-id="${rootId}"]`);

// A card's place in the list is read from the element around it (`data-scroll-anchor`), which
// stays at rest: the card itself may still glide there from the order it had a moment ago
// (src/app/ui/listMotion.tsx).
const topOf = (card: Locator) =>
  card.evaluate(
    (element) => (element.closest('[data-scroll-anchor]') ?? element).getBoundingClientRect().top
  );

/** Scrolls the card to the middle of the list, clear of the filter bar and the composer. */
const centerCard = (card: Locator) =>
  card.evaluate((element) =>
    (element.closest('[data-scroll-anchor]') ?? element).scrollIntoView({ block: 'center' })
  );

/** The root ID of the card under a point. */
const cardAt = (page: Page, point: { x: number; y: number }) =>
  page.evaluate(
    ({ x, y }) =>
      document
        .elementFromPoint(x, y)
        ?.closest('[data-thread-root-id]')
        ?.getAttribute('data-thread-root-id'),
    point
  );

/** The root IDs of the cards, top to bottom. */
const cardOrder = (page: Page) =>
  page
    .locator('[data-compact-room-view] [data-thread-root-id]')
    .evaluateAll((cards) => cards.map((card) => card.getAttribute('data-thread-root-id') ?? ''));

/** The agent answers in three mounted cards below the chosen card. */
const replyBelow = async (
  page: Page,
  room: SeededRoom,
  heldId: string,
  round: number,
  held = true
) => {
  const order = await cardOrder(page);
  const indexOfHeld = order.indexOf(heldId);
  expect(indexOfHeld).toBeGreaterThanOrEqual(0);
  const targets = order.slice(indexOfHeld + 1, indexOfHeld + 4);
  expect(targets).toHaveLength(3);
  const bodies = targets.map((_rootId, index) => `Update ${round}.${index}: tests pass now.`);
  for (const [index, rootId] of targets.entries()) {
    // eslint-disable-next-line no-await-in-loop
    await sendRoomMessage(getHomeserver(), room.agent.accessToken, room.roomId, {
      msgtype: 'm.text',
      body: bodies[index],
      'm.relates_to': threadRelation(rootId),
    });
  }
  if (!held) return targets;
  // The cards know the replies (their previews show them) before the positions are read.
  for (const [index, rootId] of targets.entries()) {
    // eslint-disable-next-line no-await-in-loop
    await expect(cardOf(page, rootId)).toContainText(bodies[index]!, { timeout: 30_000 });
  }
  // A frame for any re-sort to land.
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      })
  );
  return targets;
};

/** After the reader lets go, the threads that got replies lead the list. */
const expectCaughtUp = async (page: Page, targets: string[]) => {
  await page.locator(COMPACT_VIEW).evaluate((scroller) => {
    scroller.scrollTop = 0;
  });
  await expect
    .poll(async () => (await cardOrder(page)).slice(0, 3).sort())
    .toEqual([...targets].sort());
};

/** Assert the optimistic move while the resolved tag PUT is paused before reaching the server. */
const withGatedResolve = async (
  page: Page,
  shell: Locator,
  rootId: string,
  check: () => Promise<void>
) => {
  const resolvedKey = JSON.stringify([rootId, 'resolved']);
  const matchesResolve = (url: URL) =>
    decodeURIComponent(url.pathname).endsWith(`/state/com.mindroom.thread.tags/${resolvedKey}`);
  let heldWrite: Promise<void> | undefined;
  let releaseWrite!: () => void;
  const writeGate = new Promise<void>((resolve) => {
    releaseWrite = resolve;
  });
  const holdWrite = async (route: Route) => {
    if (route.request().method() !== 'PUT') return route.fallback();
    heldWrite = writeGate.then(() => route.continue());
    await heldWrite;
  };
  await page.route(matchesResolve, holdWrite);
  try {
    await shell.hover();
    await shell.getByRole('button', { name: 'Resolve', exact: true }).click();
    await expect
      .poll(() => heldWrite !== undefined, { message: 'the resolve PUT reached the gate' })
      .toBe(true);
    await check();
  } finally {
    releaseWrite();
    await heldWrite;
    await page.unroute(matchesResolve, holdWrite);
  }
};

const checkHeldOrder = async (page: Page, room: SeededRoom, engine: string) => {
  const view = page.locator(COMPACT_VIEW);
  await expect(view).toHaveAttribute('data-compact-card-count', String(THREAD_COUNT), {
    timeout: 60_000,
  });
  const heldId = room.rootIds.at(-13)!;
  const held = cardOf(page, heldId);
  const centerHeld = async () => {
    await walkCompactCards(view, `[data-thread-root-id="${heldId}"]`);
    await centerCard(held);
    await expect(held).toBeInViewport();
  };

  const orderHeld = view.locator('[data-order-held]');
  // 1. A press holds the order even past the mouse rest timer.
  await centerHeld();
  const targets = await withPressedCard(page, held, async (pointer) => {
    expect(await cardAt(page, pointer), `${engine}: the card under the pointer`).toBe(heldId);
    const before = await topOf(held);
    const updated = await replyBelow(page, room, heldId, 1);
    expect(Math.abs((await topOf(held)) - before), `${engine}: pressed card moved`).toBeLessThan(1);
    expect(await cardAt(page, pointer), `${engine}: the card still under the pointer`).toBe(heldId);
    return updated;
  });
  await expectCaughtUp(page, targets);

  // 2. A card's menu: open from its More button, then the pointer leaves the list.
  await centerHeld();
  const shell = page.locator(`[data-scroll-anchor="${heldId}"]`);
  await shell.hover();
  await shell.getByRole('button', { name: 'Thread options' }).click();
  await expect(page.getByRole('menu')).toBeVisible();
  await page.mouse.move(DESKTOP.width - 5, 5);
  const menuTop = await topOf(held);
  await expect(orderHeld).toHaveCount(1);
  const menuTargets = await replyBelow(page, room, heldId, 2);
  expect(Math.abs((await topOf(held)) - menuTop), `${engine}: card with menu moved`).toBeLessThan(
    1
  );
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expectCaughtUp(page, menuTargets);

  // 3. Keyboard focus does not hold the order. WebKit and Safari default to tabbing only
  // between fields and links, not buttons, so exercise this in Chromium.
  if (engine === 'chromium') {
    await centerHeld();
    const focusOrder = await cardOrder(page);
    await cardOf(page, focusOrder[focusOrder.indexOf(heldId) - 1]!).focus();
    for (let step = 0; step < 8; step += 1) {
      // eslint-disable-next-line no-await-in-loop
      await page.keyboard.press('Tab');
      // eslint-disable-next-line no-await-in-loop
      if (await held.evaluate((element) => element === document.activeElement)) break;
    }
    await expect(held).toBeFocused();
    expect(await held.evaluate((element) => element.matches(':focus-visible'))).toBe(true);
    expect(await orderHeld.count()).toBe(0);
    await expectCaughtUp(page, await replyBelow(page, room, heldId, 3, false));
    await expect(held).toBeFocused();
  }

  // 4. Keep scanning Group as background replies arrive. Resolve should move just that card
  // before the write can reach the server, even though the background reorders are still held.
  await selectThreadLayout(threadOverview(page), 'group');
  await centerHeld();
  const done = view.locator('[data-compact-section="done"]');
  await expect(done).toHaveCount(0);
  await shell.hover();
  // Continue sending mouse moves in the list during Matrix round trips, without interfering
  // with Playwright's real click on Resolve.
  const scanning = await orderHeld.evaluateHandle((list) => {
    const timer = window.setInterval(() => {
      list.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }));
    }, 100);
    return () => window.clearInterval(timer);
  });
  let hoverTargets: string[];
  try {
    hoverTargets = await replyBelow(page, room, heldId, 4);
    expect(
      (await cardOrder(page)).filter((id) => id === heldId || hoverTargets.includes(id))
    ).toEqual([heldId, ...hoverTargets]);
    await withGatedResolve(page, shell, heldId, async () => {
      await expect(done.getByRole('button')).toHaveAccessibleName('Done · 1');
      await expect(held).toHaveCount(0);
      await expect(orderHeld).toHaveCount(1);
      expect((await cardOrder(page)).filter((id) => hoverTargets.includes(id))).toEqual(
        hoverTargets
      );
    });
  } finally {
    await scanning.evaluate((stop) => stop());
    await scanning.dispose();
  }
  await page.mouse.move(5, 5);
  await expect(orderHeld).toHaveCount(0);
  await expectCaughtUp(page, hoverTargets);
};

const openRoom = async (page: Page, room: SeededRoom) => {
  const homeserver = getHomeserver();
  await loginWithPassword(page, { homeserver, ...getPrimaryCredentials() });
  await expectLoggedInShellStable(page);
  await seedRoomOverviewState({
    page,
    roomId: room.roomId,
    userId: room.userId,
    viewMode: 'compact',
    filterState: createDefaultThreadFilterState(),
  });
  await page.goto(`/home/${encodeURIComponent(room.roomId)}`);
};

const checkAllThreadsResolve = async (page: Page, room: SeededRoom) => {
  await page.goto('/threads/');
  const toolbar = threadOverview(page);
  await toolbar.locator('[data-search-toggle]').click();
  await toolbar.locator('[data-search-input]').fill(`in:${room.roomId}`);
  await selectThreadLayout(toolbar, 'group');
  const list = page.locator('[data-space-threads-list]');
  const rootId = room.rootIds.at(-1)!;
  const shell = list.locator(`[data-scroll-anchor="${rootId}"]`);
  await expect(shell).toBeVisible({ timeout: 60_000 });
  await withGatedResolve(page, shell, rootId, async () => {
    await expect(shell).toHaveCount(0);
    const done = list.locator('[data-compact-section="done"]').getByRole('button');
    await expect(done).toHaveAttribute('aria-expanded', 'false');
    await done.click();
    await expect(shell).toBeVisible();
    await expect(shell.getByRole('button', { name: 'Resolve', exact: true })).toHaveCount(0);
  });
};

test.describe('compact cards hold their order while the reader interacts', () => {
  test.skip(!hasPrimaryCredentials(), 'Requires a Matrix test account');

  test('a press, menu and hover hold background order, keyboard focus does not (Chromium)', async ({
    page,
  }) => {
    test.setTimeout(300_000);
    const homeserver = getHomeserver();
    const credentials = getPrimaryCredentials();
    const me = await loginToMatrix(homeserver, credentials.username, credentials.password);
    const room = await seedRoom(homeserver, me);
    await openRoom(page, room);
    await checkHeldOrder(page, room, 'chromium');
    await checkAllThreadsResolve(page, room);
  });

  test('the same in WebKit', async ({ baseURL }) => {
    test.skip(!WEBKIT_EXECUTABLE, 'PLAYWRIGHT_WEBKIT_EXECUTABLE names no WebKit');
    test.setTimeout(300_000);
    const homeserver = getHomeserver();
    const credentials = getPrimaryCredentials();
    const me = await loginToMatrix(homeserver, credentials.username, credentials.password);
    const room = await seedRoom(homeserver, me);
    const browser: Browser = await launchWebKit();
    try {
      const context = await browser.newContext({
        viewport: DESKTOP,
        baseURL,
        serviceWorkers: 'block',
      });
      const page = await context.newPage();
      await openRoom(page, room);
      await checkHeldOrder(page, room, 'webkit');
      await context.close();
    } finally {
      await browser.close();
    }
  });
});
