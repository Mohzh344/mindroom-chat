import {
  expect,
  test,
  type BrowserContextOptions,
  type Locator,
  type Page,
  type TestInfo,
} from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  matrixFetch,
  sendRoomMessage,
  sendThreadInRoom,
  type MatrixSession,
} from '../helpers/matrix';
import { launchWebKit, WEBKIT_EXECUTABLE } from '../helpers/webkit';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
  CHROMIUM_WITH_SCROLLBARS,
} from '../helpers/disposableAccounts';

// A link to a message (a matrix.to permalink, or the app's own link) whose text is the link
// itself reads as a pill. Thread pills show an icon and the summary (plus the room name across
// rooms), or "Thread in #room" without a summary. Other pills name the room as before, and a link
// with text of its own keeps it. The room name stays whole when the summary truncates, and the
// pill opens its room at the linked message in the same tab. The cases cover plain and encrypted
// source rooms (messages sent through the API and browser, respectively), desktop (1280 by 800),
// phone (390 by 844, touch), and Chromium and WebKit (with PLAYWRIGHT_WEBKIT_EXECUTABLE).
// The reader has 26 rooms.
// Set MESSAGE_LINK_SHOTS=<directory> to save a screenshot of each room.
const PASSWORD = 'message-link-pills-spec-password';
const RUN = Date.now().toString(36);
const SHOTS = process.env.MESSAGE_LINK_SHOTS;

const DESKTOP: BrowserContextOptions = { viewport: { width: 1280, height: 800 } };
const PHONE: BrowserContextOptions = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
};
const TARGET_ROOM = 'Harbor operations';
const SHORT_TITLE = 'Crane repair plan';
const LONG_TITLE =
  'Crane repair plan for the next shift: inspect the hoist, replace the worn pulley, check the boom and brakes, schedule a load test and write up the results before reopening the berth';
const ROOM_LABEL = `#${TARGET_ROOM}`;
const ROOM_SUFFIX = `· ${ROOM_LABEL}`;
const SAME_ROOM_ROOT = 'Do we have the crane repair schedule?';
const AFTER_LINK = 'for details.';
const THREAD_ROOT = 'Crane maintenance plan for next week, details in this thread.';
const THREAD_REPLY = 'The spare parts for crane two arrive on Tuesday morning.';
const NOTICE = 'Berth four is closed for dredging until the end of the month.';

test.use({
  launchOptions: CHROMIUM_WITH_SCROLLBARS,
});

const register = async (username: string, displayname: string): Promise<MatrixSession> => {
  const session = await registerDisposableUser(username, PASSWORD);
  await matrixFetch(HOMESERVER, `/profile/${encodeURIComponent(session.userId)}/displayname`, {
    method: 'PUT',
    accessToken: session.accessToken,
    body: JSON.stringify({ displayname }),
  });
  return session;
};

const matrixTo = (roomId: string, eventId: string) =>
  `https://matrix.to/#/${roomId}/${eventId}?via=localhost`;

/** The reader's 26 rooms, with linked threads here and in Harbor operations, and a private room. */
const seed = async (name: string, encrypted: boolean) => {
  const username = `mlp_${name}_${RUN}`;
  const reader = await register(username, 'Harbor Coordinator');
  const stranger = await register(`mlp_${name}_other_${RUN}`, 'Quay Planner');
  await Promise.all(
    Array.from({ length: 24 }, (_, index) =>
      createRoom(HOMESERVER, reader.accessToken, { name: `Project room ${index + 1}` })
    )
  );
  const targetRoomId = await createRoom(HOMESERVER, reader.accessToken, { name: TARGET_ROOM });
  const sourceRoomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: 'Shift notes',
    encrypted,
  });
  const send = (roomId: string, content: Record<string, unknown>, session = reader) =>
    sendRoomMessage(HOMESERVER, session.accessToken, roomId, content);
  const thread = async (roomId: string, rootBody: string, summary?: string) => {
    const { rootId, replyId } = await sendThreadInRoom(HOMESERVER, reader.accessToken, roomId, {
      rootBody,
      replyBody: THREAD_REPLY,
    });
    if (summary) {
      await send(roomId, {
        msgtype: 'm.notice',
        body: summary,
        'm.relates_to': {
          rel_type: 'm.thread',
          event_id: rootId,
          is_falling_back: true,
          'm.in_reply_to': { event_id: replyId },
        },
        'io.mindroom.thread_summary': {
          version: 1,
          summary,
          generated_at: new Date().toISOString(),
          message_count: 2,
        },
      });
    }
    return rootId;
  };
  const root = await thread(targetRoomId, THREAD_ROOT, SHORT_TITLE);
  const longRoot = await thread(targetRoomId, 'Can we review the repair checklist?', LONG_TITLE);
  const untitled = await thread(targetRoomId, 'Who is covering the next shift?');
  const sameRoomRoot = encrypted
    ? undefined
    : await thread(sourceRoomId, SAME_ROOM_ROOT, SHORT_TITLE);
  const notice = await send(targetRoomId, { msgtype: 'm.text', body: NOTICE });
  const strangerRoom = await createRoom(HOMESERVER, stranger.accessToken, { name: 'Private' });
  const strangerEvent = await send(
    strangerRoom,
    { msgtype: 'm.text', body: 'Not for the reader.' },
    stranger
  );
  return {
    username,
    reader,
    sourceRoomId,
    targetRoomId,
    root,
    longRoot,
    untitled,
    sameRoomRoot,
    notice,
    elsewhere: { roomId: strangerRoom, eventId: strangerEvent },
  };
};
type Seeded = Awaited<ReturnType<typeof seed>>;

