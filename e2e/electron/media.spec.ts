import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { activeAccountButton, loginWithPassword, openAccountMenu } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { DISPOSABLE_HOMESERVER } from '../helpers/disposableAccounts';
import { assertNoUnexpectedViolations, launchDesktop } from '../helpers/electronApp';
import { loginToMatrix, matrixFetch } from '../helpers/matrix';

const SESSION_STORE_KEY = 'mindroom_multi_account_store';
const PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
);
const APP_ORIGIN = 'capacitor://localhost';
const TINY_WEBM = Buffer.from(
  'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAALeEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHWTbuMU6uEElTDZ1OsggEyTbuMU6uEHFO7a1OsggLI7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsCrXsYMPQkBNgIxMYXZmNjMuMS4xMDJXQYxMYXZmNjMuMS4xMDJEiYhAj0AAAAAAABZUrmvXrgEAAAAAAABO14EBc8WIQfRNr6Mm7NacgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4QF9eEA4JCwgSC6gSCagQJVsIRVuYEBVe6BAOwBAAAAAAAAAgAAElTDZ/pzc59jwIBnyJlFo4dFTkNPREVSRIeMTGF2ZjYzLjEuMTAyc3PVY8CLY8WIQfRNr6Mm7NZnyKBFo4dFTkNPREVSRIeTTGF2YzYzLjEuMTAyIGxpYnZweGfIoUWjiERVUkFUSU9ORIeTMDA6MDA6MDEuMDAwMDAwMDAwAB9DtnVBEeeBAKO9gQAAgNACAJ0BKiAAIAAARwiFhYiFhIgCAgJ1qgP4AgghCD0A/v9NEv/8WFfxYV/FhX/xYV/8/M7txfzmAKOVgQBkALEBAAEQEAAYABhYL/QACHAAo5WBAMgAsQEAARAQABgAGFgv9AAIcACjlYEBLACxAQABEBAAGAAYWC/0AAhwAKOVgQGQALEBAAEQEAAYABhYL/QACHAAo5WBAfQAsQEAARAQABgAGFgv9AAIcACjlYECWACxAQABEBAAGAAYWC/0AAhwAKOVgQK8ALEBAAEQEBRgAGFgv9AAIcAAo5WBAyAAsQEAARAQABgAGFgv9AAIcACjlYEDhACxAQABEBAAGAAYWC/0AAhwABxTu2uRu4+zgQC3iveBAfGCAbHwgQM=',
  'base64'
);

const listen = async (handler: http.RequestListener) => {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};

// Recording at the server sees requests even before Playwright attaches to the relaunched app.
const observeAvatarRequests = async (homeserver: string, avatarPath: string) => {
  const requests: { url: string; method: string | undefined; authorization: string | undefined }[] =
    [];
  const proxy = await listen((req, res) => {
    const path = req.url ?? '/';
    // Do not let discovery bypass the recorder by returning the upstream server's port.
    if (path === '/.well-known/matrix/client') {
      res.writeHead(404, { 'Access-Control-Allow-Origin': '*' }).end();
      return;
    }
    if (path.split('?')[0]?.endsWith(`/thumbnail/${avatarPath}`)) {
      requests.push({ url: path, method: req.method, authorization: req.headers.authorization });
    }
    const target = new URL(path, homeserver);
    const transport = target.protocol === 'https:' ? https : http;
    const forwarded = transport.request(
      target,
      { method: req.method, headers: { ...req.headers, host: target.host } },
      (upstream) => {
        res.writeHead(upstream.statusCode ?? 502, upstream.headers);
        upstream.pipe(res);
      }
    );
    forwarded.on('error', () => res.destroy());
    res.on('close', () => forwarded.destroy());
    req.pipe(forwarded);
  });
  return { ...proxy, requests };
};

