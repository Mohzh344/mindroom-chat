import { expect, test, type Page } from '@playwright/test';

test.use({ locale: 'en-US', timezoneId: 'UTC' });

const fixture = '/e2e/fixtures/url-preview-rich.html';
const mxc = (id: string) => `mxc://media.example/${id}`;
const post = {
  'io.mindroom.preview': {
    version: 1,
    kind: 'post',
    platform: 'x',
    text: 'We followed the creek after the first rain. Two views from the footbridge, where the current wraps around the ridge.',
    author: {
      name: 'Sample Naturalist',
      handle: '@sample.test',
      avatar: mxc('avatar'),
      verified: true,
    },
    created_at: '2026-06-01T14:00:00+02:00',
    media: [
      { kind: 'image', url: mxc('bend'), alt: 'Creek bend' },
      { kind: 'image', url: mxc('ridge'), alt: 'Ridge at dawn' },
    ],
    quote: {
      author: { name: 'Sample Scout', handle: 'scout.test' },
      url: 'https://social.example/notes/1',
      text: 'The footbridge trail is open again. Follow the blue markers past the old mill.',
      media_thumbnail: mxc('ridge'),
    },
  },
};
const film = {
  'og:title': 'Where the creek meets the ridge',
  'og:site_name': 'YouTube · Sample Field Club',
  'og:description': 'A short walk from the footbridge to the old mill after a rainstorm.',
  'og:image': mxc('ridge'),
};
const article = {
  'og:title': 'A pocket guide to the reserve',
  'og:site_name': 'Sample Journal',
  'og:image': mxc('bend'),
  'og:image:width': 960,
  'og:image:height': 420,
  'og:description': 'A map of the footpath and notes on the local wildlife.',
};
const status = { 'og:title': 'Trail status', 'og:description': 'North loop is clear.' };
const bareUrl = 'https://bare.example/';
const bare = { 'og:title': 'Bare page' };