/** The posted messages: what each says around its link, the link, and what the link reads as. */
const postings = (seeded: Seeded, origin: string, sameRoomRoot: string) =>
  [
    {
      before: 'Open:',
      href: matrixTo(seeded.targetRoomId, seeded.root),
      reads: `${SHORT_TITLE} ${ROOM_SUFFIX}`,
      summary: SHORT_TITLE,
      thread: true,
    },
    {
      before: 'Here:',
      href: matrixTo(seeded.sourceRoomId, sameRoomRoot),
      reads: SHORT_TITLE,
      summary: SHORT_TITLE,
      thread: true,
    },
    {
      before: 'Full plan:',
      href: matrixTo(seeded.targetRoomId, seeded.longRoot),
      reads: `${LONG_TITLE} ${ROOM_SUFFIX}`,
      summary: LONG_TITLE,
      thread: true,
    },
    {
      before: 'Next shift:',
      href: matrixTo(seeded.targetRoomId, seeded.untitled),
      reads: `Thread in ${ROOM_LABEL}`,
      thread: true,
    },
    {
      before: 'Dredging notice:',
      // The app's own link to a message, as Copy Link makes it.
      href: `${origin}/${encodeURIComponent(seeded.targetRoomId)}/${encodeURIComponent(
        seeded.notice
      )}?via=localhost`,
      reads: `Message in ${ROOM_LABEL}`,
    },
    {
      before: 'Someone else wrote:',
      href: matrixTo(seeded.elsewhere.roomId, seeded.elsewhere.eventId),
      reads: 'Message in another room',
    },
  ] as const;

const messageRow = (page: Page, text: string) =>
  page.locator('[data-message-id^="$"]').filter({ hasText: text }).last();

/** Measure the pill, the glyphs within it and their neighbors in the message body. */
const measure = (link: Locator) =>
  link.evaluate((anchor) => {
    const textRects = (node: Node | null) => {
      if (node?.nodeType !== Node.TEXT_NODE || !node.textContent?.trim()) return [];
      const range = document.createRange();
      range.selectNodeContents(node);
      return Array.from(range.getClientRects()).filter((rect) => rect.width > 0);
    };
    const row = anchor.closest<HTMLElement>('[data-message-id]')!;
    const body = anchor.closest('[data-body-direction]') ?? row;
    const box = anchor.getBoundingClientRect();
    const bodyBox = body.getBoundingClientRect();
    const lineHeight = parseFloat(getComputedStyle(body).lineHeight);
    const walker = document.createTreeWalker(anchor, NodeFilter.SHOW_TEXT);
    const label: DOMRect[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      label.push(...textRects(node));
    }
    const first = label[0];
    const icon = anchor.querySelector('svg')?.getBoundingClientRect();
    const title = anchor.querySelector('bdi');
    const titleStyle = title && getComputedStyle(title);
    const suffix = title?.nextElementSibling;
    const suffixBox = suffix?.getBoundingClientRect();
    // A visible suffix can still clip its text at its own width cap.
    const range = document.createRange();
    if (suffix) range.selectNodeContents(suffix);
    const suffixText = range.getBoundingClientRect();
    const labelElement = title ?? anchor;
    // Neighbors may wrap. Compare glyph centers on the same line, not the pill's border to text.
    const middle = (rect: DOMRect) => (rect.top + rect.bottom) / 2;
    const offsets = first
      ? [...textRects(anchor.previousSibling), ...textRects(anchor.nextSibling)]
          .map((rect) => Math.abs(middle(rect) - middle(first)))
          .filter((offset) => offset < lineHeight / 2)
      : [];
    return {
      lines: anchor.getClientRects().length,
      height: box.height,
      lineHeight,
      inside: box.left >= bodyBox.left - 1 && box.right <= bodyBox.right + 1,
      rowText: row.innerText,
      iconFirst: !!first && !!icon && icon.right <= first.left + 1,
      labelHeight: label.length
        ? Math.max(...label.map((rect) => rect.bottom)) - Math.min(...label.map((rect) => rect.top))
        : 0,
      offsets,
      titleClipped:
        !!title &&
        title.clientWidth > 0 &&
        title.scrollWidth > title.clientWidth &&
        titleStyle?.textOverflow === 'ellipsis' &&
        ['hidden', 'clip'].includes(titleStyle.overflowX),
      roomFits:
        title && suffixBox
          ? suffixText.width > 0 &&
            suffixText.left >= title.getBoundingClientRect().right - 1 &&
            suffixText.right <= Math.min(suffixBox.right, box.right) + 1
          : labelElement.scrollWidth <= labelElement.clientWidth + 1,
    };
  });

