import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  createDefaultThreadFilterState,
  joinRoom,
  registerAgentAccount,
  seedRoomOverviewState,
  sendRoomMessage,
} from '../helpers/matrix';
import { expectRoomCompact } from '../helpers/roomViewSwitch';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';

// A press on a Compact card that glides to a new place (src/app/ui/listMotion.tsx) opens that
// card's thread. A browser sends a click whose press and release hit different elements to the
// element that holds both. A card that glided on from under a held pointer took the release to
// the card beside it, the click went to the list, and the pressed thread never opened: a reader
// who went back to the list and pressed a card while it sorted itself anew pressed for nothing.
const PASSWORD = 'compact-press-gliding-password';
const RUN = Date.now().toString(36);
const THREAD_COUNT = 4;
const CARDS = '[data-compact-room-view] [data-motion-row] [data-thread-root-id]';
/** How long the press is held: a person's slow click, and less than the list lets a play last. */
const HOLD_MS = 550;
/** How long the press lasts after a card arrived under it: longer than the cards' glide. */
const ARRIVAL_HOLD_MS = 400;
/** How long the page is busy after a press: its next frame comes that late, most of a glide. */
const BUSY_MS = 150;
/** How far inside the card's edge the press lands: the card glides this far in the hold. */
const FROM_EDGE = 15;

const threadRelation = (rootId: string) => ({
  rel_type: 'm.thread',
  event_id: rootId,
  is_falling_back: true,
  'm.in_reply_to': { event_id: rootId },
});

/** A room of `THREAD_COUNT` answered threads, open in Compact, with the pointer off the cards. */
const openRoom = async (page: Page, label: string) => {
  const reader = await registerDisposableUser(`cpg_${label}_${RUN}`, PASSWORD);
  const agent = await registerAgentAccount(HOMESERVER, `helper_${label}`);
  const roomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: 'Support queue',
    invite: [agent.userId],
  });
  await joinRoom(HOMESERVER, agent.accessToken, roomId);
  const rootIds: string[] = [];
  for (let index = 0; index < THREAD_COUNT; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    const rootId = await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
      msgtype: 'm.text',
      body: `Ticket ${700 + index}: the export stops at row ${100 * (index + 1)}.`,
    });
    // eslint-disable-next-line no-await-in-loop
    await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
      msgtype: 'm.text',
      body: `Looking into ticket ${700 + index} now.`,
      'm.relates_to': threadRelation(rootId),
    });
    rootIds.push(rootId);
  }

  // Which card each press landed in, and where that card stood once the list had seen the press
  // (a glide runs on for the milliseconds until then, up to 1.3 px each in WebKit).
  await page.addInitScript(() => {
    const pressed: (string | null)[] = [];
    const tops: number[] = [];
    Object.assign(window, { pressedCards: pressed, pressedTops: tops });
    window.addEventListener(
      'pointerdown',
      (event) => {
        const card =
          event.target instanceof Element && event.target.closest('[data-thread-root-id]');
        pressed.push(card ? card.getAttribute('data-thread-root-id') : null);
      },
      true
    );
    window.addEventListener('pointerdown', (event) => {
      const card = event.target instanceof Element && event.target.closest('[data-thread-root-id]');
      if (card) tops.push(card.getBoundingClientRect().top);
    });
  });
  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: reader.username,
    password: PASSWORD,
  });
  await seedRoomOverviewState({
    page,
    roomId,
    userId: reader.userId,
    viewMode: 'compact',
    // A stored filter of this version takes its statuses from its query.
    filterState: {
      ...createDefaultThreadFilterState(),
      resolved: 'exclude',
      searchQuery: '-is:resolved',
    },
  });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  await expectRoomCompact(page, true, 60_000);
  await expect(page.locator(CARDS)).toHaveCount(THREAD_COUNT, { timeout: 60_000 });
  // The pointer away from the cards, which it would hold in their order.
  await page.mouse.move(5, 5);
  return { agent, roomId, rootIds };
};

/** A reply in the second thread from the top: its card glides up one place, past the first. */
const secondCardGlides = async (
  page: Page,
  room: Awaited<ReturnType<typeof openRoom>>,
  rate: number
) => {
  const second = room.rootIds[THREAD_COUNT - 2] ?? '';
  await expect
    .poll(() => page.locator(CARDS).nth(1).getAttribute('data-thread-root-id'))
    .toBe(second);
  // Arm the observer before the reply, so the card's short glide cannot finish before we see it.
  await page.evaluate(
    ({ rootId, playbackRate }) => {
      const state = window as unknown as { glideStarted?: boolean };
      state.glideStarted = false;
      const slow = (event: TransitionEvent) => {
        const row = event.target;
        if (
          event.propertyName !== 'translate' ||
          !(row instanceof HTMLElement) ||
          !row.matches('[data-motion-row]') ||
          row.querySelector('[data-thread-root-id]')?.getAttribute('data-thread-root-id') !== rootId
        )
          return;
        const glide = row
          .getAnimations()
          .find(
            (animation) =>
              animation instanceof CSSTransition && animation.transitionProperty === 'translate'
          );
        if (!glide) return;
        glide.playbackRate = playbackRate;
        state.glideStarted = true;
        document.removeEventListener('transitionrun', slow);
      };
      document.addEventListener('transitionrun', slow);
    },
    { rootId: second, playbackRate: rate }
  );
  await sendRoomMessage(HOMESERVER, room.agent.accessToken, room.roomId, {
    msgtype: 'm.text',
    body: 'Found it: the exporter stops at the first empty cell.',
    'm.relates_to': threadRelation(second),
  });
  await page.waitForFunction(() => (window as unknown as { glideStarted?: boolean }).glideStarted);
  return { second, card: page.locator(`${CARDS}[data-thread-root-id="${second}"]`) };
};

