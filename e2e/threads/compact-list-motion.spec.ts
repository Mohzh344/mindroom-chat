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

// The Compact cards show what a change does to them (src/app/ui/listMotion.tsx): a card whose
// thread got a reply glides to the top, a new thread's card fades in there, and a card that left
// (a thread resolved while the filter hides resolved ones) fades where it stood while the cards
// under it close the gap. Each card moves by the element inside the one the scroll position is
// measured on, so that one stays at rest. The card of a thread that just got a reply also tints
// once, and hiding the filter bar glides every card up to where that leaves it. A row that plays
// costs the list no layout. Set LIST_MOTION_SHOTS=<dir> to save a frame of each change with the
// motion slowed to a tenth.
const PASSWORD = 'compact-list-motion-password';
const RUN = Date.now().toString(36);
const SHOTS = process.env.LIST_MOTION_SHOTS;
const THREAD_COUNT = 8;
const TOPICS = [
  'The export to CSV drops the last column',
  'Password reset emails arrive twice',
  'The calendar sync skips late events',
  'The chart legend is unreadable in the dark theme',
];

type Play = {
  card: string;
  left: boolean;
  hidden: boolean;
  anchor: boolean;
  raised: boolean;
  property?: string;
  /** The pseudo-element it played on, as the card's tint does. */
  pseudo?: string;
};

const threadRelation = (rootId: string) => ({
  rel_type: 'm.thread',
  event_id: rootId,
  is_falling_back: true,
  'm.in_reply_to': { event_id: rootId },
});

const CARDS = '[data-compact-room-view] [data-motion-row] [data-thread-root-id]';

/** The root IDs of the cards, top to bottom. */
const cardOrder = (page: Page) =>
  page
    .locator(CARDS)
    .evaluateAll((cards) => cards.map((card) => card.getAttribute('data-thread-root-id') ?? ''));

/** Records browser events even when a short transition ends before the next Playwright call. */
const recordPlays = (page: Page) =>
  page.addInitScript(() => {
    const plays: Play[] = [];
    Object.assign(window, { listMotionPlays: plays });
    const record = (event: AnimationEvent | TransitionEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement) || !target.closest('[data-compact-room-view]')) return;
      const anchor = target.hasAttribute('data-scroll-anchor');
      const left = target.hasAttribute('inert');
      const property = 'propertyName' in event ? event.propertyName : undefined;
      const tint = target.hasAttribute('data-thread-root-id') && event.pseudoElement === '::after';
      if (!anchor && !left && !tint && !target.hasAttribute('data-motion-row')) return;
      const card =
        target.getAttribute('data-thread-root-id') ??
        target.querySelector('[data-thread-root-id]')?.getAttribute('data-thread-root-id');
      if (!card) return;
      plays.push({
        card,
        left,
        hidden: target.getAttribute('aria-hidden') === 'true',
        anchor,
        raised: Number(target.style.zIndex) > 0,
        property,
        pseudo: event.pseudoElement,
      });
    };
    document.addEventListener('transitionrun', record);
    document.addEventListener('animationstart', record);
  });

const motionPlays = (page: Page, clear = false) =>
  page.evaluate((reset) => {
    const { listMotionPlays: plays } = window as unknown as { listMotionPlays: Play[] };
    return reset ? plays.splice(0) : plays;
  }, clear);

const playsOf = (plays: Play[], card: string, property: string) =>
  plays.filter((play) => play.card === card && play.property === property);

// High enough to show every card: only cards in view play.
test.use({ viewport: { width: 1280, height: 1100 }, video: 'off' });