const sendFromComposer = async (page: Page, form: 'desktop' | 'phone', body: string) => {
  const composer = page.locator('[data-editable-name="RoomInput"]');
  await expect(composer).toBeVisible({ timeout: 60_000 });
  await composer.click();
  await page.keyboard.insertText(body);
  if (form === 'phone') await page.getByRole('button', { name: 'Send message' }).click();
  else await page.keyboard.press('Enter');
};

const encryptedSourceThread = async (page: Page, form: 'desktop' | 'phone', sourcePath: string) => {
  await sendFromComposer(page, form, SAME_ROOM_ROOT);
  const row = messageRow(page, SAME_ROOM_ROOT);
  await expect(row).toBeVisible({ timeout: 60_000 });
  const root = (await row.getAttribute('data-message-id'))!;
  await page.goto(`${sourcePath}?threadId=${encodeURIComponent(root)}`);
  const banner = page.locator('[data-thread-context-banner]');
  await banner.getByRole('button', { name: 'Thread options' }).click({ timeout: 60_000 });
  await page.getByRole('menuitem', { name: 'Edit summary', exact: true }).click();
  const edit = page.getByRole('dialog', { name: 'Edit summary', exact: true });
  await edit.getByRole('textbox', { name: 'Summary', exact: true }).fill(SHORT_TITLE);
  const [sent] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === 'PUT' && response.url().includes('/send/m.room.encrypted/'),
      { timeout: 60_000 }
    ),
    edit.getByRole('button', { name: 'Save summary', exact: true }).click(),
  ]);
  expect(sent.ok(), 'the same-room summary is accepted as an encrypted event').toBe(true);
  await expect(banner.locator('[data-thread-context-summary]')).toHaveText(SHORT_TITLE, {
    timeout: 30_000,
  });
  await page.goto(sourcePath);
  return root;
};

const checkPill = async (page: Page, post: ReturnType<typeof postings>[number], where: string) => {
  const row = messageRow(page, post.before);
  await expect(row, where).toBeVisible({ timeout: 60_000 });
  const link = row.locator('a[data-mention-event-id]');
  // Wait for the title and thread data to arrive through sync/cache, not for a fixed delay.
  await expect(link, where).toHaveText(post.reads, { timeout: 30_000, useInnerText: true });
  const summary = 'summary' in post ? post.summary : undefined;
  await expect(link).toHaveAttribute('title', summary ? `${summary}\n${post.href}` : post.href);
  const box = await measure(link);
  expect(box.rowText, `the URL is not shown: ${where}`).not.toContain(post.href);
  expect(box.rowText).not.toContain('matrix.to');
  expect(box.lines, `the pill has one box: ${where}`).toBe(1);
  // Allow one pixel of browser font rounding at the line and box edges.
  expect(box.height, `the pill takes one line: ${where}`).toBeLessThanOrEqual(box.lineHeight + 1);
  expect(box.labelHeight, `the label takes one line: ${where}`).toBeLessThanOrEqual(
    box.lineHeight + 1
  );
  expect(box.inside, `the pill stays inside its message: ${where}`).toBe(true);
  if ('thread' in post) {
    await expect(link.locator('[aria-hidden="true"] svg, svg[aria-hidden="true"]')).toBeVisible();
    expect(box.iconFirst, `the thread icon leads: ${where}`).toBe(true);
    if (post.reads === SHORT_TITLE) expect(box.offsets, where).not.toHaveLength(0);
    expect(Math.max(0, ...box.offsets), `the pill aligns with text: ${where}`).toBeLessThanOrEqual(
      1
    );
  } else {
    await expect(link.locator('svg')).toHaveCount(0);
  }
  if (post.reads.endsWith(ROOM_LABEL)) {
    if (summary) await expect(link.getByText(ROOM_LABEL, { exact: true })).toBeVisible();
    expect(box.roomFits, `the room name stays unclipped: ${where}`).toBe(true);
  }
  if (summary === LONG_TITLE) {
    expect(box.titleClipped, `the long title has an ellipsis: ${where}`).toBe(true);
  }
};