async function mockHomeserver(page: Page) {
  const previews: string[] = [];
  await page.route('**/_matrix/client/versions', (route) =>
    route.fulfill({ json: { versions: ['v1.11'] } })
  );
  await page.route('**/_matrix/**/preview_url?*', async (route) => {
    const url = new URL(route.request().url()).searchParams.get('url') ?? '';
    previews.push(url);
    const json = url.includes('youtu.be') ? film : url.includes('x.com') ? post : article;
    await route.fulfill({
      json: url === bareUrl ? bare : url === 'https://status.example/' ? status : json,
    });
  });
  await page.route('**/_matrix/**/media/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/preview_url')) {
      await route.fallback();
      return;
    }
    const warm = path.endsWith('/ridge');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540" viewBox="0 0 960 540">
      <rect width="960" height="540" fill="${warm ? '#cad9eb' : '#a9dfd0'}"/>
      <circle cx="680" cy="185" r="93" fill="${warm ? '#ffcf70' : '#f4f0bf'}"/>
      <path d="M0 390 220 170 395 350 522 235 850 420 960 350V540H0Z" fill="${warm ? '#8d536c' : '#307a79'}"/>
      <path d="M0 460 210 395 460 474 760 340 960 473V540H0Z" fill="${warm ? '#473f68' : '#22465a'}"/>
    </svg>`;
    await route.fulfill({ body: svg, contentType: 'image/svg+xml' });
  });
  return previews;
}

for (const [theme, width] of [
  ['dark', 1080],
  ['light', 1080],
  ['light', 390],
] as const) {
  test(`${theme} theme, ${width}px: lays out rich previews and plays or zooms only when clicked`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await mockHomeserver(page);
    const embeds: string[] = [];
    // The request is intercepted, so nothing contacts YouTube in this test.
    await page.route('https://www.youtube-nocookie.com/**', async (route) => {
      embeds.push(route.request().url());
      await route.fulfill({ contentType: 'text/html', body: '<p>Sample player</p>' });
    });
    await page.goto(`${fixture}?theme=${theme}`);
    const social = page.getByRole('region', { name: 'Field notes from the reserve' });
    const player = page.getByRole('region', { name: 'A closer look at the stream' });
    const zoom = social.getByRole('button', { name: 'Creek bend' });
    const photo = zoom.getByRole('img');
    await expect(photo).toBeVisible();
    await expect.poll(() => photo.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(960);
    expect((await photo.boundingBox())?.height).toBeGreaterThan(100);
    await expect(
      social.getByRole('link', { name: /The footbridge trail is open again/ })
    ).toContainText('social.example');
    await expect(social.locator('time')).toHaveAttribute('datetime', '2026-06-01T12:00:00.000Z');
    await expect(social.locator('time')).toHaveText('Jun 1, 2026');
    await expect(social.getByText('x.com', { exact: true })).toBeVisible();
    await expect(player.getByText('youtu.be', { exact: true })).toBeVisible();
    await expect(player.getByRole('link', { name: film['og:title'] })).toBeVisible();
    await expect(
      page.getByRole('region', { name: 'The printed guide' }).getByRole('img')
    ).toHaveAttribute('src', /\/thumbnail\/.*width=800&height=600/);
    await expect(page.locator('iframe')).toHaveCount(0);
    expect(embeds).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    const multi = page.getByRole('region', { name: 'Two ways to explore the reserve' });
    await expect(multi.getByRole('button', { name: 'Ridge at dawn' })).toHaveCount(0);
    await expect(multi.getByText('x.com', { exact: true })).toBeVisible();
    if (process.env.URL_PREVIEW_SHOTS) {
      await page.screenshot({
        path: `${process.env.URL_PREVIEW_SHOTS}/${theme}-${width}.png`,
        fullPage: true,
      });
    }

    await zoom.click();
    const dialog = page.getByRole('dialog', { name: 'Creek bend' });
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    expect(embeds).toEqual([]);

    const play = player.getByRole('button', { name: 'Play video' });
    await expect(play.locator('svg > *')).toHaveCount(1);
    await expect(play.locator('svg > path')).toHaveCount(1);
    const playBox = await play.boundingBox();
    expect(playBox?.width).toBeCloseTo(playBox?.height ?? 0, 0);
    await play.press('Enter');
    const src = 'https://www.youtube-nocookie.com/embed/ExAmplE_0-1?autoplay=1&rel=0&start=90';
    const frame = player.locator('iframe');
    await expect(frame).toHaveAttribute('src', src);
    await expect(frame).toBeFocused();
    await expect.poll(() => embeds).toEqual([src]);
    await expect(player.frameLocator('iframe').getByText('Sample player')).toBeVisible();
  });
}

test('sizes useful cards, omits title-only previews, and skips requests for code', async ({
  page,
}) => {
  const previews = await mockHomeserver(page);
  const bareResponse = page.waitForResponse((response) => {
    const requestUrl = new URL(response.url());
    return (
      requestUrl.pathname.endsWith('/preview_url') && requestUrl.searchParams.get('url') === bareUrl
    );
  });
  await page.goto(fixture);
  expect(await (await bareResponse).json()).toEqual(bare);

  const updates = page.getByRole('region', { name: 'Trail updates' });
  const title = updates.getByRole('link', { name: status['og:title'] });
  await expect(title).toBeVisible();
  await expect(updates.getByText(status['og:description'])).toBeVisible();
  expect((await title.locator('../..').boundingBox())?.height).toBeLessThan(80);

  const row = page.getByRole('region', { name: 'Two ways to explore the reserve' });
  for (const name of ['Creek bend', article['og:title']]) {
    const thumb = row.getByRole('button', { name });
    await expect(thumb).toBeVisible();
    expect((await thumb.locator('../..').boundingBox())?.height).toBeGreaterThanOrEqual(96);
  }

  const reference = page.getByRole('region', { name: 'Reference page' });
  await expect(reference.getByRole('link', { name: bareUrl, exact: true })).toBeVisible();
  await expect(reference.getByRole('link')).toHaveCount(1);
  await expect(reference.getByText(bare['og:title'])).toHaveCount(0);
  expect(previews).toContain(bareUrl);

  const examples = page.getByRole('region', { name: 'Example URLs' });
  const toolbar = page.getByRole('region', { name: 'Inline code from the toolbar' });
  const hidden = [
    'https://hidden-inline.example/',
    'https://hidden-fenced.example/',
    'https://hidden-toolbar.example/',
  ];
  await expect(examples.locator('code').or(toolbar.locator('code'))).toHaveText(hidden);
  expect(previews.filter((url) => hidden.some((example) => url.startsWith(example)))).toEqual([]);
});

test('a folded text body leaves the preview fully visible and playable', async ({ page }) => {
  await mockHomeserver(page);
  await page.route('https://www.youtube-nocookie.com/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<p>Sample player</p>' })
  );
  await page.goto(`${fixture}?folded`);
  const row = page.getByRole('region', { name: 'A closer look at the stream' });
  await expect(row.getByRole('button', { name: 'Show full message' })).toHaveAttribute(
    'aria-expanded',
    'false'
  );
  await row.getByRole('button', { name: 'Play video' }).click();
  await expect(row.frameLocator('iframe').getByText('Sample player')).toBeVisible();
  await expect(row.getByRole('button', { name: 'Show full message' })).toHaveAttribute(
    'aria-expanded',
    'false'
  );
});

test('social metadata uses full body-text priority in Catppuccin Latte', async ({ page }) => {
  await mockHomeserver(page);
  await page.goto(`${fixture}?theme=catppuccinLatte`);
  await expect(page.locator('html')).toHaveClass('catppuccinLatte-theme');
  const social = page.getByRole('region', { name: 'Field notes from the reserve' });
  const body = social.getByText(post['io.mindroom.preview'].text, { exact: true });
  const opacity = await body.evaluate((el) => getComputedStyle(el).opacity);
  const quote = social.getByRole('link', { name: /The footbridge trail is open again/ });
  for (const label of [
    social.locator('time').locator('..'),
    social.getByText('x.com', { exact: true }).locator('..'),
    quote.getByText(post['io.mindroom.preview'].quote.text, { exact: true }),
    quote.getByText('social.example', { exact: true }).locator('..'),
  ]) {
    await expect(label).toHaveCSS('opacity', opacity);
  }
});

test('does not send preview_url requests for links in an encrypted room with previews off', async ({
  page,
}) => {
  const previews = await mockHomeserver(page);
  await page.goto(`${fixture}?encrypted`);
  await expect(
    page
      .getByRole('link', { name: 'https://x.com/fixture-naturalist/status/123', exact: true })
      .first()
  ).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open post' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Play video' })).toHaveCount(0);
  expect(previews).toEqual([]);
});