/** The press landed on `rootId`'s card, and its thread is open. */
const expectOpened = async (page: Page, rootId: string) => {
  expect(
    await page.evaluate(() => (window as unknown as { pressedCards: unknown[] }).pressedCards),
    'the press landed on the card'
  ).toEqual([rootId]);
  await expect(page.locator('[data-thread-context-banner]')).toBeVisible({ timeout: 10_000 });
  await expect(page).toHaveURL(new RegExp(encodeURIComponent(rootId).replace(/[$.]/g, '\\$&')));
};

test.use({ video: 'off' });

test.describe('a press on a Compact card in motion', () => {
  test.beforeEach(async () => {
    test.skip(!(await disposableHomeserverIsUp()), 'needs the disposable homeserver (just hs-up)');
  });

  // Also in the `webkit` project, where the press was first seen to open nothing.
  test('opens the card it started on', { tag: '@webkit' }, async ({ page }) => {
    test.setTimeout(120_000);
    // Slow the motion to a tenth so the press lands near the start of the glide.
    const { second, card } = await secondCardGlides(page, await openRoom(page, 'glide'), 0.1);

    // The card moves up: a press near its lower edge is left behind by it during the hold.
    const box = await card.boundingBox();
    if (!box) throw new Error('the card that glides has no box');
    await page.mouse.move(box.x + box.width / 2, box.y + box.height - FROM_EDGE);
    await page.mouse.down();
    await page.waitForTimeout(HOLD_MS);
    await page.mouse.up();

    await expectOpened(page, second);
  });

  // A pause takes hold at the browser's next frame, which a busy page draws late: the card glided
  // on until then.
  test(
    'holds the card where the press found it on a busy page',
    { tag: '@webkit' },
    async ({ page }) => {
      test.setTimeout(120_000);
      const room = await openRoom(page, 'busy');
      // Busy right after the press, once the list has seen it.
      await page.evaluate((ms) => {
        window.addEventListener(
          'pointerdown',
          () => {
            const end = performance.now() + ms;
            while (performance.now() < end) Math.random();
          },
          { once: true }
        );
      }, BUSY_MS);
      const { second, card } = await secondCardGlides(page, room, 0.5);

      const box = await card.boundingBox();
      if (!box) throw new Error('the card that glides has no box');
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.waitForTimeout(BUSY_MS);
      const { top, transition } = await card.evaluate((element) => {
        const row = element.closest<HTMLElement>('[data-motion-row]');
        return { top: element.getBoundingClientRect().top, transition: row?.style.transition };
      });
      const pressedTop = await page.evaluate(
        () => (window as unknown as { pressedTops: number[] }).pressedTops[0]
      );
      await page.mouse.up();

      expect(transition, 'the press pins the row instead of pausing a transition').toBe('none');
      expect(
        Math.abs(top - (pressedTop ?? NaN)),
        'how far the card moved under the press'
      ).toBeLessThan(1);
      await expectOpened(page, second);
    }
  );

  test.describe('with a card that arrives', () => {
    // A service worker's requests pass no route in WebKit: without one, /sync does.
    test.use({ serviceWorkers: 'block' });

    // The list changes while the pointer is down: its plays start under the press.
    test(
      'opens the card it started on when a card arrives during the press',
      { tag: '@webkit' },
      async ({ page, context }) => {
        test.setTimeout(120_000);
        // The answers of /sync wait at a gate while it is shut, so the new card's arrival can be
        // let in right after the pointer went down.
        let shut: Promise<void> | undefined;
        let open: () => void = () => undefined;
        const waiting: string[] = [];
        await context.route(/\/_matrix\/client\/(?:v3|r0)\/sync(?:\?|$)/, async (route) => {
          // A page that closed meanwhile has no request left to answer.
          const response = await route.fetch({ timeout: 60_000 }).catch(() => undefined);
          if (!response) return;
          if (shut) {
            waiting.push(await response.text());
            await shut;
          }
          await route.fulfill({ response }).catch(() => undefined);
        });
        const { agent, roomId, rootIds } = await openRoom(page, 'arrive');
        const first = rootIds[THREAD_COUNT - 1] ?? '';
        await expect
          .poll(() => page.locator(CARDS).first().getAttribute('data-thread-root-id'))
          .toBe(first);

        // The agent's answer in the main timeline is a new card, which leads the list.
        shut = new Promise<void>((resolve) => {
          open = resolve;
        });
        const arrival = await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
          msgtype: 'm.text',
          body: 'Heads up: the exporter restarts in five minutes.',
        });
        await expect.poll(() => waiting.some((answer) => answer.includes(arrival))).toBe(true);

        // The new card pushes the first one down: a press near its upper edge is left behind by it.
        const box = await page.locator(`${CARDS}[data-thread-root-id="${first}"]`).boundingBox();
        if (!box) throw new Error('the first card has no box');
        await page.mouse.move(box.x + box.width / 2, box.y + FROM_EDGE);
        await page.mouse.down();
        open();
        shut = undefined;
        await expect(page.locator(`${CARDS}[data-thread-root-id="${arrival}"]`)).toHaveCount(1);
        await page.waitForTimeout(ARRIVAL_HOLD_MS);
        await page.mouse.up();

        await expectOpened(page, first);
      }
    );
  });
});
