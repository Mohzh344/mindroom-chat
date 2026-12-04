import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  CHROMIUM_WITH_SCROLLBARS,
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { joinRoom, matrixFetch, sendRoomMessage } from '../helpers/matrix';
import { leaveCompactView } from '../helpers/roomViewSwitch';

const PASSWORD = 'markdown-parity-spec-password';
const SHOTS = process.env.MARKDOWN_PARITY_SHOTS;
const BODY = `Release check for **v2.4**[^1]

---

- Build
  - Artifacts verified

<details><summary>Details</summary>

All checks passed.

</details>

[^1]: Staging cluster verified.`;

// Captured from the backend's markdown_to_html(BODY), independently of the composer.
const HTML = `<p>Release check for <strong>v2.4</strong><sup class="footnote-ref"><a href="#fn1" id="fnref1">[1]</a></sup></p>
<hr>
<ul>
<li>Build
<ul>
<li>Artifacts verified</li>
</ul>
</li>
</ul>
<details><summary>Details</summary>
<p>All checks passed.</p>
</details>
<hr class="footnotes-sep">
<section class="footnotes">
<ol class="footnotes-list">
<li id="fn1" class="footnote-item"><p>Staging cluster verified. <a href="#fnref1" class="footnote-backref">↩︎</a></p>
</li>
</ol>
</section>
`;

test.use({
  launchOptions: CHROMIUM_WITH_SCROLLBARS,
  viewport: { width: 1280, height: 900 },
  deviceScaleFactor: 2,
  permissions: ['clipboard-read', 'clipboard-write'],
});

const register = async (name: string, displayName: string) => {
  const user = await registerDisposableUser(`parity_${name}_${Date.now().toString(36)}`, PASSWORD);
  await matrixFetch(HOMESERVER, `/profile/${encodeURIComponent(user.userId)}/displayname`, {
    method: 'PUT',
    accessToken: user.accessToken,
    body: JSON.stringify({ displayname: displayName }),
  });
  return user;
};

const openRoom = async (page: Page, roomId: string) => {
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  const composer = page.locator('[data-editable-name="RoomInput"]');
  await expect(composer).toBeVisible();
  await leaveCompactView(page);
  return composer;
};

const expectMarkup = async (row: Locator) => {
  await expect(row.locator('strong')).toHaveText('v2.4');
  await expect(row.locator('hr:not(.footnotes-sep)')).toHaveCount(1);
  await expect(row.locator('ul > li > ul > li')).toHaveText('Artifacts verified');
  await expect(row.locator('details > summary')).toHaveText('Details');
  await expect(row.locator('details')).toContainText('All checks passed.');
  await expect(row.locator('sup.footnote-ref a')).toHaveText('[1]');
  await expect(row.locator('section.footnotes ol > li')).toContainText('Staging cluster verified.');
};

const captureParity = async (page: Page, original: Locator, sent: Locator) => {
  if (!SHOTS) return;
  await page.mouse.move(0, 0);
  await expect(original).toBeInViewport();
  await expect(sent).toBeInViewport();
  const [first, second] = await Promise.all([original.boundingBox(), sent.boundingBox()]);
  const viewport = page.viewportSize();
  if (!first || !second || !viewport)
    throw new Error('Both messages must be visible to capture parity.');
  const x = Math.max(0, Math.floor(Math.min(first.x, second.x) - 12));
  const y = Math.max(0, Math.floor(Math.min(first.y, second.y) - 12));
  const right = Math.min(
    viewport.width,
    Math.ceil(Math.max(first.x + first.width, second.x + second.width) + 12)
  );
  const bottom = Math.min(
    viewport.height,
    Math.ceil(Math.max(first.y + first.height, second.y + second.height) + 12)
  );
  await page.screenshot({
    path: `${SHOTS}/parity.png`,
    clip: { x, y, width: right - x, height: bottom - y },
    animations: 'disabled',
    scale: 'device',
  });
};

test('copying and sending agent Markdown keeps its message formatting', async ({ page }) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  const [reader, agent] = await Promise.all([
    register('reader', 'Robin'),
    register('agent', 'Release Assistant'),
  ]);
  const roomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: 'Release check',
    invite: [agent.userId],
  });
  await joinRoom(HOMESERVER, agent.accessToken, roomId);
  const originalId = await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
    msgtype: 'm.text',
    body: BODY,
    format: 'org.matrix.custom.html',
    formatted_body: HTML,
  });
  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: reader.username,
    password: PASSWORD,
  });
  const composer = await openRoom(page, roomId);
  const original = page.locator(`[data-message-id="${originalId}"]`);
  await expect(original).toBeVisible();
  await expectMarkup(original);
  await original.getByText('v2.4', { exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Copy Text', exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(BODY);
  await composer.click();
  await page.keyboard.press('ControlOrMeta+V');
  await expect(composer).toContainText('Staging cluster verified.');
  await page.keyboard.press('Enter');

  const sent = page.locator(`[data-message-id]:not([data-message-id="${originalId}"])`).filter({
    hasText: 'Release check for',
  });
  await expect(sent).toBeVisible();
  await expectMarkup(sent);
  await captureParity(page, original, sent);
});
