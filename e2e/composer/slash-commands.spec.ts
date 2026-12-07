import { expect, test, type Page } from '@playwright/test';
import { activeAccountButtonNamePattern } from '../helpers/auth';
import { buildLoginPath } from '../env';
import { createPrivateRoom, matrixFetch, sendRoomMessage } from '../helpers/matrix';
import { roomViewSwitch } from '../helpers/roomViewSwitch';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
} from '../helpers/disposableAccounts';

// Slash commands in the composer: typing `/` as the first word opens the command menu, a
// message command changes what is sent, a command that acts changes the room without sending a
// message, and one that cannot run keeps the text and says why. Runs against the disposable
// homeserver of `just hs-up` (or a slot of scripts/e2e-slot.sh).

const SERVER_NAME = 'matrix.localhost';
const PASSWORD = 'slash-commands-password';
const RUN = Date.now().toString(36);

type RoomEvent = { type: string; content: Record<string, unknown> };

const register = async (username: string): Promise<string> => {
  const body = await matrixFetch<{ access_token: string }>(HOMESERVER, '/register', {
    method: 'POST',
    body: JSON.stringify({ username, password: PASSWORD, auth: { type: 'm.login.dummy' } }),
  });
  return body.access_token;
};

const signIn = async (page: Page, username: string) => {
  await page.goto(buildLoginPath(HOMESERVER));
  await expect(page.locator('input[name="serverInput"]')).toHaveValue(HOMESERVER, {
    timeout: 60_000,
  });
  await page.locator('input[name="usernameInput"]').fill(username);
  await page.locator('input[name="passwordInput"]').fill(PASSWORD);
  await page.getByRole('button', { name: 'Login' }).click();
  await expect(page.getByRole('button', { name: activeAccountButtonNamePattern })).toBeVisible({
    timeout: 120_000,
  });
};

const composer = (page: Page) => page.locator('[data-editable-name="RoomInput"]');

/** A member's current `m.room.member` content, from the room's member list. */
const memberContent = async (token: string, roomId: string, userId: string) => {
  const { chunk } = await matrixFetch<{ chunk: Array<RoomEvent & { state_key: string }> }>(
    HOMESERVER,
    `/rooms/${encodeURIComponent(roomId)}/members`,
    { accessToken: token }
  );
  return chunk.find((event) => event.state_key === userId)?.content ?? {};
};

const latestMessages = async (token: string, roomId: string) => {
  const { chunk } = await matrixFetch<{ chunk: RoomEvent[] }>(
    HOMESERVER,
    `/rooms/${encodeURIComponent(roomId)}/messages?dir=b&limit=20`,
    { accessToken: token }
  );
  return chunk.filter((event) => event.type === 'm.room.message');
};

