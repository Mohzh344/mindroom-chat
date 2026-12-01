import { randomUUID } from 'node:crypto';
import { type Locator, type Page, expect, test } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  allowBackgroundJobsState,
  createThreadFixture,
  joinRoom,
  matrixFetch,
  seedRoomOverviewState,
  sendRoomMessage,
  sendStateEvent,
} from '../helpers/matrix';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
} from '../helpers/disposableAccounts';

test.use({ video: 'off' });

// The dock's line: the typing strip and the jobs bar (RoomOverlay.css `DockBars`).
const geometry = (page: Page) =>
  page.evaluate(() => {
    const bar = document.querySelector('[role="region"][aria-label$="background jobs"]');
    const line = bar?.parentElement?.parentElement;
    const strip = [...(line?.children ?? [])].find(
      (child) => child.getAttribute('role') === 'status'
    );
    const box = (element: Element | null | undefined) => {
      if (!element?.getClientRects().length) return null;
      const { left, right, top, bottom } = element.getBoundingClientRect();
      return { left, right, top, bottom };
    };
    return { line: box(line), bar: box(bar), strip: box(strip) };
  });

const expectWholeCount = async (count: Locator) => {
  await expect(count).toBeVisible();
  expect(
    await count.evaluate((label) => {
      const trigger = label.closest('button')!.getBoundingClientRect();
      const bar = label.closest('[data-jobs-bar]')!;
      const toggle = bar.querySelector('button[aria-expanded]');
      const folded = bar.querySelector('[data-job-folded]');
      const title = folded ? toggle?.parentElement?.parentElement : toggle;
      const stop = folded
        ? folded.querySelector('[data-cancel-job]')
        : bar.querySelector('button[aria-label="Stop all"]');
      const range = document.createRange();
      range.selectNodeContents(label);
      const ink = range.getBoundingClientRect();
      return (
        ink.width > 0 &&
        ink.left >= trigger.left &&
        ink.right <= trigger.right + 0.5 &&
        title != null &&
        trigger.right <= title.getBoundingClientRect().left + 0.5 &&
        title.scrollWidth <= title.clientWidth + 1 &&
        stop !== null &&
        title.getBoundingClientRect().right <= stop.getBoundingClientRect().left
      );
    })
  ).toBe(true);
};

const expectSeparateTouchTargets = async (controls: Locator) => {
  // Probe just inside all four edges of each 44 px target. A neighbour's hit layer must not take it.
  const misses = await controls.evaluateAll((buttons) =>
    buttons.flatMap((button) => {
      const { x, y, width, height } = button.getBoundingClientRect();
      const [cx, cy] = [x + width / 2, y + height / 2];
      const [dx, dy] = [Math.max(44, width) / 2 - 1, Math.max(44, height) / 2 - 1];
      const probes = [
        [cx - dx, cy],
        [cx + dx, cy],
        [cx, cy - dy],
        [cx, cy + dy],
      ] as const;
      return probes.flatMap(([px, py]) =>
        button.contains(document.elementFromPoint(px, py))
          ? []
          : [{ control: button.getAttribute('aria-label') ?? button.textContent, px, py }]
      );
    })
  );
  expect(misses).toEqual([]);
};

