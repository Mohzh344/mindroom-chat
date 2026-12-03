import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { png } from '../helpers/busyThreadRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  createPrivateRoom,
  joinRoom,
  matrixFetch,
  seedRoomOverviewState,
  sendStateEvent,
  setDirectAccountData,
} from '../helpers/matrix';

const SHOTS = process.env.OWN_FIRST_THREAD_REPLY_SHOTS;
const IMAGE = 'moon-fair-gradient.png';
// The composer can convert the generated PNG to WebP before sending it.
const IMAGE_NAME = /^moon-fair-gradient\.(png|webp)$/;
const CAPTION = 'These are the colors for the moon fair kite.';

test.use({ serviceWorkers: 'block' });

type Echo = { unsigned?: { transaction_id?: string; 'm.relations'?: { 'm.thread'?: unknown } } };
type RoomSync = { rooms?: { join?: Record<string, { timeline?: { events?: Echo[] } }> } };

const observeOwnEchoes = (page: Page, roomId: string) => {
  const echoes = new Map<string, Echo>();
  page.on('response', async (response) => {
    const url = new URL(response.url());
    if (url.origin !== HOMESERVER || !url.pathname.endsWith('/sync') || !response.ok()) return;
    const sync = (await response.json().catch(() => undefined)) as RoomSync | undefined;
    for (const event of sync?.rooms?.join?.[roomId]?.timeline?.events ?? []) {
      const txn = event.unsigned?.transaction_id;
      if (txn) echoes.set(txn, event);
    }
  });
  return echoes;
};

