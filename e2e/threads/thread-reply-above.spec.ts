import { expect, test, type Page, type Request } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { DISPOSABLE_HOMESERVER as HS, registerDisposableUser } from '../helpers/disposableAccounts';
import {
  createDefaultThreadFilterState,
  joinRoom,
  matrixFetch,
  registerAgentAccount,
  seedRoomOverviewState,
  sendRoomMessage,
} from '../helpers/matrix';

const STREAMING = 'I’m checking the sample release package.';
const FINISHED = 'Release review complete: all three sample builds are ready to ship.';
const MID_TURN = 'The staging manifest is attached to the review checklist.';
const VIEW = 'Scout finished · View';
const DISMISS = 'Dismiss reply notice';

const setup = async (page: Page) => {
  const reader = await registerDisposableUser(
    `release_${Date.now()}_${test.info().testId.slice(-6)}`,
    'release-example-test-password'
  );
  const agent = await registerAgentAccount(HS, 'scout');
  for (const [account, displayname] of [
    [agent, 'Scout'],
    [reader, 'Riley'],
  ] as const) {
    await matrixFetch(HS, `/profile/${encodeURIComponent(account.userId)}/displayname`, {
      method: 'PUT',
      accessToken: account.accessToken,
      body: JSON.stringify({ displayname }),
    });
  }
  const roomId = await createRoom(HS, reader.accessToken, {
    name: 'Release Studio',
    invite: [agent.userId],
  });
  await joinRoom(HS, agent.accessToken, roomId);
  const send = (token: string, body: string, extra = {}) =>
    sendRoomMessage(HS, token, roomId, { msgtype: 'm.text', body, ...extra });
  const rootId = await send(reader.accessToken, 'Can we ship the sample release?');
  const inThread = {
    'm.relates_to': {
      rel_type: 'm.thread',
      event_id: rootId,
      is_falling_back: true,
      'm.in_reply_to': { event_id: rootId },
    },
  };
  const replyId = await send(agent.accessToken, STREAMING, {
    ...inThread,
    'io.mindroom.stream_status': 'streaming',
  });
  // Put the streamed reply outside both the virtual window and Activity’s 40-reply window.
  for (let i = 1; i <= 41; i += 1) {
    await send(
      reader.accessToken,
      `Sample build ${i}: artifacts uploaded to the release folder.\nThe checksum matches the staging manifest.\nThe QA log is ready for review.`,
      inThread
    );
  }
  await send(
    reader.accessToken,
    'The test report and the QA checklist are in the package.',
    inThread
  );
  await send(reader.accessToken, MID_TURN, inThread);
  const finish = () =>
    send(agent.accessToken, `* ${FINISHED}`, {
      'm.relates_to': { rel_type: 'm.replace', event_id: replyId },
      'm.new_content': {
        msgtype: 'm.text',
        body: FINISHED,
        'io.mindroom.stream_status': 'completed',
      },
    });

  await loginWithPassword(page, {
    homeserver: HS,
    username: reader.username,
    password: reader.password,
  });
  await seedRoomOverviewState({
    page,
    roomId,
    userId: reader.userId,
    viewMode: 'compact',
    filterState: createDefaultThreadFilterState(),
  });
  await page.addInitScript(() => localStorage.setItem('mindroom.threadColumn.layout', '"beside"'));
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  const card = page.locator(`[data-thread-root-id="${rootId}"]`);
  await card.click();
  const rows = page.locator('[data-timeline-rows][data-thread-count]');
  const reply = rows.locator(`[data-message-id="${replyId}"]`);
  const scroll = rows.locator('xpath=../..');
  const preview = card.locator('[data-compact-card-preview]');
  const midTurn = rows.getByText(MID_TURN, { exact: true });
  await expect(midTurn).toBeInViewport();
  await expect(reply).toHaveCount(0); // Exercise the measurement of an unmounted row.
  await expect(preview).toHaveText(`Riley: ${MID_TURN}`);
  return {
    reply,
    midTurn,
    scroll,
    preview,
    finish,
    rootId,
    followUp: (body: string) => send(reader.accessToken, body, inThread),
  };
};