const expectLoadedAvatar = async (avatar: Locator) => {
  await expect(avatar).toBeVisible();
  await expect
    .poll(() => avatar.evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBeGreaterThan(0);
};

const hasCachedThumbnail = (page: Page, userId: string, avatarPath: string) =>
  page.evaluate(
    async ({ name, path }) => {
      if (!(await caches.has(name))) return false;
      const cache = await caches.open(name);
      return (await cache.keys()).some(({ url }) => new URL(url).pathname.endsWith(path));
    },
    { name: `mindroom-avatars-v2:${encodeURIComponent(userId)}`, path: `/thumbnail/${avatarPath}` }
  );

test.afterEach(assertNoUnexpectedViolations);

test('exposes no synchronous media IPC and isolates the HTTP cache from opaque frames', async () => {
  let requests = 0;
  const server = await listen((_req, res) => {
    requests += 1;
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (requests === 1) {
      res.writeHead(200, { 'Cache-Control': 'private, max-age=3600, immutable' });
      res.end('main frame only');
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  try {
    const desktop = await launchDesktop();
    try {
      const { app, page } = desktop;
      expect(await page.evaluate(() => Object.keys(window.mindroomDesktop!))).not.toContain(
        'setMediaSession'
      );
      expect(
        await app.evaluate(({ ipcMain }) => ipcMain.listenerCount('desktop:set-media-session'))
      ).toBe(0);
      const read = async (url: string) => {
        const response = await fetch(url, { cache: 'force-cache' });
        return { status: response.status, text: await response.text() };
      };
      const url = `${server.url}/_matrix/client/v1/media/download/test/cacheable`;
      const expected = { status: 200, text: 'main frame only' };
      expect(await page.evaluate(read, url)).toEqual(expected);
      expect(await page.evaluate(read, url)).toEqual(expected);
      expect(requests).toBe(1);

      await page.evaluate(() => {
        const frame = document.createElement('iframe');
        frame.sandbox.value = 'allow-scripts';
        frame.srcdoc = '<title>Opaque sandbox</title>';
        document.body.append(frame);
      });
      const sandbox = page.frameLocator('iframe[sandbox="allow-scripts"]').locator('html');
      expect(await sandbox.evaluate(() => window.origin)).toBe('null');
      expect(
        await sandbox.evaluate(
          (_, source) =>
            fetch(source, { cache: 'force-cache' }).then(async (response) => ({
              status: response.status,
              text: await response.text(),
            })),
          url
        )
      ).toEqual({ status: 404, text: '' });
      expect(requests).toBe(2);
    } finally {
      await desktop.close();
    }
  } finally {
    await server.close();
  }
});

test('strips Authorization on a same-origin redirect out of the homeserver path', async () => {
  const source = '/matrix/_matrix/client/v1/media/download/test/image';
  const destination = '/cdn/image';
  const hops: (string | undefined)[] = [];
  const server = await listen((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization');
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }
    if (req.url === source || req.url === destination) hops.push(req.headers.authorization);
    if (req.url === source) res.writeHead(302, { Location: destination }).end();
    else res.end('image');
  });
  try {
    const desktop = await launchDesktop();
    try {
      const body = await desktop.page.evaluate(async (url) => {
        const response = await fetch(url, {
          headers: { Authorization: 'Bearer test-media' },
          cache: 'no-store',
        });
        return response.text();
      }, `${server.url}${source}`);
      expect(body).toBe('image');
      expect(hops).toEqual(['Bearer test-media', undefined]);
    } finally {
      await desktop.close();
    }
  } finally {
    await server.close();
  }
});

test('@homeserver renders authenticated image and avatar, plays video, and copies without token', async () => {
  test.setTimeout(90_000); // Two sign-ins and a fresh desktop process.
  const homeserver = process.env.E2E_HOMESERVER_URL ?? DISPOSABLE_HOMESERVER;
  const suffix = `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const password = `Pass_${crypto.randomBytes(8).toString('hex')}`;
  const displayName = `Media User ${suffix}`;
  const secondDisplayName = `Second Media User ${suffix}`;
  const register = async (username: string) => {
    const reg = await fetch(`${homeserver}/_matrix/client/v3/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username,
        password,
        auth: { type: 'm.login.dummy' },
        inhibit_login: true,
      }),
    });
    expect(reg.ok, `registering ${username} on ${homeserver} (${reg.status})`).toBe(true);
    return { ...(await loginToMatrix(homeserver, username, password)), username };
  };
  const alice = await register(`desktop_media_${suffix}`);
  const bob = await register(`desktop_second_${suffix}`);

  const upload = async (bytes: Buffer, contentType: string, filename: string): Promise<string> => {
    const res = await fetch(
      `${homeserver}/_matrix/media/v3/upload?filename=${encodeURIComponent(filename)}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${alice.accessToken}`,
          'Content-Type': contentType,
        },
        body: new Uint8Array(bytes),
      }
    );
    expect(res.ok, `uploading ${filename} (${res.status})`).toBe(true);
    const data = (await res.json()) as { content_uri?: string };
    expect(data.content_uri).toMatch(/^mxc:\/\//);
    return data.content_uri!;
  };

  const imageUri = await upload(PIXEL_PNG, 'image/png', 'media-auth-picture.png');
  // Its own upload, so a request for the timeline image is not the avatar's.
  const avatarUri = await upload(PIXEL_PNG, 'image/png', 'media-auth-avatar.png');
  expect(avatarUri).not.toBe(imageUri);
  const videoUri = await upload(TINY_WEBM, 'video/webm', 'media-auth-clip.webm');
  const emojiUri = await upload(
    Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="14" fill="purple"/></svg>'
    ),
    'image/svg+xml',
    'emoji.svg'
  );

  const diagram = await upload(
    Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900"><rect width="1600" height="900" fill="teal"/></svg>'
    ),
    'image/svg+xml',
    'diagram.svg'
  );

  const profilePath = `/profile/${encodeURIComponent(alice.userId)}`;
  await matrixFetch(homeserver, `${profilePath}/displayname`, {
    method: 'PUT',
    accessToken: alice.accessToken,
    body: JSON.stringify({ displayname: displayName }),
  });
  await matrixFetch(homeserver, `${profilePath}/avatar_url`, {
    method: 'PUT',
    accessToken: alice.accessToken,
    body: JSON.stringify({ avatar_url: avatarUri }),
  });
  await matrixFetch(homeserver, `/profile/${encodeURIComponent(bob.userId)}/displayname`, {
    method: 'PUT',
    accessToken: bob.accessToken,
    body: JSON.stringify({ displayname: secondDisplayName }),
  });

  const roomName = `Desktop Media ${suffix}`;
  const roomId = await createRoom(homeserver, alice.accessToken, {
    name: roomName,
    encrypted: false,
    invite: [bob.userId],
  });
  const roomPath = `/rooms/${encodeURIComponent(roomId)}`;
  await matrixFetch(homeserver, `/join/${encodeURIComponent(roomId)}`, {
    method: 'POST',
    accessToken: bob.accessToken,
    body: '{}',
  });

  const sendEvent = (type: string, txn: string, content: Record<string, unknown>) =>
    matrixFetch<{ event_id: string }>(
      homeserver,
      `${roomPath}/send/${type}/${encodeURIComponent(txn)}`,
      {
        method: 'PUT',
        accessToken: alice.accessToken,
        body: JSON.stringify(content),
      }
    );

  const { event_id: pictureEventId } = await sendEvent('m.room.message', `img_${suffix}`, {
    msgtype: 'm.image',
    body: 'media-auth-picture.png',
    url: imageUri,
    info: { mimetype: 'image/png', w: 1, h: 1, size: PIXEL_PNG.length },
  });
  await sendEvent('m.reaction', `reaction_${suffix}`, {
    'm.relates_to': { rel_type: 'm.annotation', event_id: pictureEventId, key: emojiUri },
  });
  await sendEvent('m.room.message', `vid_${suffix}`, {
    msgtype: 'm.video',
    body: 'media-auth-clip.webm',
    url: videoUri,
    info: { mimetype: 'video/webm', w: 32, h: 32, duration: 1000, size: TINY_WEBM.length },
  });

  const diagramAlt = 'Wide inline diagram';
  await sendEvent('m.room.message', `diagram_${suffix}`, {
    msgtype: 'm.text',
    body: diagramAlt,
    format: 'org.matrix.custom.html',
    formatted_body: `<img src="${diagram}" alt="${diagramAlt}" width="1600" height="900">`,
  });

  const avatarPath = avatarUri.replace('mxc://', '');
  const openRoom = (page: Page) => page.getByRole('link', { name: roomName }).first().click();
  // The sender avatar uses CacheStorage; the account rail stores a separate profile data URL.
  const senderAvatar = (page: Page) =>
    page.getByTestId('room-virtual-inner').getByAltText(displayName, { exact: true }).first();
  const proxy = await observeAvatarRequests(homeserver, avatarPath);
  const login = async (page: Page, username: string, addAccount = false) => {
    const setup = page.getByRole('dialog').filter({ hasText: 'Set up your recovery password' });
    await page.addLocatorHandler(setup, () =>
      setup.getByRole('button', { name: 'Not now' }).click()
    );
    await loginWithPassword(page, {
      homeserver: proxy.url,
      username,
      password,
      baseUrl: APP_ORIGIN,
      addAccount,
    });
  };
  const userData = test.info().outputPath('profile');
  fs.mkdirSync(userData, { recursive: true });
  let desktop: Awaited<ReturnType<typeof launchDesktop>> | undefined;
  try {
    desktop = await launchDesktop({ userData });
    const { app, page } = desktop;
    const mediaRequests: string[] = [];
    page.on('request', (request) => {
      if (/\/_matrix\/(?:client\/v1\/)?media\//.test(request.url()))
        mediaRequests.push(request.url());
    });
    await login(page, alice.username);

    // Hold the real inline image fetch open so Chromium lays out its actual placeholder.
    let releaseDiagram!: () => void;
    const diagramReady = new Promise<void>((resolve) => {
      releaseDiagram = resolve;
    });
    const diagramPath = `/download/${diagram.replace('mxc://', '')}`;
    await page.route(
      (url) => url.pathname.endsWith(diagramPath),
      async (route) => {
        await diagramReady;
        await route.continue();
      }
    );
    const timeline = page.getByTestId('room-virtual-inner');
    const diagramHost = timeline.getByRole('button', { name: diagramAlt, exact: true });
    const setColumnWidth = (width: number) =>
      diagramHost.evaluate((el, columnWidth) => {
        Object.assign(el.style, { width: `${columnWidth}px`, maxWidth: 'none' });
      }, width);
    const measure = (el: HTMLElement) => {
      const { width, height } = el.getBoundingClientRect();
      return [width, height];
    };
    try {
      // Open through the sidebar without reloading after sign-in.
      await openRoom(page);
      const placeholder = diagramHost.locator('span[aria-hidden="true"]');
      await setColumnWidth(400);
      expect(await placeholder.evaluate(measure)).toEqual([400, 225]);
      await setColumnWidth(700);
      // At 700 px the natural ratio is taller than the actual InlineImage class's 24rem cap.
      const maxHeight = await placeholder.evaluate((el) =>
        parseFloat(getComputedStyle(el).maxHeight)
      );
      expect(maxHeight).toBeLessThan((700 * 900) / 1600);
      expect(await placeholder.evaluate(measure)).toEqual([700, maxHeight]);
      await setColumnWidth(400);
    } finally {
      releaseDiagram();
    }
    const diagramImage = diagramHost.getByAltText(diagramAlt, { exact: true });
    await expectLoadedAvatar(diagramImage);
    expect(await diagramImage.evaluate(measure)).toEqual([400, 225]);

    // The timeline image renders from a blob fetched from the authenticated endpoint.
    const image = timeline.locator('img[alt="media-auth-picture.png"]').first();
    await expect(image).toBeVisible({ timeout: 20_000 });
    await expect
      .poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth))
      .toBeGreaterThan(0);
    const imageSrc = await image.evaluate((el: HTMLImageElement) => el.currentSrc);
    expect(imageSrc).toMatch(/^blob:/);
    const imagePath = imageUri.replace('mxc://', '');
    expect(
      mediaRequests.filter((url) =>
        new RegExp(`/_matrix/client/v1/media/(?:thumbnail|download)/${imagePath}(?:[/?]|$)`).test(
          url
        )
      ).length
    ).toBeGreaterThan(0);
    expect(mediaRequests.filter((url) => !url.includes('/_matrix/client/v1/media/'))).toEqual([]);
    expect(mediaRequests.filter((url) => url.includes('access_token'))).toEqual([]);
    expect(imageSrc).not.toContain('access_token');
    expect(imageSrc).not.toContain(alice.accessToken);

    const avatar = senderAvatar(page);
    await expectLoadedAvatar(avatar);
    const avatarSrc = await avatar.evaluate((el: HTMLImageElement) => el.currentSrc);
    expect(avatarSrc).toMatch(/^blob:/);
    expect(avatarSrc).not.toContain('access_token');
    expect(avatarSrc).not.toContain(alice.accessToken);

    // Custom reactions use the original download, not the homeserver's thumbnailer.
    const reaction = timeline.getByAltText(emojiUri, { exact: true });
    await expectLoadedAvatar(reaction);
    await expect(reaction).toHaveAttribute('src', /^blob:/);
    expect(
      await reaction.evaluate(async (img: HTMLImageElement) =>
        (await fetch(img.currentSrc)).headers.get('content-type')
      )
    ).toBe('image/png');

    // 3. Video loads and plays (currentTime > 0).
    const video = timeline.locator('video').first();
    const watchButton = timeline.getByRole('button', { name: 'Watch' }).first();
    await expect(video.or(watchButton)).toBeVisible({ timeout: 20_000 });
    if (await watchButton.isVisible()) await watchButton.click();
    await expect(video).toBeVisible({ timeout: 15_000 });
    await video.evaluate(async (el: HTMLVideoElement) => {
      el.muted = true;
      el.loop = true;
      try {
        await el.play();
      } catch {
        // Headless environments may block play(); polled below.
      }
    });
    await expect
      .poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime > 0), {
        timeout: 15_000,
      })
      .toBe(true);

    // 4. Copying a selection across the image puts neither access_token nor the session token on the clipboard.
    const desktopAccessToken = await page.evaluate((key) => {
      const raw = window.localStorage.getItem(key);
      if (!raw) return '';
      const parsed = JSON.parse(raw) as {
        activeSessionId?: string;
        sessions?: Array<{ sessionId?: string; accessToken?: string }>;
      };
      return (
        parsed.sessions?.find((s) => s.sessionId === parsed.activeSessionId)?.accessToken ?? ''
      );
    }, SESSION_STORE_KEY);
    expect(desktopAccessToken.length).toBeGreaterThan(0);

    await app.evaluate(({ clipboard }) => clipboard.clear());
    await image.evaluate((img: HTMLImageElement) => {
      const container =
        img.closest('[data-event-id]') ?? img.closest('article') ?? img.parentElement ?? img;
      const range = document.createRange();
      range.selectNodeContents(container);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      document.execCommand('copy');
    });
    const clip = await app.evaluate(async ({ clipboard }) => {
      let html = '';
      for (const item of await clipboard.read()) {
        if (item.types.includes('text/html')) {
          html += await (await item.getType('text/html')).text();
        }
      }
      return { html, text: await clipboard.readText() };
    });
    // The copy took the image element along, so the checks below look at its URL.
    expect(clip.html).toMatch(/<img\b[^>]*\bsrc="[^"]+"/);
    expect(clip.html).toContain('media-auth-picture.png');
    const copied = `${clip.html}\n${clip.text}`;
    expect(copied).not.toContain('access_token');
    expect(copied).not.toContain(desktopAccessToken);
    expect(copied).not.toContain(alice.accessToken);

    expect(desktop.violations).toEqual([]);
    const avatarGets = () => proxy.requests.filter(({ method }) => method === 'GET');
    expect(avatarGets().length).toBeGreaterThan(0);
    expect(
      avatarGets().every(
        ({ url, authorization }) =>
          url.startsWith('/_matrix/client/v1/media/thumbnail/') &&
          !url.includes('access_token') &&
          authorization === `Bearer ${desktopAccessToken}`
      )
    ).toBe(true);
    await expect(activeAccountButton(page).locator('img')).toHaveAttribute('src', /^data:/);
    await expect.poll(() => hasCachedThumbnail(page, alice.userId, avatarPath)).toBe(true);
    await desktop.close();
    desktop = undefined;

    proxy.requests.length = 0;
    desktop = await launchDesktop({ userData });
    const relaunched = desktop.page;
    await openRoom(relaunched);
    await expectLoadedAvatar(senderAvatar(relaunched));
    expect(proxy.requests).toHaveLength(0);
    expect(await hasCachedThumbnail(relaunched, bob.userId, avatarPath)).toBe(false);

    await login(relaunched, bob.username, true);
    await expect(activeAccountButton(relaunched)).toHaveAccessibleName(
      `Open account menu for ${secondDisplayName}`
    );
    await openRoom(relaunched);
    await expectLoadedAvatar(senderAvatar(relaunched));
    // A's exact thumbnail is on disk, but B had to ask the server and fill a different bucket.
    expect(avatarGets().length).toBeGreaterThan(0);
    expect(
      avatarGets().every(
        ({ authorization }) =>
          authorization?.startsWith('Bearer ') && authorization !== `Bearer ${desktopAccessToken}`
      )
    ).toBe(true);
    await expect.poll(() => hasCachedThumbnail(relaunched, bob.userId, avatarPath)).toBe(true);

    await openAccountMenu(relaunched);
    const beforeSwitch = performance.now();
    await relaunched
      .getByRole('menuitem', { name: `Switch to account ${displayName} (${alice.userId})` })
      .click();
    await expect(activeAccountButton(relaunched)).toHaveAccessibleName(
      `Open account menu for ${displayName}`
    );
    await expectLoadedAvatar(senderAvatar(relaunched));
    expect(
      performance.now() - beforeSwitch,
      'switch back with the cached avatar, in ms'
    ).toBeLessThan(5_000);
  } finally {
    try {
      await desktop?.close();
    } finally {
      await proxy.close();
      fs.rmSync(userData, { recursive: true, force: true });
    }
  }
});
