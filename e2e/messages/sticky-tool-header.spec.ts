import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  createDefaultThreadFilterState,
  joinRoom,
  registerAgentAccount,
  seedRoomOverviewState,
  sendRoomMessage,
} from '../helpers/matrix';

// Set STICKY_TOOL_HEADER_SHOTS=<dir> for thread, Classic, and phone screenshots.
const SHOTS = process.env.STICKY_TOOL_HEADER_SHOTS;
const PASSWORD = 'sticky-tool-header-fixture-password';
const COLLAPSE_GAP = 8;
const FILTER_BAR = '[data-room-thread-overview]';

const threadRelation = (rootId: string) => ({
  rel_type: 'm.thread',
  event_id: rootId,
  is_falling_back: true,
  'm.in_reply_to': { event_id: rootId },
});

const seedThread = async () => {
  const reader = await registerDisposableUser(`sht_reader_${randomUUID().slice(0, 8)}`, PASSWORD);
  const agent = await registerAgentAccount(HOMESERVER, 'atlas');
  const roomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: 'Sample Sky Atlas',
    invite: [agent.userId],
  });
  await joinRoom(HOMESERVER, agent.accessToken, roomId);
  const rootId = await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'Check the mock atlas tiles against the printed key.',
  });
  return { reader, agent, roomId, rootId };
};