const isFinishReceipt = (request: Request, rootId: string, finishId: string) =>
  request.method() === 'POST' &&
  /\/receipt\/m\.read(?:\.private)?\//.test(request.url()) &&
  request.url().endsWith(`/${encodeURIComponent(finishId)}`) &&
  (request.postDataJSON() as { thread_id?: string } | null)?.thread_id === rootId;

const expectUnread = (page: Page) =>
  expect(page.getByRole('button', { name: 'Activity, 1 unread', exact: true })).toBeVisible();
const expectRead = (page: Page) =>
  expect(page.getByRole('button', { name: 'Activity', exact: true })).toBeVisible();

const scrollThread = async (scroll: ReturnType<Page['locator']>, delta: number) => {
  await scroll.hover();
  await scroll.page().mouse.wheel(0, delta);
};

test.setTimeout(120_000);
test.use({ viewport: { width: 1280, height: 800 } });

test('finds the finished reply above the latest thread row and updates the card', async ({
  page,
}) => {
  const { reply, midTurn, scroll, preview, finish, followUp, rootId } = await setup(page);
  const active = page.getByRole('button', { name: 'Scout is replying above' });
  const view = page.getByRole('button', { name: VIEW });
  await expect(active).toBeVisible();
  const before = await midTurn.evaluate((el) => el.getBoundingClientRect().top);
  const finishId = await finish();
  await expect(view).toBeVisible();
  await expect(active).toHaveCount(0);
  await expect(preview).toHaveText(`Scout: ${FINISHED}`);
  // The off-screen reply may grow. What should stay put is the reader’s visible row.
  await expect
    .poll(() => midTurn.evaluate((el) => el.getBoundingClientRect().top))
    .toBeCloseTo(before, 0);
  await expectUnread(page);

  await scrollThread(scroll, -160);
  const latest = page.getByRole('button', { name: 'Jump to Latest' });
  await expect(latest).toBeVisible();
  await expect(view).toBeVisible();
  const [viewBox, latestBox] = await Promise.all([view.boundingBox(), latest.boundingBox()]);
  expect(viewBox!.y + viewBox!.height).toBeLessThan(latestBox!.y);

  const receipt = page.waitForResponse(
    (response) => response.ok() && isFinishReceipt(response.request(), rootId, finishId)
  );
  await view.press('Enter');
  await expect(reply).toBeInViewport();
  await expect(reply).toContainText(FINISHED);
  await expect(reply).toBeFocused();
  await expect(view).toHaveCount(0);
  await receipt;
  await expectRead(page);
  await latest.click();
  await expect(reply).toHaveCount(0);
  await expect(view).toHaveCount(0);
  const newer = 'A new release candidate is ready for a separate review.';
  await followUp(newer);
  await expect(preview).toHaveText(`Riley: ${newer}`);
});

test('dismissing with the keyboard keeps the finish unread and the reader in place', async ({
  page,
}) => {
  const { scroll, finish, rootId } = await setup(page);
  const requests: Request[] = [];
  page.on('request', (request) => requests.push(request));
  const finishId = await finish();
  const dismiss = page.getByRole('button', { name: DISMISS });
  await expect(dismiss).toBeVisible();
  await expectUnread(page);
  const before = await scroll.evaluate((el) => el.scrollTop);
  await dismiss.press('Enter');
  await expect(page.getByRole('button', { name: VIEW })).toHaveCount(0);
  await expect(scroll).toBeFocused();
  await expectUnread(page);
  expect(await scroll.evaluate((el) => el.scrollTop)).toBe(before);
  expect(requests.some((request) => isFinishReceipt(request, rootId, finishId))).toBe(false);
});

test('scrolling a finished reply into view marks it read and clears the pill', async ({ page }) => {
  const { reply, scroll, finish, rootId } = await setup(page);
  const finishId = await finish();
  const view = page.getByRole('button', { name: VIEW });
  await expect(view).toBeVisible();
  const receipt = page.waitForResponse(
    (response) => response.ok() && isFinishReceipt(response.request(), rootId, finishId)
  );
  await scrollThread(scroll, -9000);
  await expect(reply).toBeInViewport();
  await expect(view).toHaveCount(0);
  await receipt;
  await expectRead(page);
  await page.getByRole('button', { name: 'Jump to Latest' }).click();
  await expect(reply).toHaveCount(0);
  await expect(view).toHaveCount(0);
});