for (const encrypted of [false, true]) {
  const kind = encrypted ? 'encrypted' : 'unencrypted';
  test(`sending an image with a caption adds a first-reply chip in an ${kind} DM`, async ({
    page,
  }) => {
    test.setTimeout(180_000);
    test.skip(
      !(await disposableHomeserverIsUp()),
      `No homeserver at ${HOMESERVER}; run \`just hs-up\``
    );

    const stamp = randomUUID().slice(0, 8);
    const password = 'moon-fair-fixture-only';
    const [sender, peer] = await Promise.all([
      registerDisposableUser(`zella_${stamp}`, password),
      registerDisposableUser(`nivo_${stamp}`, password),
    ]);
    await matrixFetch(HOMESERVER, `/profile/${encodeURIComponent(sender.userId)}/displayname`, {
      method: 'PUT',
      accessToken: sender.accessToken,
      body: JSON.stringify({ displayname: 'Zella Cloudwing' }),
    });
    const roomId = await createPrivateRoom(HOMESERVER, sender.accessToken, {
      name: 'Moon Fair Kite Club',
      isDirect: true,
      invite: [peer.userId],
    });
    if (encrypted) {
      await sendStateEvent(HOMESERVER, sender.accessToken, roomId, 'm.room.encryption', '', {
        algorithm: 'm.megolm.v1.aes-sha2',
      });
    }
    await joinRoom(HOMESERVER, peer.accessToken, roomId);
    await setDirectAccountData(HOMESERVER, sender.accessToken, sender.userId, peer.userId, roomId);

    await page.setViewportSize({ width: 1280, height: 800 });
    await loginWithPassword(page, { homeserver: HOMESERVER, username: sender.username, password });
    await seedRoomOverviewState({ page, roomId, userId: sender.userId, viewMode: 'threaded' });
    const roomPath = `/home/${encodeURIComponent(roomId)}/`;
    // Opening the overview fetches the All and Participated lists. Let both empty lists finish
    // before sending, so neither can discover the new thread instead of the reply's remote echo.
    const initialLists = Promise.all(
      ['all', 'participated'].map((include) =>
        page.waitForResponse(
          (response) => {
            const url = new URL(response.url());
            return (
              url.origin === HOMESERVER &&
              decodeURIComponent(url.pathname).endsWith(`/rooms/${roomId}/threads`) &&
              url.searchParams.get('include') === include &&
              response.ok()
            );
          },
          { timeout: 30_000 }
        )
      )
    );
    const [lists] = await Promise.all([initialLists, page.goto(roomPath)]);
    const pages = await Promise.all(lists.map((response) => response.json() as Promise<unknown>));
    expect(pages).toEqual([
      expect.objectContaining({ chunk: [] }),
      expect.objectContaining({ chunk: [] }),
    ]);
    const composer = page.locator('[data-editable-name="RoomInput"]');
    await expect(composer).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('client-sync-status')).toHaveCount(0, { timeout: 60_000 });

    const rows = page.locator('[data-message-item]');
    const image = page.getByAltText(IMAGE_NAME);
    const imageRow = rows.filter({ has: image });
    const chip = imageRow.locator('button[data-thread-root-id]');
    const echoes = observeOwnEchoes(page, roomId);
    let imageTxn = '';
    let captionTxn = '';
    let releaseCaption = () => {};
    const captionGate = new Promise<void>((resolve) => {
      releaseCaption = resolve;
    });
    await page.route(
      (url) =>
        url.origin === HOMESERVER &&
        decodeURIComponent(url.pathname).includes(`/rooms/${roomId}/send/m.room.`),
      async (route) => {
        const request = route.request();
        if (request.method() === 'PUT') {
          const txn = decodeURIComponent(new URL(request.url()).pathname.split('/').at(-1) ?? '');
          const content = request.postDataJSON() as { 'm.relates_to'?: { rel_type?: string } };
          if (content['m.relates_to']?.rel_type === 'm.thread') {
            captionTxn = txn;
            await captionGate;
          } else {
            imageTxn = txn;
          }
        }
        await route.continue();
      }
    );

    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Attach files', exact: true }).click();
    const fileChooser = await chooser;
    await fileChooser.setFiles({
      name: IMAGE,
      mimeType: 'image/png',
      buffer: png(320, 160, 105),
    });
    await expect(page.getByText(IMAGE_NAME)).toBeVisible();
    await composer.click();
    await page.keyboard.type(CAPTION);
    await page.keyboard.press('Enter');

    try {
      // The row alone may be a local echo. Wait for /sync to confirm the image before allowing
      // the caption PUT, so the server cannot bundle the reply into the image's own echo.
      await expect
        .poll(() => echoes.has(imageTxn), { message: 'image remote echo', timeout: 30_000 })
        .toBe(true);
      expect(echoes.get(imageTxn)?.unsigned?.['m.relations']?.['m.thread']).toBeUndefined();
      await expect(imageRow).toBeVisible();
      await expect(chip).toHaveCount(0);
    } finally {
      releaseCaption();
    }
    await expect
      .poll(() => echoes.has(captionTxn), { message: 'caption remote echo', timeout: 30_000 })
      .toBe(true);
    await expect(rows.filter({ hasText: CAPTION })).toHaveCount(0);
    await expect(page).toHaveURL((url) => url.pathname === roomPath && !url.search);

    const shot = async (name: string) => {
      if (!SHOTS) return;
      await expect(page.getByTestId('client-sync-status')).toHaveCount(0, { timeout: 60_000 });
      await expect
        .poll(() => image.evaluate((img) => (img as HTMLImageElement).naturalWidth))
        .toBeGreaterThan(0);
      await page.mouse.move(0, 0);
      await page.screenshot({ path: `${SHOTS}/own-first-thread-reply-${name}.png` });
    };
    try {
      await expect(chip.getByText('1 reply', { exact: true })).toBeVisible({ timeout: 10_000 });
    } catch (error) {
      await shot(`before-${kind}`);
      throw error;
    }
    await shot(kind);

    const rootId = await chip.getAttribute('data-thread-root-id');
    await chip.click();
    await expect.poll(() => new URL(page.url()).searchParams.get('threadId')).toBe(rootId);
    await expect(page.locator('[data-thread-context-banner]')).toBeVisible({ timeout: 30_000 });
    await expect(rows.getByText(CAPTION, { exact: true })).toBeVisible({ timeout: 30_000 });
  });
}