test('slash commands: the menu, a message command, commands that act, and a refusal', async ({
  page,
}, testInfo) => {
  test.setTimeout(360_000);
  test.skip(
    !(await disposableHomeserverIsUp()),
    `No homeserver at ${HOMESERVER}; run \`just hs-up\``
  );

  const owner = `slash_owner_${RUN}`;
  const guest = `slash_guest_${RUN}`;
  const token = await register(owner);
  await register(guest);
  const roomId = await createPrivateRoom(HOMESERVER, token, {
    name: 'Command Deck',
    topic: 'Slash commands at work',
  });
  const latestBody = async () => (await latestMessages(token, roomId))[0]?.content.body;
  await sendRoomMessage(HOMESERVER, token, roomId, { msgtype: 'm.text', body: 'Deck open' }, RUN);

  await signIn(page, owner);
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  await expect(composer(page)).toBeVisible({ timeout: 60_000 });
  // The Full view shows sent messages as rows, the plainest place to read a sent body.
  const viewSwitch = roomViewSwitch(page);
  await expect(viewSwitch).toBeVisible({ timeout: 60_000 });
  if ((await viewSwitch.getAttribute('aria-pressed')) === 'true') await viewSwitch.click();

  // `/` as the first word lists the commands with what they do.
  await composer(page).click();
  await page.keyboard.type('/');
  const commands = page.locator('[data-slash-command]');
  await expect(page.getByText('Commands', { exact: true })).toBeVisible();
  await expect(commands.first()).toHaveText(/\/help/);
  await expect(page.locator('[data-slash-command="invite"]')).toContainText('Invite user to room.');
  // MindRoom's commands come first, this app's in their own section after them.
  await expect(
    page.getByRole('group', { name: 'This app' }).locator('[data-slash-command="me"]')
  ).toBeVisible();
  await expect(
    page.getByRole('group', { name: 'MindRoom agents' }).locator('[data-slash-command="schedule"]')
  ).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('slash-menu.png') });

  // Typing narrows the list; Tab takes the first command and leaves room for its arguments.
  await page.keyboard.type('pla');
  await expect(commands).toHaveCount(1);
  // A filter that matches one section shows that section alone: no line, no empty label.
  const menu = page.getByRole('listbox');
  await expect(menu.locator(':scope > *')).toHaveCount(1);
  await expect(menu.getByRole('group')).toHaveCount(1);
  await expect(menu.getByRole('group', { name: 'This app' })).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(commands).toHaveCount(0);
  await expect(composer(page)).toContainText('/plain');
  // `/plain` sends the Markdown as typed, with no HTML.
  await page.keyboard.type('**not bold**');
  await page.keyboard.press('Enter');
  await expect
    .poll(
      async () => {
        const content = (await latestMessages(token, roomId))[0]?.content;
        return content && { body: content.body, formatted: content.formatted_body };
      },
      { timeout: 30_000 }
    )
    .toEqual({ body: '**not bold**', formatted: undefined });
  await expect(page.getByText('**not bold**', { exact: true })).toBeVisible();

  // MindRoom's commands are in the menu with their syntax, and go out exactly as typed for the
  // room's agents; a /word that is no command stays unsent.
  await page.keyboard.type('/s');
  await expect(page.locator('[data-slash-command="schedule"]')).toContainText('/schedule <task>');
  await page.screenshot({ path: testInfo.outputPath('slash-menu-mindroom.png') });
  // The arrow keys cross the line between the sections and wrap at both ends; Enter picks the
  // active row. Prefix matches come first, even across sections.
  const schedule = page
    .getByRole('group', { name: 'MindRoom agents' })
    .locator('[data-slash-command="schedule"]');
  const startDm = page
    .getByRole('group', { name: 'This app' })
    .locator('[data-slash-command="startdm"]');
  await page.keyboard.press('ArrowDown');
  await expect(schedule).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(startDm).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(schedule).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(commands.last()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(schedule).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(commands).toHaveCount(0);
  await expect(composer(page)).toContainText('/schedule');
  await composer(page).click();
  await page.keyboard.press('End');
  await page.keyboard.type('in 5 min do x');
  await page.keyboard.press('Enter');
  await expect.poll(latestBody, { timeout: 30_000 }).toBe('/schedule in 5 min do x');

  await page.keyboard.type('!go');
  await expect(page.getByText('!goal <task>', { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('bang-goal-menu.png') });
  for (let i = 0; i < '!go'.length; i++) await page.keyboard.press('Backspace');

  await page.keyboard.type('/go');
  await expect(page.locator('[data-slash-command="goal"]')).toContainText('/goal <task>');
  await page.screenshot({ path: testInfo.outputPath('slash-goal-menu.png') });
  await page.keyboard.press('Tab');
  await page.keyboard.type('review the release notes');
  await page.keyboard.press('Enter');
  await expect.poll(latestBody, { timeout: 30_000 }).toBe('/goal review the release notes');

  // A typo must not be completed to a different command when Enter is pressed.
  await page.keyboard.type('/eave');
  await expect(commands).toHaveCount(0);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('alert').filter({ hasText: '/eave is not a command' })).toBeVisible();
  // The refused text stays; delete it key by key, as select-all does not reliably reach the editor.
  await expect(composer(page)).toContainText('/eave');
  for (let i = 0; i < '/eave'.length; i++) await page.keyboard.press('Backspace');
  await expect(composer(page)).not.toContainText('/eave');
  await expect(page.getByRole('button', { name: 'Send to room anyway' })).toHaveCount(0);

  const typo = `/kik @${guest}:${SERVER_NAME} typed as a message`;
  await page.keyboard.type(typo);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('alert').filter({ hasText: '/kik is not a command' })).toBeVisible();
  expect(await latestBody()).not.toBe(typo);
  await page.screenshot({ path: testInfo.outputPath('slash-send-anyway.png') });
  const sendAnyway = page.getByRole('button', { name: 'Send to room anyway' });
  await sendAnyway.focus();
  await sendAnyway.press('Enter');
  await expect.poll(latestBody, { timeout: 30_000 }).toBe(typo);
  await expect(sendAnyway).toHaveCount(0);
  await composer(page).click();

  // A command that acts sends no message: the invite lands and the composer empties.
  const before = (await latestMessages(token, roomId)).length;
  // The space after the user ID ends the word, so no mention menu takes the Enter.
  await page.keyboard.type(`/invite @${guest}:${SERVER_NAME} `);
  await page.keyboard.press('Enter');
  await expect
    .poll(async () => (await memberContent(token, roomId, `@${guest}:${SERVER_NAME}`)).membership, {
      timeout: 30_000,
    })
    .toBe('invite');
  await expect(composer(page)).not.toContainText('/invite');

  expect((await latestMessages(token, roomId)).length).toBe(before);

  // A command that cannot run keeps the text and shows its usage.
  await page.keyboard.type('/startdm not-a-user');
  await page.keyboard.press('Enter');
  await expect(
    page.getByRole('alert').filter({ hasText: 'Could not run /startdm.' })
  ).toBeVisible();
  await expect(composer(page)).toContainText('/startdm not-a-user');
  await page.screenshot({ path: testInfo.outputPath('slash-refused.png') });
  expect((await latestMessages(token, roomId)).length).toBe(before);
});
