import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type BrowserContext } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  allowActiveRunsState,
  allowBackgroundJobsState,
  createThreadFixture,
  joinRoom,
  matrixFetch,
  publishActiveRuns,
  registerAgentAccount,
  sendRoomMessage,
  sendStateEvent,
} from '../helpers/matrix';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';

test.use({ video: 'off' });

type MessagesPage = {
  chunk: { type: string; sender: string; content: Record<string, unknown> }[];
};

const useDisposableHomeserver = (context: BrowserContext) =>
  context.route('**/config.json', async (route) => {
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

test('the jobs bar lists agents’ background jobs, cancels them, and marks the room', async ({
  page,
  context,
}, testInfo) => {
  test.skip(
    !(await disposableHomeserverIsUp()),
    `No homeserver at ${HOMESERVER}; run \`just hs-up\``
  );
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  const password = randomUUID();
  const register = (username: string) =>
    matrixFetch<{ access_token: string; user_id: string }>(HOMESERVER, '/register', {
      method: 'POST',
      body: JSON.stringify({ username, password, auth: { type: 'm.login.dummy' } }),
    });
  const username = `jobs_viewer_${suffix}`;
  const viewer = await register(username);
  const coder = await register(`mindroom_coder_${suffix}`);
  const researcher = await register(`mindroom_researcher_${suffix}`);
  const fixture = await createThreadFixture(HOMESERVER, viewer.access_token, {
    name: 'Release prep',
    topic: 'Background jobs bar',
    rootBody: 'Run the test suite and check the changelog',
    replyBody: 'Started the suite in the background',
    invite: [coder.user_id, researcher.user_id],
  });
  await joinRoom(HOMESERVER, coder.access_token, fixture.roomId);
  await joinRoom(HOMESERVER, researcher.access_token, fixture.roomId);
  // MindRoom lets its agents publish their jobs; this room's creator does the same.
  await allowBackgroundJobsState(HOMESERVER, viewer.access_token, fixture.roomId);
  await allowActiveRunsState(HOMESERVER, viewer.access_token, fixture.roomId);
  const job = (jobId: string, threadId: string | null, tool: string, extra = {}) => ({
    job_id: jobId,
    thread_id: threadId,
    kind: 'tool',
    tool,
    status: 'running',
    requester_id: viewer.user_id,
    started_at: `2026-10-11T12:00:0${jobId.slice(-1)}+00:00`,
    ...extra,
  });
  const publish = (
    agent: typeof coder,
    jobs: Record<string, unknown>[],
    extra: Record<string, unknown> = {}
  ) =>
    sendStateEvent(
      HOMESERVER,
      agent.access_token,
      fixture.roomId,
      'io.mindroom.background_jobs',
      agent.user_id,
      { jobs, ...extra }
    );
  const coderJobs = [
    job('job_1', fixture.rootId, 'run_tests'),
    job('job_2', fixture.rootId, 'shell', { status: 'awaiting_approval' }),
  ];
  await publish(coder, coderJobs);
  await publish(researcher, [
    job('job_3', fixture.rootId, 'research', { kind: 'subagent' }),
    job('job_4', null, 'web_search'),
  ]);

  await useDisposableHomeserver(context);
  await page.setViewportSize({ width: 1280, height: 800 });
  await loginWithPassword(page, { homeserver: HOMESERVER, username, password });

  // The room list marks the room while it has jobs.
  await expect(page.getByLabel('Background jobs running')).toBeVisible();

  // The thread shows its own three jobs, not the main timeline's.
  await page.goto(
    `/home/${encodeURIComponent(fixture.roomId)}?threadId=${encodeURIComponent(fixture.rootId)}`
  );
  await expect(page.getByText(fixture.replyBody, { exact: true })).toBeVisible();
  const bar = page.getByRole('region', { name: '3 background jobs' });
  await expect(bar).toBeVisible();
  // Several jobs show as one line. A resting mouse lists them over the timeline, without growing
  // the footer (the timeline pads itself for the footer, so it would move under the pointer).
  const footer = page.locator('[data-room-footer="true"]');
  const footerHeight = () => footer.evaluate((element) => element.getBoundingClientRect().height);
  const collapsedHeight = await footerHeight();
  await expect(bar.getByRole('listitem')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('desktop-collapsed-light.png') });
  const title = bar.getByRole('button', { name: '3 background jobs' });
  await title.hover();
  await expect(bar.getByRole('listitem')).toHaveCount(3);
  expect(await footerHeight()).toBe(collapsedHeight);
  await page.mouse.move(0, 0);
  await expect(bar.getByRole('listitem')).toHaveCount(0);
  // From the keyboard, the jobs come right after the title, before Stop all: sub-agents first.
  await title.focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await expect(bar.getByRole('button', { name: 'Stop task: research (subagent)' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(title).toBeFocused();
  await expect(bar.getByRole('listitem')).toHaveCount(0);
  // The composer's suggestions open over the jobs, not under them.
  const titleBox = (await title.boundingBox())!;
  await footer.locator('[contenteditable="true"]').click();
  await page.keyboard.type('/');
  const suggestions = page.getByRole('listbox', { name: 'Commands' });
  await expect(suggestions).toBeVisible();
  const covers = await suggestions.evaluate(
    (listbox, { x, y }) => listbox.contains(document.elementFromPoint(x, y)),
    { x: titleBox.x + titleBox.width / 2, y: titleBox.y + titleBox.height / 2 }
  );
  await page.screenshot({ path: testInfo.outputPath('desktop-suggestions-over-jobs.png') });
  expect(covers).toBe(true);
  await page.keyboard.press('Backspace');
  await expect(suggestions).toHaveCount(0);
  // Pressing the title keeps them listed.
  await title.click();
  await page.mouse.move(0, 0);
  // Without the usage details, a tool job's row says what it does in words.
  await expect(bar).toContainText('Use run tests');
  await expect(bar.getByRole('listitem').filter({ hasText: 'Run a command' })).toContainText(
    'Waiting for approval'
  );
  await expect(bar).toContainText('research (subagent)');
  await expect(bar).not.toContainText('Search the web');
  await page.screenshot({ path: testInfo.outputPath('desktop-light.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ path: testInfo.outputPath('desktop-dark.png') });

  // Stop sends the job's cancel in its thread, and the job shows Stopping… until it leaves the state.
  await bar.getByRole('button', { name: 'Stop task: Use run tests' }).click();
  await expect(bar).toContainText('Stopping…');
  await expect
    .poll(async () => {
      const messages = await matrixFetch<MessagesPage>(
        HOMESERVER,
        `/rooms/${encodeURIComponent(fixture.roomId)}/messages?dir=b&limit=20`,
        { accessToken: viewer.access_token }
      );
      return messages.chunk
        .filter((event) => event.type === 'io.mindroom.background_job_cancel')
        .map((event) => ({ sender: event.sender, content: event.content }));
    })
    .toEqual([
      {
        sender: viewer.user_id,
        content: {
          job_id: 'job_1',
          'm.relates_to': { rel_type: 'm.thread', event_id: fixture.rootId },
        },
      },
    ]);
  await publish(coder, [{ ...coderJobs[0], status: 'cancel_requested' }, coderJobs[1]!]);
  await expect(bar.getByRole('button', { name: 'Stop task: Use run tests' })).toHaveCount(0);
  // A job cancelled from another client shows Stopping… here too, without its Stop.
  const researchCancel = bar.getByRole('button', { name: 'Stop task: research (subagent)' });
  await expect(researchCancel).toBeVisible();
  await publish(researcher, [
    job('job_3', fixture.rootId, 'research', { kind: 'subagent', status: 'cancel_requested' }),
    job('job_4', null, 'web_search'),
  ]);
  await expect(researchCancel).toHaveCount(0);
  await publish(researcher, [
    job('job_3', fixture.rootId, 'research', { kind: 'subagent' }),
    job('job_4', null, 'web_search'),
  ]);
  await publish(coder, [coderJobs[1]!]);
  await expect(page.getByRole('region', { name: '2 background jobs' })).not.toContainText(
    'Use run tests'
  );

  // The main timeline shows every job of the room.
  await page.goto(`/home/${encodeURIComponent(fixture.roomId)}`);
  const room = page.getByRole('region', { name: '3 background jobs' });
  await room.getByRole('button', { name: '3 background jobs' }).click();
  await expect(room).toContainText('Search the web');
  // An agent with more live jobs than fit its state lists its newest and states how many it runs.
  const researcherJobs = [
    job('job_3', fixture.rootId, 'research', { kind: 'subagent' }),
    job('job_4', null, 'web_search'),
  ];
  await publish(researcher, researcherJobs, { total: 90 });
  const partial = page.getByRole('region', { name: '91 background jobs (showing 3)' });
  await expect(partial.getByRole('listitem')).toHaveCount(3);
  await page.screenshot({ path: testInfo.outputPath('desktop-unlisted-jobs.png') });

  // Wide, room-root typing and jobs share the line above the composer. Compact, typing moves
  // inside the jobs bar. The same typing receipt is hidden once only the thread run remains.
  await page.setViewportSize({ width: 1600, height: 800 });
  const setTyping = (typing: boolean) =>
    matrixFetch(
      HOMESERVER,
      `/rooms/${encodeURIComponent(fixture.roomId)}/typing/${encodeURIComponent(coder.user_id)}`,
      {
        method: 'PUT',
        accessToken: coder.access_token,
        body: JSON.stringify({ typing, timeout: 60_000 }),
      }
    );
  await page.goto(`/home/${encodeURIComponent(fixture.roomId)}`);
  const typingStrip = page.locator('[role="status"]').filter({ hasText: /is typing\.\.\.$/ });
  const jobsBar = page.getByRole('region', { name: /background jobs/ });
  const inlineTyping = jobsBar.locator('[data-inline-typing]');
  const publishCoderRuns = (threadIds: (string | null)[]) =>
    publishActiveRuns(
      HOMESERVER,
      { accessToken: coder.access_token, userId: coder.user_id },
      fixture.roomId,
      threadIds
    );
  await publishCoderRuns([fixture.rootId, null]);
  await setTyping(true);
  await expect(typingStrip).toBeVisible();
  await expect(jobsBar).toBeVisible();
  const placement = async () => {
    const strip = (await typingStrip.boundingBox())!;
    const jobs = (await jobsBar.boundingBox())!;
    return {
      stripFirst: strip.x + strip.width < jobs.x,
      sameBottom: Math.abs(strip.y + strip.height - (jobs.y + jobs.height)) < 1,
      sameHeight: Math.abs(strip.height - jobs.height) < 0.5,
      sameWidth: Math.abs(strip.width - jobs.width) < 0.5,
    };
  };
  await expect.poll(placement).toEqual({
    stripFirst: true,
    sameBottom: true,
    sameHeight: true,
    sameWidth: false,
  });
  // Beside the bar, the strip stays as wide as its text.
  const stripText = typingStrip.locator('p');
  expect(await stripText.evaluate((text) => text.scrollWidth - text.clientWidth)).toBe(0);
  // The gap between the two takes no clicks: they reach the timeline under the dock.
  expect(
    await typingStrip.evaluate((strip) => {
      const box = strip.getBoundingClientRect();
      const hit = document.elementFromPoint(box.right + 4, box.top + box.height / 2);
      return !!hit && !strip.parentElement?.parentElement?.contains(hit);
    })
  ).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('desktop-typing-beside-jobs.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(typingStrip).toBeHidden();
  await expect(inlineTyping).toBeVisible();
  await expect(inlineTyping.getByRole('status')).toHaveText(/is typing\.$/);
  await expect(jobsBar.getByRole('button', { name: /^91 jobs\b/ })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('phone-typing-inline-jobs.png') });
  await publishCoderRuns([fixture.rootId]);
  await expect(inlineTyping).toHaveCount(0);
  await setTyping(false);

  // On a phone, the bar sits above the composer in light and dark.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(
    `/home/${encodeURIComponent(fixture.roomId)}?threadId=${encodeURIComponent(fixture.rootId)}`
  );
  // The thread counts only its listed jobs, because the agents count theirs per room.
  await expect(page.getByRole('region', { name: '2 background jobs' })).toBeVisible();
  await expect(page.getByText(/^Catching up/)).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('phone-dark.png') });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.screenshot({ path: testInfo.outputPath('phone-light.png') });
  // On a phone, a tap on the title lists the jobs.
  await page
    .getByRole('region', { name: '2 background jobs' })
    .getByRole('button', { name: '2 background jobs' })
    .click();
  await expect(
    page.getByRole('region', { name: '2 background jobs' }).getByRole('listitem')
  ).toHaveCount(2);
  await page.screenshot({ path: testInfo.outputPath('phone-listed-light.png') });

  // A long tool name is cut short and many jobs scroll inside the bar, so every Stop stays reachable.
  const longTool = 'mcp_github_create_pull_request_review_with_inline_comments';
  // Without the usage details, the bar names it in words.
  const longName = `Use ${longTool.replaceAll('_', ' ')}`;
  await publish(
    researcher,
    Array.from({ length: 14 }, (_, index) =>
      job(`job_${index + 5}`, fixture.rootId, index === 0 ? longTool : `tool_${index}`)
    )
  );
  const crowded = page.getByRole('region', { name: '15 background jobs' });
  await expect(crowded).toBeVisible();
  const longCancel = crowded.getByRole('button', {
    name: `Stop task: ${longName}`,
  });
  await longCancel.scrollIntoViewIfNeeded();
  const cancelBox = await longCancel.boundingBox();
  expect(cancelBox && cancelBox.x + cancelBox.width).toBeLessThanOrEqual(390);
  const barBox = await crowded.boundingBox();
  expect(barBox && barBox.height).toBeLessThan(844 / 2);
  await expect(crowded.getByRole('button', { name: 'Stop all' })).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath('phone-many-jobs.png') });

  // A single job with a long name keeps its title and its Stop on screen too.
  await publish(coder, []);
  await publish(researcher, [job('job_5', fixture.rootId, longTool)]);
  const single = page.getByRole('region', { name: `Running: ${longName}`, exact: true });
  await expect(single).toBeVisible();
  const singleBox = await single.boundingBox();
  expect(singleBox && singleBox.x + singleBox.width).toBeLessThanOrEqual(390);
  await expect(single.getByRole('button', { name: `Stop task: ${longName}` })).toBeInViewport();

  // When the last job ends, the bar goes away, once it held the finished job for a moment: no bar
  // is left, whatever its title named.
  await publish(coder, []);
  await publish(researcher, []);
  await expect(page.locator('[data-jobs-bar]')).toHaveCount(0, { timeout: 15_000 });
});

test('reviewing and approving a waiting background job works from Room Overview via both folded pill and expanded row', async ({
  page,
  context,
}, testInfo) => {
  test.skip(
    !(await disposableHomeserverIsUp()),
    `No homeserver at ${HOMESERVER}; run \`just hs-up\``
  );
  const shotsDir = process.env.JOBS_BAR_APPROVAL_SHOTS;
  const shotPath = (name: string) => {
    if (!shotsDir) return testInfo.outputPath(name);
    mkdirSync(shotsDir, { recursive: true });
    return path.join(shotsDir, name);
  };

  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  const password = randomUUID();
  const register = (username: string) =>
    matrixFetch<{ access_token: string; user_id: string }>(HOMESERVER, '/register', {
      method: 'POST',
      body: JSON.stringify({ username, password, auth: { type: 'm.login.dummy' } }),
    });
  const username = `jobs_approver_${suffix}`;
  const viewer = await register(username);
  const builder = await register(`mindroom_builder_${suffix}`);
  const fixture = await createThreadFixture(HOMESERVER, viewer.access_token, {
    name: 'Sample workspace',
    topic: 'Background job approvals',
    rootBody: 'Run the sample verification commands',
    replyBody: 'Queued the sample commands',
    invite: [builder.user_id],
  });
  await joinRoom(HOMESERVER, builder.access_token, fixture.roomId);

  const powerLevelsPath = `/rooms/${encodeURIComponent(fixture.roomId)}/state/m.room.power_levels`;
  const powerLevels = await matrixFetch<Record<string, unknown>>(HOMESERVER, powerLevelsPath, {
    accessToken: viewer.access_token,
  });
  await sendStateEvent(HOMESERVER, viewer.access_token, fixture.roomId, 'm.room.power_levels', '', {
    ...powerLevels,
    events: {
      ...(powerLevels.events as Record<string, number>),
      'io.mindroom.background_jobs': 0,
    },
  });

  const sendTimelineEvent = async (
    agent: typeof builder,
    eventType: string,
    content: Record<string, unknown>
  ): Promise<string> => {
    const txnId = `jobs-approval-${randomUUID()}`;
    const body = await matrixFetch<{ event_id: string }>(
      HOMESERVER,
      `/rooms/${encodeURIComponent(fixture.roomId)}/send/${encodeURIComponent(eventType)}/${txnId}`,
      {
        method: 'PUT',
        accessToken: agent.access_token,
        body: JSON.stringify(content),
      }
    );
    return body.event_id;
  };

  const sendApproval = (jobId: string, command: string) =>
    sendTimelineEvent(builder, 'io.mindroom.tool_approval', {
      approval_id: `appr-${jobId}-${suffix}`,
      background_run_id: `tool-job:${jobId}`,
      tool_name: 'run_shell_command',
      arguments: { command },
      agent_name: 'builder',
      requester_id: viewer.user_id,
      approver_user_id: viewer.user_id,
      approvable: true,
      status: 'pending',
      requested_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      thread_id: fixture.rootId,
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: fixture.rootId,
        is_falling_back: true,
        'm.in_reply_to': { event_id: fixture.replyId },
      },
    });

  const publish = (jobs: Record<string, unknown>[]) =>
    sendStateEvent(
      HOMESERVER,
      builder.access_token,
      fixture.roomId,
      'io.mindroom.background_jobs',
      builder.user_id,
      { jobs }
    );

  const jobEntry = (jobId: string, tool: string, status: string, startedSec: number) => ({
    job_id: jobId,
    thread_id: fixture.rootId,
    kind: 'tool',
    tool,
    status,
    requester_id: viewer.user_id,
    started_at: `2026-10-11T12:00:0${startedSec}+00:00`,
  });

  const foldedApprovalId = await sendApproval('job_folded', 'echo sample-folded-check');
  await publish([jobEntry('job_folded', 'shell', 'awaiting_approval', 1)]);

  await useDisposableHomeserver(context);

  await page.setViewportSize({ width: 1280, height: 800 });
  await loginWithPassword(page, { homeserver: HOMESERVER, username, password });

  // Open Room Overview (outside the thread): ThreadApprovalQueue is absent here.
  await page.goto(`/home/${encodeURIComponent(fixture.roomId)}`);
  const foldedBar = page.locator('[data-jobs-bar]');
  const foldedPill = foldedBar.locator('button[data-job-review-approval]');
  await expect(foldedPill).toBeVisible();
  await expect(foldedPill).toContainText('Waiting for approval');
  await page.screenshot({ path: shotPath('folded-waiting-pill.png') });

  // Clicking the folded Waiting for approval pill opens the review dialog without expanding the bar.
  await foldedPill.click();
  await expect(foldedBar.getByRole('listitem')).toHaveCount(0);
  const foldedDialog = page.getByRole('dialog');
  await expect(foldedDialog).toBeVisible();
  await expect(foldedDialog).toContainText('echo sample-folded-check');
  await foldedDialog.getByRole('button', { name: 'Approve', exact: true }).click();

  const approvalResponses = async () => {
    const messages = await matrixFetch<MessagesPage>(
      HOMESERVER,
      `/rooms/${encodeURIComponent(fixture.roomId)}/messages?dir=b&limit=30`,
      { accessToken: viewer.access_token }
    );
    return messages.chunk
      .filter(
        (event) =>
          event.type === 'io.mindroom.tool_approval_response' && event.sender === viewer.user_id
      )
      .map((event) => ({
        status: event.content.status,
        replyTo: (event.content['m.relates_to'] as { 'm.in_reply_to'?: { event_id?: string } })?.[
          'm.in_reply_to'
        ]?.event_id,
      }));
  };

  await expect.poll(approvalResponses).toContainEqual({
    status: 'approved',
    replyTo: foldedApprovalId,
  });
  await foldedDialog.getByRole('button', { name: 'Close' }).click();
  await expect(foldedDialog).toHaveCount(0);

  // Publish two jobs (one running, one waiting) and approve from the expanded tool row.
  const expandedApprovalId = await sendApproval('job_expanded', 'echo sample-expanded-check');
  await publish([
    jobEntry('job_running', 'web_search', 'running', 2),
    jobEntry('job_expanded', 'shell', 'awaiting_approval', 3),
  ]);

  const multiBar = page.getByRole('region', { name: '2 background jobs' });
  await expect(multiBar).toBeVisible();
  await multiBar.getByRole('button', { name: /2 background jobs/ }).click();
  const waitingRow = multiBar.locator('li[data-job-reviewable]');
  await expect(waitingRow).toBeVisible();
  await expect(waitingRow).toContainText('Waiting for approval');
  await page.screenshot({ path: shotPath('expanded-waiting-row.png') });

  await waitingRow.locator('[data-job-review-approval]').click();
  await expect(multiBar.getByRole('listitem')).toHaveCount(0);
  const expandedDialog = page.getByRole('dialog');
  await expect(expandedDialog).toBeVisible();
  await expect(expandedDialog).toContainText('echo sample-expanded-check');
  await page.screenshot({ path: shotPath('approval-dialog.png') });

  await expandedDialog.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect.poll(approvalResponses).toContainEqual({
    status: 'approved',
    replyTo: expandedApprovalId,
  });
});

test('secret and desktop waits route correctly and phone rows keep names and wait labels visible', async ({
  page,
  context,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  const viewer = await registerDisposableUser(`jobs_wait_${randomUUID()}`, randomUUID());
  const agent = await registerAgentAccount(HOMESERVER, 'jobs');
  const { roomId, rootId, replyId } = await createThreadFixture(HOMESERVER, viewer.accessToken, {
    name: 'Background waits',
    rootBody: 'Run the sample task',
    replyBody: 'Started the task',
    invite: [agent.userId],
  });
  await joinRoom(HOMESERVER, agent.accessToken, roomId);
  await allowBackgroundJobsState(HOMESERVER, viewer.accessToken, roomId);
  const cardId = await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
    msgtype: 'm.notice',
    body: 'The sample task needs a secret.',
    'io.mindroom.secret_request': {
      request_id: randomUUID(),
      requester_id: viewer.userId,
      env: 'SAMPLE_SECRET',
      reason: 'Needed for the sample task.',
      status: 'pending',
      expires_at: Date.now() + 3_600_000,
      keep: { memory: 900 },
    },
    'm.relates_to': {
      rel_type: 'm.thread',
      event_id: rootId,
      is_falling_back: true,
      'm.in_reply_to': { event_id: replyId },
    },
  });
  const publishWaits = (...waits: [waitingOn: 'approval' | 'secret' | 'desktop', tool: string][]) =>
    sendStateEvent(
      HOMESERVER,
      agent.accessToken,
      roomId,
      'io.mindroom.background_jobs',
      agent.userId,
      {
        jobs: waits.map(([waitingOn, tool]) => ({
          job_id: `job_${waitingOn}`,
          thread_id: rootId,
          kind: 'tool',
          tool,
          status: 'awaiting_approval',
          waiting_on: waitingOn,
          started_at: new Date().toISOString(),
        })),
      }
    );
  await publishWaits(['secret', 'request_temporary_secret']);
  await useDisposableHomeserver(context);
  await page.setViewportSize({ width: 1280, height: 800 });
  await loginWithPassword(page, { homeserver: HOMESERVER, ...viewer });
  await page.goto(`/home/${encodeURIComponent(roomId)}`);

  const bar = page.locator('[data-jobs-bar]');
  const secretLink = bar.getByRole('button', { name: /^Open thread for secret:/ });
  await expect(secretLink).toHaveText('Waiting for secret');
  await secretLink.click();
  await page.mouse.move(0, 0);
  await expect(page).toHaveURL((url) => url.searchParams.get('threadId') === rootId);
  await expect(page.locator(`[data-secret-request-card="${cardId}"]`)).toBeVisible();
  const secretWait = bar.getByText('Waiting for secret', { exact: true });
  await expect(secretWait).toBeVisible();
  await expect(bar.locator('[data-job-open-secret], [data-job-review-approval]')).toHaveCount(0);
  const review = page.getByRole('dialog', { name: 'Review tool calls' });
  await expect(review).toHaveCount(0);

  await publishWaits(['desktop', 'run_desktop_shell']);
  const desktopPill = bar.locator(
    '[data-job-folded] span[title="Check your paired computer for an approval prompt."]'
  );
  const desktopWait = bar.getByText('Waiting on desktop', { exact: true });
  await expect(desktopWait).toBeVisible();
  await expect(desktopPill).toContainText('Waiting on desktop');
  await expect(
    desktopPill.evaluate((pill) => {
      const { x, y, width, height } = pill.getBoundingClientRect();
      return pill.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    })
  ).resolves.toBe(true);
  await desktopPill.click();
  await expect(bar.getByRole('listitem')).toHaveCount(0);
  await expect(review).toHaveCount(0);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(desktopWait).toHaveCSS('clip-path', 'inset(50%)');
  await publishWaits(
    ['approval', 'shell'],
    ['secret', 'request_temporary_secret'],
    ['desktop', 'run_desktop_shell']
  );
  // From Room Overview each listed job also needs to fit its Thread and Stop controls.
  await page.goto(`/home/${encodeURIComponent(roomId)}`);
  const phoneBar = page.getByRole('region', { name: '3 background jobs' });
  await phoneBar.locator('button[aria-expanded="false"]').click();
  for (const width of [390, 350]) {
    await page.setViewportSize({ width, height: 844 });
    for (const [name, label] of [
      ['Run a command', 'Waiting for approval'],
      ['Use request temporary secret', 'Waiting for secret'],
      ['Use run desktop shell', 'Waiting on desktop'],
    ] as const) {
      const row = phoneBar.getByRole('listitem').filter({ hasText: label });
      await expect(row.locator('[data-job-thread]')).toBeVisible();
      await expect(row.locator('[data-cancel-job]')).toBeVisible();
      const headline = row.getByText(name, { exact: true });
      const text = row.getByText(label, { exact: true });
      await expect(headline).toBeVisible();
      await expect(text).toBeVisible();
      await expect(text).toHaveCSS('clip-path', 'none');
      const nameBox = (await headline.boundingBox())!;
      const labelBox = (await text.boundingBox())!;
      expect(nameBox.width, `${name} at ${width}px`).toBeGreaterThan(20);
      expect(labelBox.width, `${label} at ${width}px`).toBeGreaterThan(20);
      expect(labelBox.y).toBeGreaterThanOrEqual(nameBox.y + nameBox.height);
      expect(labelBox.x + labelBox.width).toBeLessThanOrEqual(nameBox.x + nameBox.width);
    }
  }
});