const seed = async (roomMessage: boolean) => {
  const { reader, agent, roomId, rootId } = await seedThread();
  const calls = Array.from({ length: 10 }, (_, i) => ({
    type: 'tool_call_completed',
    tool_name: 'inspect_tile',
    args_preview: `tile=tile-${i + 1}.svg`,
    result_preview: `Tile ${i + 1}: key matched`,
  }));
  const intro = Array.from({ length: 8 }, (_, i) => `Reference sheet ${i + 1} loaded.`);
  const notes = Array.from({ length: 24 }, (_, i) => `Index entry ${i + 1}: ready for print.`);
  const markers = calls.map(({ tool_name }, i) => `🔧 \`${tool_name}\` [${i + 1}]`);
  const replyId = await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
    msgtype: 'm.text',
    body: [...intro, ...markers, ...notes].join('\n\n'),
    format: 'org.matrix.custom.html',
    formatted_body:
      `<p>${intro.join('<br>')}</p>` +
      markers.map((mark) => `<p>${mark.replace(/`([^`]+)`/g, '<code>$1</code>')}</p>`).join('') +
      `<p>${notes.join('<br>')}</p>`,
    'io.mindroom.stream_status': 'completed',
    'io.mindroom.tool_trace': { version: 2, events: calls },
    // Threads view shows room messages, not the replies inside their threads.
    'm.relates_to': roomMessage ? undefined : threadRelation(rootId),
  });
  return { reader, roomId, rootId, replyId };
};

type ScrollTarget = number | 'bottom';
type GeometryOptions = { chromeSelectors: string[]; next?: ScrollTarget };

const readGeometry = (toggle: Locator, options: GeometryOptions) =>
  toggle.evaluate(async (button, { chromeSelectors, next }) => {
    let scroller = button.closest('[data-timeline-rows]')?.parentElement;
    while (
      scroller &&
      !['auto', 'scroll', 'overlay'].includes(getComputedStyle(scroller).overflowY)
    ) {
      scroller = scroller.parentElement;
    }
    if (!scroller) throw new Error('Tool disclosure has no timeline scroller');
    if (next !== undefined) scroller.scrollTop = next === 'bottom' ? scroller.scrollHeight : next;
    await new Promise<void>((done) => {
      requestAnimationFrame(() => requestAnimationFrame(() => done()));
    });
    const rect = scroller.getBoundingClientRect();
    const { scrollPaddingBottom } = getComputedStyle(scroller);
    const { x, y, height } = button.getBoundingClientRect();
    const icon = button.firstElementChild?.getBoundingClientRect();
    if (!icon) throw new Error('Tool disclosure has no icon');
    const top = scroller.scrollTop;
    const chromeBottom = Math.max(
      ...chromeSelectors.map((selector) => {
        const bar = document.querySelector(selector);
        if (!bar) throw new Error(`Missing timeline chrome: ${selector}`);
        return bar.getBoundingClientRect().bottom;
      })
    );
    return {
      x,
      y,
      height,
      iconX: icon.x,
      iconDocY: icon.y + top,
      top,
      max: scroller.scrollHeight - scroller.clientHeight,
      horizontalOverflow: scroller.scrollWidth - scroller.clientWidth,
      // Scroll padding can extend below the chrome's painted edge.
      visibleTop: chromeBottom,
      visibleBottom: rect.bottom - (parseFloat(scrollPaddingBottom) || 0),
    };
  }, options);

type Geometry = Awaited<ReturnType<typeof readGeometry>>;
const gapAtEnd = ({ y, top, max, visibleTop }: Geometry) => y + top - max - visibleTop;

const expectIconUnmoved = (before: Geometry, after: Geometry) => {
  expect(Math.abs(after.iconX - before.iconX), 'icon horizontal shift').toBeLessThanOrEqual(0.5);
  expect(Math.abs(after.iconDocY - before.iconDocY), 'icon vertical shift').toBeLessThanOrEqual(
    0.5
  );
};

const expectPinned = async (
  measure: (target?: ScrollTarget) => Promise<Geometry>,
  target: ScrollTarget
) => {
  await measure(target);
  await expect
    .poll(async () => {
      const { top, max } = await measure();
      return Math.abs(top - (target === 'bottom' ? max : target));
    })
    .toBeLessThanOrEqual(2);
  const geometry = await measure();
  expect(geometry.y, 'toggle clears each actual header and filter bar').toBeGreaterThanOrEqual(
    geometry.visibleTop
  );
  expect(geometry.y).toBeLessThanOrEqual(geometry.visibleTop + 8);
  return geometry;
};

const collapseAtPointer = async (page: Page, toggle: Locator, lastResult: Locator) => {
  // Click at the pinned location without Playwright auto-scrolling the element into view.
  const box = (await toggle.boundingBox())!;
  const click = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await page.mouse.click(click.x, click.y);
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(lastResult).toHaveCount(0);
  return click;
};

const expectToggleAtPoint = (toggle: Locator, click: { x: number; y: number }) =>
  expect
    .poll(() =>
      toggle.evaluate((el, { x, y }) => el.contains(document.elementFromPoint(x, y)), click)
    )
    .toBe(true);

const expectCollapsedTouchTarget = async (toggle: Locator) => {
  const hits = await toggle.evaluate((button) => {
    const { x, y, width, height } = button.getBoundingClientRect();
    const cx = x + width / 2;
    const cy = y + height / 2;
    return [-23, -21, 21, 23].map((dy) => document.elementFromPoint(cx, cy + dy) === button);
  });
  expect(hits, 'only points within the 44px vertical touch target hit the toggle').toEqual([
    false,
    true,
    true,
    false,
  ]);
};

const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  await page.mouse.move(0, 0);
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
};

test.use({ viewport: { width: 1280, height: 720 }, colorScheme: 'dark', reducedMotion: 'reduce' });

for (const surface of ['thread', 'classic', 'threaded'] as const) {
  test(`pins and collapses an expanded tool header in ${surface} view`, async ({ page }) => {
    test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
    const thread = surface === 'thread';
    const threaded = surface === 'threaded';
    const { reader, roomId, rootId, replyId } = await seed(threaded);
    await loginWithPassword(page, {
      homeserver: HOMESERVER,
      username: reader.username,
      password: PASSWORD,
      showToolCalls: !thread,
    });
    if (!thread) {
      await seedRoomOverviewState({
        page,
        roomId,
        userId: reader.userId,
        viewMode: surface,
        // Keep chronological room messages while displaying the real Threads filter bar.
        filterState: { ...createDefaultThreadFilterState(), sortBy: 'natural' },
      });
    }
    const route = `/home/${encodeURIComponent(roomId)}`;
    await page.goto(thread ? `${route}?threadId=${encodeURIComponent(rootId)}` : route);

    const header = thread ? '[data-thread-context-banner]' : '[data-room-header="true"]';
    await expect(page.locator(header)).toBeVisible();
    if (threaded) await expect(page.locator(FILTER_BAR)).toBeVisible();
    const rows = page.locator(
      thread ? '[data-timeline-rows][data-thread-count]' : '[data-testid="room-virtual-inner"]'
    );
    const reply = rows.locator(`[data-message-id="${replyId}"]`);
    await expect(reply).toBeVisible({ timeout: 30_000 });
    const cog = reply.locator('[data-tool-calls-fold] > button');
    const toggle = reply.getByRole('button', { name: /^Ran 10 tool calls\b/ });
    if (!thread) {
      await expect(cog).toHaveCount(0);
    } else {
      await expect(toggle).toHaveCount(0);
      await expect(cog).toHaveAttribute('aria-expanded', 'false');
      await cog.click();
    }
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    const chromeSelectors = threaded ? [header, FILTER_BAR] : [header];
    const measure = (next?: ScrollTarget) => readGeometry(toggle, { chromeSelectors, next });
    const shotPrefix = thread ? 'thread' : 'room';

    // Fit the trailing notes to the pane's real chrome. At the very end the expanded group can
    // still pin, and on collapse the browser's scroll limit leaves the toggle under the click.
    await expect(page.getByTestId('client-sync-status')).toHaveCount(0);
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    const initial = await measure('bottom');
    expect(initial.max).toBeGreaterThan(0);
    const viewport = page.viewportSize()!;
    await page.setViewportSize({
      ...viewport,
      height: viewport.height + Math.round(COLLAPSE_GAP - gapAtEnd(initial)),
    });
    await expect
      .poll(async () => Math.abs(gapAtEnd(await measure('bottom')) - COLLAPSE_GAP))
      .toBeLessThanOrEqual(4);
    const folded = await measure('bottom');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const lastResult = reply.getByRole('button', { name: 'Tile 10: key matched' });
    await expect(lastResult).toBeAttached();
    await expect.poll(async () => (await measure()).max - folded.max).toBeGreaterThan(96);

    const expanded = await measure();
    const partway = await expectPinned(measure, Math.round((folded.max + expanded.max) / 2));
    expect(partway.top - folded.top).toBeGreaterThan(48);
    if (!threaded) await shot(page, `${shotPrefix}-expanded`);

    if (thread) {
      const earlier = reply.getByRole('button', { name: 'Tile 2: key matched' });
      const next = reply.getByRole('button', { name: 'Tile 3: key matched' });
      const pinned = await measure();
      const result = (await earlier.boundingBox())!;
      // Center Tile 2 behind the pinned header. It can be in the scroll viewport even if it's
      // above the scroll-padding edge.
      const covered = await expectPinned(
        measure,
        Math.round(pinned.top + result.y - pinned.y - (pinned.height - result.height) / 2)
      );
      const hidden = (await earlier.boundingBox())!;
      expect(hidden.y).toBeGreaterThanOrEqual(covered.y);
      expect(hidden.y + hidden.height).toBeLessThanOrEqual(covered.y + covered.height);

      await next.evaluate((button) => button.focus({ preventScroll: true }));
      await expect(next).toBeFocused();
      await page.keyboard.press('Shift+Tab');
      await expect(earlier).toBeFocused();
      await expect
        .poll(async () => {
          const { y, height } = await measure();
          return (await earlier.boundingBox())!.y - (y + height);
        })
        .toBeGreaterThanOrEqual(-1);
    }

    const bottom = await expectPinned(measure, 'bottom');
    expect(bottom.top - partway.top).toBeGreaterThan(48);
    expect(Math.abs(bottom.y - partway.y)).toBeLessThanOrEqual(2);

    const click = await collapseAtPointer(page, toggle, lastResult);
    await expectToggleAtPoint(toggle, click);
    const closed = await measure();
    expect(closed.y).toBeGreaterThanOrEqual(closed.visibleTop - 2);
    expect(closed.y + closed.height).toBeLessThanOrEqual(closed.visibleBottom + 2);
    if (!threaded) await shot(page, `${shotPrefix}-collapsed`);

    if (thread) {
      // The original viewport gives the pinned toggle room before the folded scroll limit.
      await page.setViewportSize(viewport);
      const midFolded = await measure(0);
      const naturalY = midFolded.y + midFolded.top;
      const pinStart = naturalY - midFolded.visibleTop;
      const margin = 32;

      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await expect(lastResult).toBeAttached();
      expectIconUnmoved(midFolded, await measure(0));
      const middle = await expectPinned(measure, Math.round((pinStart + midFolded.max) / 2));
      expect(midFolded.max - middle.top).toBeGreaterThan(margin);
      // Without a scroll adjustment the folded toggle would be above the click point.
      expect(naturalY - middle.top + midFolded.height).toBeLessThan(middle.y + middle.height / 2);

      const midClick = await collapseAtPointer(page, toggle, lastResult);
      await expect
        .poll(async () => Math.abs((await measure()).max - midFolded.max))
        .toBeLessThanOrEqual(2);
      const midClosed = await measure();
      expect(midClosed.top).toBeGreaterThan(margin);
      expect(midClosed.max - midClosed.top).toBeGreaterThan(margin);
      await expectToggleAtPoint(toggle, midClick);
    }
  });
}

test.describe('phone tool header', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test('keeps the expanded header slim before and after it sticks', async ({ page }) => {
    test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
    const { reader, roomId, rootId, replyId } = await seed(false);
    await loginWithPassword(page, {
      homeserver: HOMESERVER,
      username: reader.username,
      password: PASSWORD,
      showToolCalls: false,
    });
    await page.goto(`/home/${encodeURIComponent(roomId)}?threadId=${encodeURIComponent(rootId)}`);
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    const header = '[data-thread-context-banner]';
    await expect(page.locator(header)).toBeVisible();
    const reply = page.locator(
      `[data-timeline-rows][data-thread-count] [data-message-id="${replyId}"]`
    );
    await reply.locator('[data-tool-calls-fold] > button').tap();
    const toggle = reply.getByRole('button', { name: /^Ran 10 tool calls\b/ });
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const measure = (next?: ScrollTarget) =>
      readGeometry(toggle, { chromeSelectors: [header], next });
    const collapsed = await measure(0);
    expect(collapsed.top).toBe(0);
    expect(collapsed.height, 'collapsed header stays visually slim').toBeLessThanOrEqual(28);
    expect(collapsed.horizontalOverflow).toBeLessThanOrEqual(0);
    await expectCollapsedTouchTarget(toggle);
    await shot(page, 'phone-collapsed');

    await toggle.tap();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const normal = await measure(0);
    expect(normal.top).toBe(0);
    expectIconUnmoved(collapsed, normal);
    expect(Math.abs(normal.x - collapsed.x), 'toggle horizontal shift').toBeLessThanOrEqual(0.5);
    expect(Math.abs(normal.y - collapsed.y), 'toggle vertical shift').toBeLessThanOrEqual(0.5);
    expect(normal.horizontalOverflow).toBeLessThanOrEqual(0);
    expect(normal.height, 'phone header is as slim as desktop').toBeLessThanOrEqual(28);
    expect(await toggle.evaluate((button) => getComputedStyle(button, '::after').content)).toBe(
      'none'
    );
    expect(normal.y).toBeGreaterThan(normal.visibleTop + 8);
    await shot(page, 'phone-expanded');
    const pinned = await expectPinned(measure, Math.round(normal.y - normal.visibleTop + 200));
    const further = await expectPinned(measure, pinned.top + 40);
    expect(Math.abs(further.y - pinned.y)).toBeLessThanOrEqual(2);
    await shot(page, 'phone-stuck');
    expect(pinned.height).toBe(normal.height);
    const lastResult = reply.getByRole('button', { name: 'Tile 10: key matched' });
    const box = (await toggle.boundingBox())!;
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(lastResult).toHaveCount(0);
    // The timeline commits its smaller scroll extent after the panel closes.
    await expect
      .poll(async () => {
        const closed = await measure();
        return (
          closed.max < pinned.max &&
          closed.y >= closed.visibleTop &&
          closed.y + closed.height <= closed.visibleBottom
        );
      })
      .toBe(true);
    const closed = await measure();
    expect(closed.height, 'collapsed header stays visually slim').toBeLessThanOrEqual(28);
    await expectCollapsedTouchTarget(toggle);
  });

  test('keeps taps on the first live shell step separate from the collapsed header', async ({
    page,
  }) => {
    test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
    const { reader, agent, roomId, rootId } = await seedThread();
    const replyId = await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
      msgtype: 'm.text',
      body: '🔧 `bash` [1] ⏳',
      format: 'org.matrix.custom.html',
      formatted_body: '<p>🔧 <code>bash</code> [1] ⏳</p>',
      'io.mindroom.stream_status': 'streaming',
      'io.mindroom.tool_trace': {
        version: 2,
        events: [
          { type: 'tool_call_started', tool_name: 'bash', args_preview: 'command=ls tiles' },
        ],
      },
      'm.relates_to': threadRelation(rootId),
    });
    await loginWithPassword(page, {
      homeserver: HOMESERVER,
      username: reader.username,
      password: PASSWORD,
    });
    await page.goto(`/home/${encodeURIComponent(roomId)}?threadId=${encodeURIComponent(rootId)}`);
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);

    const reply = page.locator(`[data-message-id="${replyId}"]`);
    const toggle = reply.getByRole('button', { name: /^Running 1 tool call\b/ });
    const step = reply.locator('[data-live-shell]').getByRole('button');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(step).toBeVisible();
    await expectCollapsedTouchTarget(toggle);
    const hits = await step.evaluate((button) => {
      const { x, y, width } = button.getBoundingClientRect();
      return [1, 2].map((dy) => button.contains(document.elementFromPoint(x + width / 2, y + dy)));
    });
    expect(hits, 'the top of the shell step belongs to the step, not the header').toEqual([
      true,
      true,
    ]);
    await shot(page, 'phone-running-shell');
  });
});
