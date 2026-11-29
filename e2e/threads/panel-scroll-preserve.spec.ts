import { randomUUID } from 'node:crypto';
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
import { launchWebKit, WEBKIT_EXECUTABLE } from '../helpers/webkit';

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
const ENGINES = ['chromium', ...(WEBKIT_EXECUTABLE ? ['webkit'] : [])] as const;
const COMPUTER_API = 'http://127.0.0.1:28179';
type Engine = (typeof ENGINES)[number];
type TouchEventType = 'touchStart' | 'touchMove' | 'touchEnd';

// Chromium can drive native touch through CDP. In WebKit dispatch to the same DOM target the
// entire gesture, even when the panel moves away from the starting point.
const panelSwipe = async (
  page: Page,
  engine: Engine,
  drag: (move: (x: number) => Promise<void>) => Promise<void>
) => {
  const start = 8;
  const y = PHONE.viewport.height / 2;
  const cdp = engine === 'chromium' ? await page.context().newCDPSession(page) : undefined;
  const target = cdp
    ? undefined
    : await page.evaluateHandle(({ x, y: top }) => document.elementFromPoint(x, top) ?? window, {
        x: start,
        y,
      });
  const dispatch = async (type: TouchEventType, x: number) => {
    if (cdp) {
      await cdp.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: type === 'touchEnd' ? [] : [{ x, y, id: 1 }],
      });
    } else {
      await page.evaluate(
        ({ node, name, px, py }) => {
          const point = [{ identifier: 1, clientX: px, clientY: py }];
          const event = new Event(name, { bubbles: true, cancelable: true });
          Object.defineProperty(event, 'touches', { value: name === 'touchend' ? [] : point });
          Object.defineProperty(event, 'changedTouches', { value: point });
          node?.dispatchEvent(event);
        },
        { node: target, name: type.toLowerCase(), px: x, py: y }
      );
    }
  };

  let current = start;
  await dispatch('touchStart', current);
  try {
    await drag(async (end) => {
      const from = current;
      for (const fraction of [0.25, 0.5, 0.75, 1]) {
        current = from + (end - from) * fraction;
        // eslint-disable-next-line no-await-in-loop
        await dispatch('touchMove', current);
      }
    });
  } finally {
    await dispatch('touchEnd', current);
    await cdp?.detach();
    await target?.dispose();
  }
};

const readScroll = (scroller: Locator) =>
  scroller.evaluate(async (el) => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const { clientWidth, scrollHeight, scrollTop } = el;
    return { clientWidth, scrollHeight, scrollTop };
  });

const seedBakery = async () => {
  const viewer = await registerDisposableUser(`bakery_${randomUUID().slice(0, 8)}`, randomUUID());
  const agent = await registerAgentAccount(HOMESERVER, 'baker');
  const room = await createThreadFixture(HOMESERVER, viewer.accessToken, {
    name: 'Weekend Bakery',
    topic: 'Bread notes',
    rootBody: 'Sourdough schedule for the weekend',
    replyBody: 'Feed the starter at dawn.',
    invite: [agent.userId],
  });
  await joinRoom(HOMESERVER, agent.accessToken, room.roomId);
  const reply = (token: string, body: string) =>
    sendRoomMessage(HOMESERVER, token, room.roomId, {
      msgtype: 'm.text',
      body,
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: room.rootId,
        is_falling_back: true,
        'm.in_reply_to': { event_id: room.rootId },
      },
    });
  const notes = [
    'Knead the sourdough loaf gently and fold every twenty minutes until smooth and airy.',
    'Check hydration and keep the proofing basket lightly dusted with rice flour.',
    'Preheat the cast-iron Dutch oven and score the dough at a shallow angle before baking.',
  ] as const;
  // Alternate authors for separate turns. When the reader starts near the end, most are unmeasured.
  for (let i = 1; i <= 35; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await reply(
      i % 2 === 0 ? viewer.accessToken : agent.accessToken,
      [`Baking note ${i}: ${notes[0]}`, ...notes.slice(1)].join('\n')
    );
  }
  await reply(
    agent.accessToken,
    [
      'Refresh the starter with whole rye and warm water four hours ahead so it doubles cleanly.',
      'Combine bread flour and water first so gluten forms without heavy kneading.',
      'Perform four sets of coil folds spaced thirty minutes apart at room temperature.',
      'Shape into boules and rest overnight in the refrigerator for blistered crusts.',
      'Bake covered twenty minutes with steam, then uncover twenty-five minutes until mahogany.',
      'Let the loaves rest at least two hours on a wire rack before slicing into the crumb.',
      'Baking recap: the overnight cold proof produced an open crumb and a crisp ear.',
    ].join('\n\n')
  );
  return { ...room, agent, viewer };
};