const shoot = async (page: Page, testInfo: TestInfo, name: string) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/message-link-pills-${name}.png` });
  await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
};

const check = async (
  page: Page,
  engine: string,
  form: 'desktop' | 'phone',
  encrypted: boolean,
  testInfo: TestInfo
) => {
  const kind = encrypted ? 'encrypted' : 'plain';
  const seeded = await seed(`${engine}_${form}_${kind[0]}`, encrypted);
  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: seeded.username,
    password: PASSWORD,
  });
  const origin = new URL(page.url()).origin;
  const sourcePath = `/home/${encodeURIComponent(seeded.sourceRoomId)}`;
  await page.goto(sourcePath);
  const sameRoomRoot = seeded.sameRoomRoot ?? (await encryptedSourceThread(page, form, sourcePath));
  const posts = postings(seeded, origin, sameRoomRoot);
  const send = (content: Record<string, unknown>) =>
    sendRoomMessage(HOMESERVER, seeded.reader.accessToken, seeded.sourceRoomId, content);
  for (const post of posts) {
    const body = `${post.before} ${post.href} ${AFTER_LINK}`;
    if (encrypted) {
      // eslint-disable-next-line no-await-in-loop
      await sendFromComposer(page, form, body);
      // eslint-disable-next-line no-await-in-loop
      await expect(messageRow(page, post.before)).toBeVisible({ timeout: 60_000 });
    } else {
      // eslint-disable-next-line no-await-in-loop
      await send({ msgtype: 'm.text', body });
    }
  }
  if (!encrypted) {
    // A link with a text of its own keeps it, even when the thread has a summary.
    const own = posts[0].href;
    await send({
      msgtype: 'm.text',
      body: `Read the repair schedule: ${own}`,
      format: 'org.matrix.custom.html',
      formatted_body: `Read <a href="${own}">the repair schedule</a> first.`,
    });
    const authored = messageRow(page, 'the repair schedule').getByRole('link', {
      name: 'the repair schedule',
      exact: true,
    });
    await expect(authored).toHaveAttribute('href', own, { timeout: 60_000 });
    await expect(authored.locator('svg')).toHaveCount(0);
    await expect(authored).not.toHaveAttribute('title', /.+/);
  }

  for (const post of posts) {
    // eslint-disable-next-line no-await-in-loop
    await checkPill(page, post, `${post.before} (${engine}, ${form}, ${kind})`);
  }
  await shoot(page, testInfo, `${engine}-${form}-${kind}`);

  // The thread link opens its room at the thread's first message, in the same tab.
  const threadLink = messageRow(page, posts[0].before).locator('a[data-mention-event-id]');
  if (form === 'phone') await threadLink.tap();
  else await threadLink.click();
  await expect(page).toHaveURL(
    (url) => {
      const path = decodeURIComponent(url.pathname);
      return path.includes(seeded.targetRoomId) && path.includes(seeded.root);
    },
    { timeout: 30_000 }
  );
  await expect(page.locator(`[data-message-id="${seeded.root}"]`)).toBeVisible({
    timeout: 30_000,
  });
  expect(page.context().pages()).toHaveLength(1);
};

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

for (const [form, options] of [
  ['desktop', DESKTOP],
  ['phone', PHONE],
] as const) {
  test.describe(form, () => {
    test.use(options);
    for (const encrypted of [false, true]) {
      const title = `links to messages show thread and room pills (${
        encrypted ? 'encrypted' : 'plain'
      } room`;

      test(`${title}, Chromium, ${form})`, async ({ page }, testInfo) => {
        test.setTimeout(240_000);
        await check(page, 'chromium', form, encrypted, testInfo);
      });

      test(`${title}, WebKit, ${form})`, async ({ baseURL }, testInfo) => {
        test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
        test.setTimeout(240_000);
        // The runner adds the file's launch options, whose Chromium flag WebKit refuses.
        const browser = await launchWebKit();
        try {
          const context = await browser.newContext({ ...options, baseURL });
          await check(await context.newPage(), 'webkit', form, encrypted, testInfo);
        } finally {
          await browser.close();
        }
      });
    }
  });
}
