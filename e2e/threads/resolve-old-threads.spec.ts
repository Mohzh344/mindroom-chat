import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { COMPACT_VIEW, expectCompactCardCount } from '../helpers/compactCards';
import { createRoom } from '../helpers/createRoom';
import { seedSettings } from '../helpers/designChoices';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  joinRoom,
  matrixFetch,
  registerAgentAccount,
  sendRoomMessage,
  sendStateEvent,
} from '../helpers/matrix';
import {
  closeFilterPopover,
  openFilterFacet,
  selectThreadLayout,
  threadOverview,
} from '../helpers/threadOverview';

const SHOTS = process.env.RESOLVE_OLD_THREADS_SHOTS;
const DAY_MS = 24 * 60 * 60 * 1000;
const TAG = 'supplies';
const DIVIDER = '[data-stale-threads-divider]';

type SeedState = 'read' | 'unread' | 'pinned' | 'snoozed' | 'tagged';

// Tuwunel reserves backdated sends for appservices. Age real messages on read, including
// copies in thread bundles, without changing the writes or the receipts.
const setFixtureTime = async (page: Page, now: Date, timestamps: Map<string, number>) => {
  const ageMessages = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    const event = value as Record<string, unknown>;
    const ts = typeof event.event_id === 'string' ? timestamps.get(event.event_id) : undefined;
    if (ts !== undefined && typeof event.origin_server_ts === 'number') event.origin_server_ts = ts;
    Object.values(event).forEach(ageMessages);
  };
  await page.clock.setFixedTime(now);
  await page.context().route('**/_matrix/client/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (
      url.origin !== HOMESERVER ||
      request.method() !== 'GET' ||
      !/\/(sync|messages|threads|event|context|relations)(\/|$)/.test(url.pathname)
    ) {
      await route.continue();
      return;
    }
    const response = await route.fetch({ timeout: 60_000 }).catch(() => undefined);
    if (!response) {
      await route.abort().catch(() => {});
      return;
    }
    if (!response.ok()) {
      await route.fulfill({ response });
      return;
    }
    const json: unknown = await response.json();
    ageMessages(json);
    await route.fulfill({ response, json });
  });
};

const openWorkshop = async (page: Page) => {
  const reader = await registerDisposableUser(
    `cleanup_${randomUUID().slice(0, 8)}`,
    'cleanup-spec-password'
  );
  const agent = await registerAgentAccount(HOMESERVER, 'workshop');
  const roomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: 'Workshop notes',
    invite: [agent.userId],
  });
  await joinRoom(HOMESERVER, agent.accessToken, roomId);
  await matrixFetch(HOMESERVER, `/profile/${encodeURIComponent(agent.userId)}/displayname`, {
    method: 'PUT',
    accessToken: agent.accessToken,
    body: JSON.stringify({ displayname: 'Workshop Helper' }),
  });
  const encodedRoomId = encodeURIComponent(roomId);
  const now = new Date();
  const fixedTime = now.setUTCHours(12, 0, 0, 0);
  const until = new Date(fixedTime + 7 * DAY_MS).toISOString();
  const timestamps = new Map<string, number>();
  const seed = async (title: string, reply: string, days: number, state: SeedState = 'read') => {
    const id = await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
      msgtype: 'm.text',
      body: title,
    });
    const replyId = await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
      msgtype: 'm.text',
      body: reply,
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: id,
        'm.in_reply_to': { event_id: id },
        is_falling_back: true,
      },
    });
    const ts = fixedTime - days * DAY_MS;
    timestamps.set(id, ts - 1000);
    timestamps.set(replyId, ts);
    if (state !== 'unread') {
      const receipt = `/rooms/${encodedRoomId}/receipt/m.read/${encodeURIComponent(replyId)}`;
      await matrixFetch(HOMESERVER, receipt, {
        method: 'POST',
        accessToken: reader.accessToken,
        body: JSON.stringify({ thread_id: id }),
      });
    }
    if (state === 'pinned') {
      await sendStateEvent(HOMESERVER, reader.accessToken, roomId, 'm.room.pinned_events', '', {
        pinned: [id],
      });
    }
    if (state === 'tagged' || state === 'snoozed') {
      await sendStateEvent(
        HOMESERVER,
        reader.accessToken,
        roomId,
        'com.mindroom.thread.tags',
        JSON.stringify([id, state === 'tagged' ? TAG : state]),
        {
          set_by: reader.userId,
          set_at: new Date(ts).toISOString(),
          ...(state === 'snoozed' ? { data: { until } } : {}),
        }
      );
    }
    return { id, title };
  };
  const oldest = await seed('Retire the sign-in clipboard', 'The sign-in sheet is online.', 52);
  const snoozed = await seed('Check the kiln schedule', 'The firing is booked.', 50, 'snoozed');
  const pinned = await seed('Pin the safety checklist', 'A copy is by the door.', 48, 'pinned');
  const tagged = await seed(
    'Sort the donated hand tools',
    'The wrenches are sorted.',
    44,
    'tagged'
  );
  const unread = await seed('Label the scrap bins', 'The labels are ready to print.', 41, 'unread');
  const newest = await seed('Measure the clamp rack', 'There is room for four more clamps.', 35);
  const medium = await seed('Update the tool lending log', 'The returns are recorded.', 18);
  await seed('Restock the sanding station', 'The sanding discs are here.', 2, 'unread');
  await seed('Sketch the assembly bench', 'The first sketch is ready.', 0, 'unread');
  await seedSettings(page, { tourOffered: true, useSystemTheme: true });
  await setFixtureTime(page, now, timestamps);
  await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
  await page.goto(`/home/${encodedRoomId}/`);
  return { oldest, snoozed, pinned, tagged, unread, newest, medium };
};