for (const engine of ENGINES) {
  test(`${engine}: a covering side panel keeps a scrolled-up thread in place`, async ({
    browser,
  }, testInfo) => {
    test.skip(!(await disposableHomeserverIsUp()), 'Needs the disposable homeserver.');
    const room = await seedBakery();
    const own = engine === 'webkit' ? await launchWebKit() : browser;
    const context = await own.newContext({ ...PHONE, serviceWorkers: 'block' });
    try {
      await context.route(`${COMPUTER_API}/**`, (route) =>
        route.fulfill({ status: 400, json: { detail: 'Local fixture computer unavailable' } })
      );
      await context.route('**/config.json', async (route) => {
        const response = await route.fetch();
        const config = await response.json();
        await route.fulfill({
          json: {
            ...config,
            homeserverList: [HOMESERVER],
            defaultHomeserver: 0,
            allowCustomHomeservers: true,
            mindroom: { ...config.mindroom, computers: { apiUrl: COMPUTER_API } },
          },
        });
      });
      const page = await context.newPage();
      await loginWithPassword(page, { homeserver: HOMESERVER, ...room.viewer });
      await page.goto(
        `/home/${encodeURIComponent(room.roomId)}?threadId=${encodeURIComponent(room.rootId)}`
      );
      await expect(page.getByText(/Baking recap:/)).toBeVisible();

      const scroller = page.locator('[data-testid="thread-column"] [data-thread-header-scroller]');
      await scroller.evaluate((el) => {
        // Mark reader intent before moving off the tail, otherwise follow-tail can pull it back.
        el.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        el.dispatchEvent(new Event('pointerup', { bubbles: true }));
        el.scrollTo(0, el.scrollHeight - el.clientHeight - 500);
      });
      await expect
        .poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
        .toBeGreaterThan(300);
      const initial = await readScroll(scroller);
      expect(initial.scrollTop).toBeGreaterThan(0);
      const expectPreserved = async () => {
        const current = await readScroll(scroller);
        expect(current.clientWidth).toBe(PHONE.viewport.width);
        // Newly measured rows can refine the estimate, but the height must not balloon.
        expect(current.scrollHeight).toBeLessThanOrEqual(initial.scrollHeight * 1.1);
        expect(Math.abs(current.scrollTop - initial.scrollTop)).toBeLessThanOrEqual(5);
      };

      const panel = panelLocator(page, 'computer');
      const under = page.locator('[data-swipe-under-panel]');
      await test.step('open the covering Computer panel', async () => {
        await openPanel(page, room, 'computer');
        await expectPreserved();
      });
      await test.step('reveal the thread mid-drag, then reverse and cancel', async () => {
        await panelSwipe(page, engine, async (move) => {
          await move(120);
          await expect(under).toBeVisible();
          await expect(under).toHaveCSS('content-visibility', 'visible');
          await expectPreserved();
          await page.screenshot({ path: testInfo.outputPath(`${engine}-mid-drag.png`) });
          await move(12);
        });
        await expect(under).toHaveCount(0);
        await expect(panel).toBeVisible();
        await expectPreserved();
      });
      await test.step('commit a swipe-out drag', async () => {
        await panelSwipe(page, engine, async (move) => move(235));
        await expect(panel).toHaveCount(0);
        await expect(scroller).toBeVisible();
        await expectPreserved();
        await page.screenshot({ path: testInfo.outputPath(`${engine}-after-swipe.png`) });
      });
      await test.step('reopen and use Close computer', async () => {
        await openPanel(page, room, 'computer');
        await expectPreserved();
        await closePanel(page, 'computer');
        await expect(scroller).toBeVisible();
        await expectPreserved();
      });
    } finally {
      await context.unrouteAll({ behavior: 'ignoreErrors' });
      await context.close();
      if (engine === 'webkit') await own.close();
    }
  });
}
