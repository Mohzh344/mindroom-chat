import { expect, test, type Page } from '@playwright/test';
import { avatarCacheName } from '../../src/sw/avatarCache';
import { deactivateActiveAccount } from '../helpers/accounts';
import { loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { matrixFetch } from '../helpers/matrix';

// The avatars kept in the account's offline cache go with it
// on every way out, also those that skip Logout: the homeserver ending the device, and
// deactivating the account. Runs against the disposable homeserver.
const PASSWORD = 'sign-out-avatars-password';
const RUN = Date.now().toString(36);
// A 48 px solid square.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAIAAADYYG7QAAAAQklEQVR4nO3OQQ0AIAwAsQlDBLKRhQuOR5MK6Jy9vjL5QEhISKgeCAkJCdUDISEhoXogJCQkVA+EhISE6oGQkNBjF21V9KbVaAsfAAAAAElFTkSuQmCC',
  'base64'
);

test.use({ viewport: { width: 1280, height: 800 } });

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

/** A disposable account with a picture, signed in here until the account avatar is kept. */
const signInWithKeptAvatar = async (page: Page, name: string): Promise<string> => {
  const user = await registerDisposableUser(`soa_${name}_${RUN}`, PASSWORD);
  const uploaded = await fetch(`${HOMESERVER}/_matrix/media/v3/upload?filename=avatar.png`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${user.accessToken}`, 'Content-Type': 'image/png' },
    body: PNG,
  });
  expect(uploaded.ok).toBe(true);
  const { content_uri: avatarUrl } = (await uploaded.json()) as { content_uri: string };
  await matrixFetch(HOMESERVER, `/profile/${encodeURIComponent(user.userId)}/avatar_url`, {
    method: 'PUT',
    accessToken: user.accessToken,
    body: JSON.stringify({ avatar_url: avatarUrl }),
  });
  await loginWithPassword(page, { homeserver: HOMESERVER, ...user });
  const bucket = avatarCacheName(user.userId);
  await expect
    .poll(async () => (await keptAvatars(page, bucket)) ?? 0, { timeout: 30_000 })
    .toBeGreaterThan(0);
  return bucket;
};

/**
 * How many avatars the page's origin keeps; -1 once the cache is gone, and undefined while the
 * page navigates (the app reloads as the account leaves), so a poll asks again.
 */
const keptAvatars = (page: Page, bucket: string): Promise<number | undefined> =>
  page
    .evaluate(async (name) => {
      if (!(await caches.has(name))) return -1;
      return (await (await caches.open(name)).keys()).length;
    }, bucket)
    .catch((error: unknown) => {
      if (/context was destroyed|navigat/i.test(String(error))) return undefined;
      throw error;
    });

/** The access token of the device this page signed in. */
const pageAccessToken = (page: Page): Promise<string> =>
  page.evaluate(() => {
    const store = JSON.parse(localStorage.getItem('mindroom_multi_account_store') ?? '{}') as {
      activeSessionId?: string;
      sessions?: { sessionId: string; accessToken: string }[];
    };
    const active = store.sessions?.find((item) => item.sessionId === store.activeSessionId);
    if (!active) throw new Error('no active session');
    return active.accessToken;
  });

/**
 * Logs the page's device out on the homeserver, outside the app: the next request the app makes
 * is refused, it removes the account and lands on the login page, and the kept avatars are gone.
 */
const endDeviceOnServer = async (page: Page, bucket: string) => {
  await matrixFetch(HOMESERVER, '/logout', {
    method: 'POST',
    accessToken: await pageAccessToken(page),
    body: '{}',
  });
  await expect(page).toHaveURL(/\/login\b/, { timeout: 60_000 });
  await expect.poll(() => keptAvatars(page, bucket)).toBe(-1);
};

test('the homeserver ending the device deletes the kept avatars', async ({ page }) => {
  const bucket = await signInWithKeptAvatar(page, 'server');

  await endDeviceOnServer(page, bucket);
});

test('deactivating the account deletes the kept avatars', async ({ page }) => {
  const bucket = await signInWithKeptAvatar(page, 'deactivate');

  await deactivateActiveAccount(page, PASSWORD);

  await expect(page).toHaveURL(/\/login\b/, { timeout: 60_000 });
  await expect.poll(() => keptAvatars(page, bucket)).toBe(-1);
});

test('an avatar kept after the last account left is deleted at the next start', async ({
  page,
}) => {
  const bucket = await signInWithKeptAvatar(page, 'late');
  await endDeviceOnServer(page, bucket);

  // A download that was still under way when the account left writes its avatar afterwards.
  await page.evaluate(
    async ({ name, url }) => {
      await (await caches.open(name)).put(url, new Response('late', { status: 200 }));
    },
    {
      name: bucket,
      url: `${HOMESERVER}/_matrix/client/v1/media/thumbnail/late/avatar?width=48&height=48`,
    }
  );
  expect(await keptAvatars(page, bucket)).toBe(1);

  await page.reload();
  await expect.poll(() => keptAvatars(page, bucket)).toBe(-1);
});