test.describe('the Compact cards in motion', () => {
  test.beforeEach(async () => {
    test.skip(!(await disposableHomeserverIsUp()), 'needs the disposable homeserver (just hs-up)');
  });

  test('a card glides to the top, a new one fades in, one that left fades out @webkit', async ({
    page,
    browserName,
  }) => {
    test.setTimeout(180_000);
    const reader = await registerDisposableUser(`clm_reader_${RUN}`, PASSWORD);
    const agent = await registerAgentAccount(HOMESERVER, 'helper_motion');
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
        body: `Ticket ${500 + index}: ${TOPICS[index % TOPICS.length] ?? ''}.`,
      });
      // eslint-disable-next-line no-await-in-loop
      await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
        msgtype: 'm.text',
        body: `Looking into ticket ${500 + index} now.`,
        'm.relates_to': threadRelation(rootId),
      });
      rootIds.push(rootId);
    }

    await recordPlays(page);
    await loginWithPassword(page, {
      homeserver: HOMESERVER,
      username: reader.username,
      password: PASSWORD,
    });
    // Resolved threads leave the list. A stored filter of this version takes its statuses from
    // its query (deserializeThreadFilterState), so the query names the one that hides them.
    await seedRoomOverviewState({
      page,
      roomId,
      userId: reader.userId,
      viewMode: 'compact',
      filterState: {
        ...createDefaultThreadFilterState(),
        resolved: 'exclude',
        searchQuery: '-is:resolved',
      },
    });
    await page.goto(`/home/${encodeURIComponent(roomId)}/`);
    await expectRoomCompact(page, true, 60_000);
    const view = page.locator('[data-compact-room-view]');
    await expect(view).toHaveAttribute('data-compact-card-count', String(THREAD_COUNT), {
      timeout: 60_000,
    });
    // The pointer away from the cards, which it would hold in their order.
    await page.mouse.move(5, 5);
    // A row that plays must not have the browser lay out the list. A row that became a stacking
    // context only while it played did, when the play started and when it ended: 20 to 25 ms
    // each time in a list of 600 cards. Other work may lay out the page meanwhile, so one play
    // without a layout is enough.
    if (browserName === 'chromium') {
      const metrics = await page.context().newCDPSession(page);
      await metrics.send('Performance.enable');
      const layouts = async () => {
        const count = (await metrics.send('Performance.getMetrics')).metrics.find(
          ({ name }) => name === 'LayoutCount'
        );
        if (!count) throw new Error('Chromium did not report LayoutCount');
        return count.value;
      };
      const row = view.locator('[data-motion-row]').nth(2);
      await expect(async () => {
        const before = await layouts();
        await row.evaluate(async (element: HTMLElement) => {
          const { transition, translate } = element.style;
          try {
            element.style.transition = 'none';
            element.style.translate = '0px 20px';
            getComputedStyle(element).getPropertyValue('translate');
            element.style.transition = 'translate 120ms linear';
            element.style.translate = 'none';
            const glide = element
              .getAnimations()
              .find(
                (animation) =>
                  animation instanceof CSSTransition && animation.transitionProperty === 'translate'
              );
            if (!glide) throw new Error('No CSS translate transition on the row');
            await glide.finished;
          } finally {
            element.style.transition = transition;
            element.style.translate = translate;
          }
          await new Promise((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(resolve));
          });
        });
        expect((await layouts()) - before, 'layouts while a row played').toBe(0);
      }).toPass({ timeout: 20_000 });
      await metrics.detach();
    }
    const slow =
      SHOTS && browserName === 'chromium' ? await page.context().newCDPSession(page) : undefined;
    await slow?.send('Animation.enable');
    await slow?.send('Animation.setPlaybackRate', { playbackRate: 0.1 });
    const shot = async (name: string) => {
      if (!SHOTS || !slow) return;
      // Within the second after which the list ends a play the browser has not ended.
      await page.waitForTimeout(600);
      await page.screenshot({ path: `${SHOTS}/${name}.png` });
    };
    await motionPlays(page, true);

    // 1. A reply in the oldest visible thread: its card glides to the top.
    const oldest = rootIds[0] ?? '';
    await expect(view.locator(`[data-thread-root-id="${oldest}"]`)).toBeInViewport();
    await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
      msgtype: 'm.text',
      body: 'Found it: the exporter does not quote commas.',
      'm.relates_to': threadRelation(oldest),
    });
    await expect.poll(async () => (await cardOrder(page))[0], { timeout: 30_000 }).toBe(oldest);
    await expect(async () => {
      const moved = await motionPlays(page);
      expect(playsOf(moved, oldest, 'translate'), 'the card that moved up').toMatchObject([
        { raised: true },
      ]);
      expect(playsOf(moved, oldest, 'z-index'), 'stacking order does not animate').toEqual([]);
      expect(playsOf(moved, rootIds[1] ?? '', 'translate'), 'a card it passed').toHaveLength(1);
      expect(
        moved.filter((play) => play.anchor),
        'plays on a measured element'
      ).toEqual([]);
      expect(
        moved.filter((play) => play.card === oldest && play.pseudo === '::after'),
        'the tint of the card whose thread just got a reply'
      ).toHaveLength(1);
    }).toPass({ timeout: 10_000 });
    await shot('1-reply-moves-up');

    // 2. The agent starts a thread: its card fades in at the top.
    await motionPlays(page, true);
    const fresh = await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
      msgtype: 'm.text',
      body: 'Update: the deploy of build 1302 finished.',
    });
    await expect.poll(async () => (await cardOrder(page))[0], { timeout: 30_000 }).toBe(fresh);
    await expect(async () => {
      const entered = await motionPlays(page);
      expect(playsOf(entered, fresh, 'opacity'), 'the new card fades in').toHaveLength(1);
      expect(playsOf(entered, oldest, 'translate'), 'the card under it glides').toHaveLength(1);
    }).toPass({ timeout: 10_000 });
    await shot('2-new-card-enters');

    // 3. A resolved thread leaves: its card fades where it stood, then is gone.
    await motionPlays(page, true);
    const resolved = (await cardOrder(page))[2] ?? '';
    const shell = page.locator(`[data-scroll-anchor="${resolved}"]`);
    await shell.hover();
    await shell.locator('[data-compact-thread-resolve="true"]').click();
    await expect(view).toHaveAttribute('data-compact-card-count', String(THREAD_COUNT), {
      timeout: 30_000,
    });
    await expect(async () => {
      const left = await motionPlays(page);
      expect(
        playsOf(left, resolved, 'opacity'),
        'the leaving card fades and is inaccessible'
      ).toMatchObject([{ left: true, hidden: true }]);
      expect(playsOf(left, resolved, 'scale'), 'the leaving card shrinks').toHaveLength(1);
    }).toPass({ timeout: 10_000 });
    await shot('3-resolved-card-leaves');
    await slow?.send('Animation.setPlaybackRate', { playbackRate: 1 });
    await expect(page.locator('[data-compact-room-view] [inert]')).toHaveCount(0);
    expect(await cardOrder(page)).not.toContain(resolved);

    // 4. The header's filter button hides the bar: the cards glide up to where that leaves them.
    await slow?.send('Animation.setPlaybackRate', { playbackRate: 0.1 });
    await motionPlays(page, true);
    await page.locator('[data-thread-filter-bar-toggle]').first().click();
    await expect
      .poll(async () => playsOf(await motionPlays(page), fresh, 'translate').length, {
        message: 'the first card glides up',
        timeout: 10_000,
      })
      .toBe(1);
    await shot('4-filter-bar-hides');
  });
});