const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${SHOTS}/${name}-after.png`, animations: 'disabled' });
};
const button = (scope: Locator, name: string) => scope.getByRole('button', { name, exact: true });
const exactText = (scope: Locator, text: string) => scope.getByText(text, { exact: true });

test.use({ locale: 'en-US', timezoneId: 'UTC', serviceWorkers: 'block', reducedMotion: 'reduce' });
test.describe.configure({ timeout: 180_000 });

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No disposable homeserver at ${HOMESERVER}`);
});

test.afterEach(async ({ context }) => {
  await context.unrouteAll({ behavior: 'ignoreErrors' });
});

test('Compact cleanup reviews, resolves, and restores inactive threads', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { oldest, snoozed, pinned, tagged, unread, newest, medium } = await openWorkshop(page);
  const compact = page.locator(COMPACT_VIEW);
  const toolbar = threadOverview(page).getByRole('toolbar');
  const cleanup = toolbar.locator('[data-stale-cleanup-trigger="toolbar"]');
  const cleanupLabel = 'Clean up · 3';
  const divider = compact.locator(DIVIDER);
  const dividerLabel = exactText(divider, '3 threads inactive for 30 days or more');
  const review = divider.locator('[data-stale-cleanup-trigger="divider"]');
  const dialog = page.getByRole('dialog', { name: 'Resolve inactive threads', exact: true });
  const selected = dialog.getByRole('status');
  const checkbox = (title: string) => dialog.getByRole('checkbox', { name: title, exact: true });
  const stale = [oldest, tagged, newest];
  const cardSelector = (id: string) => `button[data-thread-root-id="${id}"]`;
  const card = (id: string) => compact.locator(cardSelector(id));

  await test.step('List has distinct dividers and both triggers open the dialog', async () => {
    await expectCompactCardCount(compact, 8, { timeout: 60_000 });
    await expect(toolbar.locator('[data-layout-option="list"]')).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    await expect(cleanup).toBeVisible();
    await expect(cleanup).toHaveAccessibleName(cleanupLabel);
    await expect(dividerLabel).toBeVisible();
    await expect(review).toHaveAccessibleName('Review and resolve');
    // With the members panel open, the folded cleanup pill keeps Search on the toolbar's one row.
    const rowControls = [
      cleanup,
      toolbar.locator('[data-layout-option="list"]'),
      button(toolbar, 'Search threads'),
    ];
    const tops = await Promise.all(
      rowControls.map(async (control) => (await control.boundingBox())?.y ?? Number.NaN)
    );
    const toolbarWidth = await toolbar.evaluate((element) => element.clientWidth);
    expect(
      Math.max(...tops) - Math.min(...tops),
      `toolbar ${toolbarWidth}px wide, row tops ${tops.join(', ')}`
    ).toBeLessThanOrEqual(6);
    // The 18-day card separates Older from the stale divider, which does not repeat Older.
    const boundaries = compact.locator(`[data-time-band], ${DIVIDER}, ${cardSelector(medium.id)}`);
    await expect(boundaries).toHaveText([
      'Today',
      'This week',
      'Older',
      new RegExp(medium.title),
      /inactive for 30 days/,
    ]);
    if (SHOTS) await expect(page.getByTestId('client-sync-status')).toBeHidden();
    await shot(page, 'flat-list');
    await cleanup.press('Enter');
    await expect(button(dialog, 'Close')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(cleanup).toBeFocused();

    // Model Safari's pointer activation: the click opens the dialog without focusing its button.
    await review.evaluate((element) => {
      const active = element.ownerDocument.activeElement;
      if (active instanceof HTMLElement) active.blur();
      element.addEventListener('mousedown', (event) => event.preventDefault(), { once: true });
    });
    await expect(page.locator('body')).toBeFocused();
    await review.click();
    await expect(button(dialog, 'Close')).toBeFocused();
  });

  await test.step('Review exclusions and preserve a manual choice across cutoffs', async () => {
    await expect(dialog.getByRole('checkbox')).toHaveCount(3);
    await Promise.all(stale.map(({ title }) => expect(checkbox(title)).toBeChecked()));
    await expect(selected).toHaveText('3 of 3 selected');
    await expect(
      exactText(
        dialog,
        'Resolved threads are not deleted. They stay searchable under Done, and you can reopen them any time.'
      )
    ).toBeVisible();
    const skipped = dialog.locator('details');
    const summary = skipped.locator('summary');
    await expect(summary).toContainText('Skipped automatically (3)');
    await expect(skipped).not.toHaveAttribute('open');
    await summary.click();
    await expect(skipped).toHaveAttribute('open');
    const skippedRow = (title: string) =>
      skipped.locator(':scope > div').filter({ has: page.getByText(title, { exact: true }) });
    await expect(exactText(skippedRow(pinned.title), 'Pinned')).toBeVisible();
    await expect(exactText(skippedRow(unread.title), 'Unread')).toBeVisible();
    await expect(exactText(skippedRow(snoozed.title), 'Snoozed')).toBeVisible();
    await shot(page, 'dialog-open');
    if (SHOTS) {
      await page.emulateMedia({ colorScheme: 'dark' });
      await expect(page.locator('body')).toHaveCSS('color-scheme', 'dark');
      await shot(page, 'dialog-open-dark');
      await page.emulateMedia({ colorScheme: 'light' });
    }

    await button(dialog, '14 days').click();
    await expect(selected).toHaveText('4 of 4 selected');
    await expect(checkbox(medium.title)).toBeChecked();
    await checkbox(tagged.title).uncheck();
    await expect(selected).toHaveText('3 of 4 selected');
    await expect(button(dialog, 'Resolve 3 threads')).toBeEnabled();
    await button(dialog, '30 days').click();
    await expect(selected).toHaveText('2 of 3 selected');
    await expect(checkbox(tagged.title)).not.toBeChecked();
    await button(dialog, 'Select all').click();
    await expect(selected).toHaveText('3 of 3 selected');
  });

  await test.step('Resolve all three and undo the batch', async () => {
    if (SHOTS) {
      await page.evaluate(async () => {
        await document.fonts.ready;
      });
    }
    await button(dialog, 'Resolve 3 threads').click();
    await expect(dialog).toBeHidden();
    await expect(cleanup).toHaveCount(0);
    await expect(divider).toHaveCount(0);
    await Promise.all(stale.map(({ id }) => expect(card(id)).toHaveCount(0)));
    const undo = page.locator('[data-thread-resolve-undo]');
    await expect(exactText(undo, 'Resolved 3 threads')).toBeVisible();
    // Still exercise Undo before expiry if focus restoration regresses.
    await expect
      .soft(compact, 'focus returns to the list when its opener is removed')
      .toBeFocused({ timeout: 1_000 });
    await shot(page, 'undo-pill');
    await undo.locator('[data-thread-resolve-undo-button]').click();
    await Promise.all(stale.map(({ id }) => expect(card(id)).toBeVisible()));
    await expect(cleanup).toHaveAccessibleName(cleanupLabel);
    await expect(dividerLabel).toBeVisible();
  });

  await test.step('Filtering changes only the divider count and replaces Older', async () => {
    const tags = await openFilterFacet(toolbar, 'Tags');
    const option = tags.locator(`[data-tag-option="${TAG}"]`);
    await option.click();
    await closeFilterPopover(toolbar);
    await expectCompactCardCount(compact, 1);
    await expect(card(tagged.id)).toBeVisible();
    await expect(exactText(divider, '1 thread inactive for 30 days or more')).toBeVisible();
    await expect(compact.locator('[data-time-band]')).toHaveCount(0);
    await expect(cleanup).toHaveAccessibleName(cleanupLabel);
    await review.click();
    await expect(selected).toHaveText('1 of 1 selected');
    await expect(checkbox(tagged.title)).toBeChecked();
    await button(dialog, '14 days').click();
    await expect(dialog.getByRole('checkbox')).toHaveCount(1);
    await expect(checkbox(medium.title)).toHaveCount(0);
    await button(dialog, 'Cancel').click();
    await expect(review).toBeFocused();
    await cleanup.click();
    await expect(selected).toHaveText('3 of 3 selected');
    await button(dialog, 'Cancel').click();
    await openFilterFacet(toolbar, 'Tags');
    await option.click();
    await closeFilterPopover(toolbar);
    await expectCompactCardCount(compact, 8);
  });

  await test.step('Group offers cleanup from the folded Quiet header', async () => {
    await selectThreadLayout(toolbar, 'group');
    const quiet = compact.locator('[data-compact-section="quiet"]');
    await expect(quiet.getByRole('button', { name: /^Quiet · / })).toHaveAttribute(
      'aria-expanded',
      'false'
    );
    const quietCleanup = quiet.locator('[data-stale-cleanup-trigger="quiet-header"]');
    await quietCleanup.scrollIntoViewIfNeeded();
    await expect(quietCleanup).toBeInViewport({ ratio: 1 });
    await expect(quietCleanup).toHaveAccessibleName(cleanupLabel);
    await shot(page, 'group-quiet');
  });

  await test.step('Resolving the last Columns match focuses the replacement list', async () => {
    await selectThreadLayout(toolbar, 'columns');
    await button(toolbar, 'Search threads').click();
    await toolbar.locator('[data-search-input]').fill(`tag:${TAG} -is:idle`);
    const board = compact.locator('[data-compact-columns-board]');
    await board.locator('[data-compact-column-rail="quiet"]').click();
    await expect(card(tagged.id)).toBeVisible();
    const quietCleanup = board.locator('[data-stale-cleanup-trigger="quiet-column"]');
    await expect(quietCleanup).toHaveAccessibleName('Clean up · 1');
    await quietCleanup.click();
    await expect(checkbox(tagged.title)).toBeChecked();
    await button(dialog, 'Resolve 1 thread').click();
    await expect(dialog).toBeHidden();
    await expect(board).toHaveCount(0);
    await expectCompactCardCount(compact, 0);
    await expect(compact).toBeFocused();
  });
});
