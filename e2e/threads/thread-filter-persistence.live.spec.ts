import { writeFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { joinRoom, registerAgentAccount, sendRoomMessage, sendStateEvent } from '../helpers/matrix';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { closeFilterPopover, openFilterFacet, selectThreadLayout } from '../helpers/threadOverview';

test.use({ video: 'off', trace: 'off' });
test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});
for (const width of [1280, 390]) {
  test(`Compact filters persist and jobs move sections at ${width}px`, async ({
    page,
  }, testInfo) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width, height: 900 });
    const password = 'thread-filters-test-password';
    const reader = await registerDisposableUser(`filters_${width}_${Date.now()}`, password);
    const agent = await registerAgentAccount(HOMESERVER, `filters_${width}`);
    const roomId = await createRoom(HOMESERVER, agent.accessToken, {
      name: 'Design review',
      invite: [reader.userId],
    });
    await joinRoom(HOMESERVER, reader.accessToken, roomId);
    const roots: string[] = [];
    for (const body of [
      'Review the release notes',
      'Background research',
      'Approve deployment',
      'Tomorrow’s follow-up',
      'Completed review',
      'Scheduled check-in',
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const root = await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
        msgtype: 'm.text',
        body,
      });
      roots.push(root);
      // Keep the scheduled thread read, so it belongs in Later rather than Needs you.
      const replySender = body === 'Scheduled check-in' ? reader : agent;
      // eslint-disable-next-line no-await-in-loop
      await sendRoomMessage(HOMESERVER, replySender.accessToken, roomId, {
        msgtype: 'm.text',
        body: 'Here is the latest update.',
        'io.mindroom.stream_status': 'completed',
        'm.relates_to': {
          rel_type: 'm.thread',
          event_id: root,
          is_falling_back: true,
          'm.in_reply_to': { event_id: root },
        },
      });
    }
    const job = (root: string | null, status: string) => ({
      job_id: `${root ?? 'room'}-${status}`,
      thread_id: root,
      status,
      kind: 'tool',
      tool: 'shell',
      started_at: new Date().toISOString(),
    });
    const publishJobs = (jobs: ReturnType<typeof job>[]) =>
      sendStateEvent(
        HOMESERVER,
        agent.accessToken,
        roomId,
        'io.mindroom.background_jobs',
        agent.userId,
        { jobs, total: jobs.length }
      );
    await publishJobs([
      job(roots[1]!, 'running'),
      job(roots[2]!, 'awaiting_approval'),
      job(null, 'running'),
    ]);
    await sendStateEvent(
      HOMESERVER,
      agent.accessToken,
      roomId,
      'com.mindroom.thread.tags',
      JSON.stringify([roots[3], 'snoozed']),
      {
        set_by: agent.userId,
        set_at: new Date().toISOString(),
        data: { until: new Date(Date.now() + 86_400_000).toISOString() },
      }
    );
    await sendStateEvent(
      HOMESERVER,
      agent.accessToken,
      roomId,
      'com.mindroom.thread.tags',
      JSON.stringify([roots[4], 'resolved']),
      {
        set_by: agent.userId,
        set_at: new Date().toISOString(),
      }
    );
    await sendStateEvent(
      HOMESERVER,
      agent.accessToken,
      roomId,
      'com.mindroom.scheduled.task',
      'check-in',
      {
        status: 'pending',
        thread_id: roots[5],
        execute_at: new Date(Date.now() + 86_400_000).toISOString(),
      }
    );
    await loginWithPassword(page, { homeserver: HOMESERVER, username: reader.username, password });
    await page.goto(`/home/${encodeURIComponent(roomId)}`);
    const overview = page.locator('[data-room-thread-overview]');
    const toolbar = overview.getByRole('toolbar', { name: 'Thread filters' });
    const view = page.locator('[data-compact-room-view]');
    const count = toolbar.locator('[data-thread-count]');
    const section = (id: string) => view.locator(`[data-compact-section="${id}"]`);
    await expect(toolbar.locator('[data-layout-option="list"]')).toHaveAttribute(
      'aria-pressed',
      'true',
      { timeout: 60_000 }
    );
    await expect(count).toHaveText('4');

    const visibility = await openFilterFacet(toolbar, 'Visibility');
    const includeDone = visibility
      .getByRole('group', { name: 'Status' })
      .getByRole('button', { name: 'All' });
    const includeSnoozed = visibility
      .getByRole('group', { name: 'Schedule' })
      .getByRole('button', { name: 'All' });
    await expect(includeDone).toHaveAttribute('aria-pressed', 'false');
    await expect(includeSnoozed).toHaveAttribute('aria-pressed', 'false');
    await includeDone.click();
    await expect(count).toHaveText('5');
    await includeSnoozed.click();
    await closeFilterPopover(toolbar);
    await expect(count).toHaveText('6');

    await selectThreadLayout(toolbar, 'group');
    await page.reload();
    await expect(toolbar.locator('[data-layout-option="group"]')).toHaveAttribute(
      'aria-pressed',
      'true',
      { timeout: 60_000 }
    );
    await expect(section('needsYou').getByRole('button')).toHaveAccessibleName(/· 2$/);
    await expect(section('working').getByRole('button')).toHaveAccessibleName(/· 1$/);
    await expect(section('later').getByRole('button')).toHaveAccessibleName(/· 2$/);
    await expect(section('done').getByRole('button')).toHaveAccessibleName(/· 1$/);
    // A room-level running job must not occupy a thread section. Removing the thread's job
    // moves it back to Needs you while the job awaiting approval stays there.
    await publishJobs([job(roots[2]!, 'awaiting_approval'), job(null, 'running')]);
    await expect(section('working')).toHaveCount(0);
    await expect(section('needsYou').getByRole('button')).toHaveAccessibleName(/· 3$/);

    await selectThreadLayout(toolbar, 'list');
    await openFilterFacet(toolbar, 'Visibility');
    await expect(includeDone).toHaveAttribute('aria-pressed', 'true');
    await expect(includeSnoozed).toHaveAttribute('aria-pressed', 'true');
    await closeFilterPopover(toolbar);
    await expect(count).toHaveText('6');

    // Legacy is: tokens and Visibility still edit the same status filter.
    const searchToggle = toolbar.getByRole('button', { name: 'Search threads' });
    const search = toolbar.locator('[data-search-input]');
    await searchToggle.click();
    await search.fill('is:resolved');
    await expect(count).toHaveText('1');
    await expect(view.locator(`[data-thread-root-id="${roots[4]!}"]`)).toBeAttached();
    await openFilterFacet(toolbar, 'Visibility');
    await includeDone.click();
    await closeFilterPopover(toolbar);
    await expect(search).toHaveValue('');
    await expect(count).toHaveText('6');
    await searchToggle.click();

    for (const rootFontSize of ['100%', '80%']) {
      // eslint-disable-next-line no-await-in-loop
      await page.evaluate((size) => {
        document.documentElement.style.fontSize = size;
      }, rootFontSize);
      // eslint-disable-next-line no-await-in-loop
      const metrics = await toolbar.evaluate((element) => {
        const measure = (node: Element) => {
          const { x, y, width, height } = node.getBoundingClientRect();
          return {
            x,
            y,
            width,
            height,
            scrollWidth: node.scrollWidth,
            clientWidth: node.clientWidth,
          };
        };
        return {
          rootFontSize: getComputedStyle(document.documentElement).fontSize,
          toolbar: measure(element),
          controls: Array.from(element.children, measure).filter((item) => item.width > 0),
        };
      });
      // eslint-disable-next-line no-await-in-loop
      await writeFile(
        testInfo.outputPath(`metrics-${width}-${rootFontSize}.json`),
        JSON.stringify(metrics, null, 2)
      );
      expect(metrics.toolbar.x + metrics.toolbar.width).toBeLessThanOrEqual(width);
      for (const control of metrics.controls) {
        expect(control.x).toBeGreaterThanOrEqual(metrics.toolbar.x);
        expect(control.x + control.width).toBeLessThanOrEqual(
          metrics.toolbar.x + metrics.toolbar.width
        );
        expect(control.scrollWidth).toBeLessThanOrEqual(control.clientWidth);
      }
      // eslint-disable-next-line no-await-in-loop
      await page.screenshot({
        path: testInfo.outputPath(`thread-filters-${width}-${rootFontSize}.png`),
        fullPage: true,
      });
    }
  });
}