test('typing shares the jobs line on phones and sits beside it on desktop', async ({
  page: desktop,
  browser,
  baseURL,
}, testInfo) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  test.setTimeout(3 * 60_000);
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  const password = randomUUID();
  const register = (username: string) =>
    matrixFetch<{ access_token: string; user_id: string }>(HOMESERVER, '/register', {
      method: 'POST',
      body: JSON.stringify({ username, password, auth: { type: 'm.login.dummy' } }),
    });
  const username = `dock_viewer_${suffix}`;
  const viewer = await register(username);
  const agent = await register(`mindroom_helper_${suffix}`);
  const readerName = 'Alexandria de la Cruz, reviewing the latest release update';
  const typers = await Promise.all([register(`dock_ana_${suffix}`), register(`dock_mika_${suffix}`)]);
  await Promise.all(
    [agent, ...typers].map((member, index) =>
      matrixFetch(HOMESERVER, `/profile/${encodeURIComponent(member.user_id)}/displayname`, {
        method: 'PUT',
        accessToken: member.access_token,
        body: JSON.stringify({ displayname: [readerName, 'Ana', 'Mika'][index] }),
      })
    )
  );
  const fixture = await createThreadFixture(HOMESERVER, viewer.access_token, {
    name: 'Placeholder room',
    topic: 'Placeholder topic',
    rootBody: 'Placeholder root message',
    replyBody: 'Placeholder reply',
    invite: [agent.user_id, ...typers.map(({ user_id }) => user_id)],
  });
  await joinRoom(HOMESERVER, agent.access_token, fixture.roomId);
  await Promise.all(typers.map((typer) => joinRoom(HOMESERVER, typer.access_token, fixture.roomId)));
  await allowBackgroundJobsState(HOMESERVER, viewer.access_token, fixture.roomId);
  const job = (jobId: string, tool: string) => ({
    job_id: jobId,
    thread_id: fixture.rootId,
    kind: 'tool',
    tool,
    status: 'running',
    requester_id: viewer.user_id,
    started_at: new Date(Date.now() - 30_000).toISOString(),
  });
  const jobs = [
    job('job_1', 'placeholder_task_alpha'),
    { ...job('job_2', 'placeholder_task_beta'), status: 'awaiting_approval' },
  ];
  const publishJobs = (entries: Record<string, unknown>[]) =>
    sendStateEvent(
      HOMESERVER,
      agent.access_token,
      fixture.roomId,
      'io.mindroom.background_jobs',
      agent.user_id,
      { jobs: entries }
    );
  await publishJobs(jobs);
  const sendLatest = (body: string) =>
    sendRoomMessage(HOMESERVER, viewer.access_token, fixture.roomId, { msgtype: 'm.text', body });
  const markRead = (eventId: string) =>
    matrixFetch(
      HOMESERVER,
      `/rooms/${encodeURIComponent(fixture.roomId)}/receipt/m.read/${encodeURIComponent(eventId)}`,
      { method: 'POST', accessToken: agent.access_token, body: '{}' }
    );
  const setTyping = (typing: boolean) =>
    Promise.all(
      typers.map((typer) =>
        matrixFetch(
          HOMESERVER,
          `/rooms/${encodeURIComponent(fixture.roomId)}/typing/${encodeURIComponent(typer.user_id)}`,
          {
            method: 'PUT',
            accessToken: typer.access_token,
            body: JSON.stringify({ typing, timeout: 120_000 }),
          }
        )
      )
    );
  const openRoom = async (page: Page) => {
    await page.route('**/config.json', async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      await route.fulfill({
        json: {
          ...config,
          homeserverList: [HOMESERVER],
          defaultHomeserver: 0,
          allowCustomHomeservers: true,
          hashRouter: { enabled: false },
          auth: { allowRegistration: false, disablePasswordLogin: false },
        },
      });
    });
    await loginWithPassword(page, { homeserver: HOMESERVER, username, password });
    await seedRoomOverviewState({
      page,
      roomId: fixture.roomId,
      userId: viewer.user_id,
      viewMode: 'classic',
    });
    await page.goto(`/home/${encodeURIComponent(fixture.roomId)}`);
    await expect(page.getByTestId('room-virtual-inner')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('Catching up...', { exact: true })).toHaveCount(0, {
      timeout: 60_000,
    });
  };
  const dock = (page: Page) => {
    const bar = page.getByRole('region', { name: '2 background jobs' });
    return {
      bar,
      title: bar.getByRole('button', { name: /^2 (?:background )?jobs\b/ }),
      strip: page.locator('[role="status"]').filter({ hasText: /are typing\.\.\.$/ }),
      rows: bar.getByRole('listitem'),
      inline: page.locator('[data-inline-typing]'),
      following: page.locator('[data-room-following]'),
    };
  };

  // Use a separate touch context: resizing the desktop page would still give it a fine pointer.
  const phone = await browser.newContext({
    baseURL,
    viewport: { width: 375, height: 812 },
    hasTouch: true,
    isMobile: true,
  });
  try {
    const page = await phone.newPage();
    await openRoom(page);
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    const { bar, title, strip, rows, inline, following } = dock(page);
    const typing = inline.getByRole('button', { name: '2 typing', exact: true });
    const stopAll = bar.getByRole('button', { name: 'Stop all', exact: true });
    const stopAllLabel = stopAll.getByText('Stop all', { exact: true });
    const stopAllRightGap = () =>
      stopAll.evaluate((button) => {
        const barRight = button.closest('[data-jobs-bar]')!.getBoundingClientRect().right;
        return barRight - button.getBoundingClientRect().right;
      });
    const count = typing.getByText('2 typing', { exact: true });
    const reader = following.getByRole('button', {
      name: `${readerName} is following the conversation.`,
    });
    const readerLabel = reader.locator('span').filter({ hasText: readerName });
    const latestBody = 'Latest message for the read receipt';
    const latest = await sendLatest(latestBody);
    await expect(page.getByText(latestBody, { exact: true })).toBeVisible({ timeout: 30_000 });
    await markRead(latest);
    await expect(readerLabel).toBeVisible({ timeout: 60_000 });
    const readerWidth = (await reader.boundingBox())!.width;
    await expect(title).toHaveAccessibleName('2 background jobs 1 needs approval');
    await title.tap();
    await expect(rows).toHaveCount(2);
    const beforeTyping = await geometry(page);
    await expect(stopAllLabel).toBeVisible();
    const untypedStopAllGap = await stopAllRightGap();
    expect(untypedStopAllGap).toBeGreaterThanOrEqual(0);
    await setTyping(true);
    await expectWholeCount(count);
    await expect(reader).toBeVisible();
    await expect(readerLabel).toBeHidden();
    expect((await reader.boundingBox())!.width).toBeLessThan(readerWidth / 2);
    await expect(stopAllLabel).toBeHidden();
    expect(await stopAllRightGap()).toBeCloseTo(untypedStopAllGap, 0);
    await expect(strip).toBeHidden();
    await expect(title).toHaveAccessibleName('2 jobs 1 needs approval');
    await expect(bar.getByRole('status').filter({ hasText: /^2 background jobs$/ })).toHaveCount(1);
    await expect(inline.getByRole('status')).toHaveText(/are typing\.$/);
    await expect(bar.locator('[data-needs-approval] > svg')).toBeVisible();
    const typedWhileListed = await geometry(page);
    expect(typedWhileListed.bar!.left).toBeCloseTo(typedWhileListed.line!.left, 0);
    expect(typedWhileListed.bar!.right).toBeCloseTo(typedWhileListed.line!.right, 0);
    expect(typedWhileListed.line!.top).toBeCloseTo(beforeTyping.line!.top, 0);
    await page.screenshot({ path: testInfo.outputPath('phone-typed-while-listed.png') });
    await title.press('Escape');
    await expect(rows).toHaveCount(0);
    await expectWholeCount(count);
    const closed = await geometry(page);
    expect(closed.line!.top).toBeCloseTo(typedWhileListed.line!.top, 0);
    await expectSeparateTouchTargets(typing.or(title).or(stopAll).or(reader));

    await typing.tap();
    const tip = page.getByRole('tooltip');
    await expect(tip).toBeVisible();
    await expect(tip).toContainText('\u2068Ana\u2069');
    await expect(tip).toContainText('\u2068Mika\u2069');
    expect((await tip.boundingBox())!.y).toBeLessThan((await typing.boundingBox())!.y);
    await expect(title).toHaveAttribute('aria-expanded', 'false');
    await expect(rows).toHaveCount(0);
    await reader.tap();
    await expect(tip).toBeHidden();
    await expect(page.getByText('Seen by', { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByText('Seen by', { exact: true })).toBeHidden();

    await setTyping(false);
    await expect(inline).toHaveCount(0);
    await expect(readerLabel).toBeVisible();
    expect((await reader.boundingBox())!.width).toBeCloseTo(readerWidth, 0);
    await expect(stopAllLabel).toBeVisible();
    expect(await stopAllRightGap()).toBeCloseTo(untypedStopAllGap, 0);

    // One waiting workflow shows Open, Thread and Stop with typing and Following on the same line.
    await publishJobs([
      { ...jobs[1], kind: 'workflow', workflow: 'wf-11111111111111111111111111111111' },
    ]);
    // Leave the latest message unread so Following cannot resize the bar during the Stop check.
    const workflowBody = 'Latest message after the workflow update';
    const workflowLatest = await sendLatest(workflowBody);
    await expect(page.getByText(workflowBody, { exact: true })).toBeVisible();
    await expect(following).toHaveCount(0);
    const folded = page.locator('[data-job-folded]');
    const actions = folded.locator('[data-job-open], [data-job-thread], [data-cancel-job]');
    const foldedTitle = folded.getByRole('button', { name: 'Workflow', exact: true });
    const foldedStop = folded.locator('[data-cancel-job]');
    await expect(actions).toHaveCount(3);
    await expect(folded.getByRole('button', { name: 'Review approval: Workflow' })).toBeVisible();
    await page.setViewportSize({ width: 320, height: 812 });
    const stopX = (await foldedStop.boundingBox())!.x;
    await setTyping(true);
    await expectWholeCount(count);
    expect((await foldedStop.boundingBox())!.x).toBeCloseTo(stopX, 0);

    await markRead(workflowLatest);
    await expect(reader).toBeVisible();
    const hitTargets = actions.or(typing).or(reader);
    for (const width of [320, 375]) {
      await page.setViewportSize({ width, height: 812 });
      await expectWholeCount(count);
      expect(
        await actions.first().evaluate((button) => getComputedStyle(button.parentElement!).gap)
      ).toBe('16px');
      await expect(hitTargets).toHaveCount(5);
      await expectSeparateTouchTargets(hitTargets);
      await foldedTitle.tap({ trial: true });
    }
    await setTyping(false);
  } finally {
    await phone.close();
  }

  // Use the default desktop context, signed in as the same reader on a separate device.
  await publishJobs(jobs);
  await desktop.setViewportSize({ width: 1280, height: 800 });
  await openRoom(desktop);
  const { title, strip, rows, inline, following } = dock(desktop);
  await sendLatest('Next message, not yet read');
  await expect(following).toHaveCount(0);
  await desktop.mouse.move(0, 0);
  await setTyping(true);
  await expect(inline).toBeHidden();
  await expect(strip).toBeVisible();
  await expect(title).toHaveAccessibleName('2 background jobs 2 tools 1 needs approval');
  const drop = strip.getByRole('button');
  await drop.focus();
  await title.hover();
  await expect(rows).toHaveCount(2);
  await expect(drop).toBeFocused();
  const focused = await geometry(desktop);
  expect(focused.strip!.right).toBeLessThan(focused.bar!.left);
  await desktop.screenshot({ path: testInfo.outputPath('desktop-focused-strip.png') });
  await setTyping(false);
});
