// @vitest-environment jsdom
import { act, createElement, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Capacitor } from '@capacitor/core';
import { createClient, type MatrixClient } from 'matrix-js-sdk';
import type { JSDOM } from 'jsdom';
import { UrlPreviewCard } from './UrlPreviewCard';
import { clearUrlPreviewCache } from './urlPreviewCache';
import { ImageOverlay } from '../content/ImageOverlay';
import { Rich, Clamp } from './UrlPreview.css';
import { Grid, Media, PlayButton, Square, TallTile } from './UrlPreviewCard.css';
import type { downloadCachedAttachment } from '../../event-store/cache/attachmentRepository';
import type { FetchedAvatar } from '../../avatars/avatarMedia';

declare const jsdom: JSDOM;

const {
  mx,
  download,
  overlay,
  avatarNeedsFetch,
  fetchAvatar,
  peekFetchedAvatar,
  createUrl,
  revokeUrl,
} = vi.hoisted(() => ({
  mx: {
    getUrlPreview: vi.fn(),
    getHomeserverUrl: () => 'https://media.example',
    mxcUrlToHttp: vi.fn<MatrixClient['mxcUrlToHttp']>(),
  },
  download: vi.fn<typeof downloadCachedAttachment>(),
  overlay: vi.fn<(_props: ComponentProps<typeof ImageOverlay>) => unknown>(),
  avatarNeedsFetch: vi.fn<(_mx: unknown, src: string) => boolean>(() => false),
  fetchAvatar: vi.fn<(_mx: unknown, src: string) => Promise<FetchedAvatar | undefined>>(),
  peekFetchedAvatar: vi.fn<(_mx: unknown, src: string) => FetchedAvatar | undefined>(),
  createUrl: vi.fn(() => 'blob:preview-video'),
  revokeUrl: vi.fn(),
}));

vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => mx }));
vi.mock('../../matrix/hooks/useMediaAuthentication', () => ({
  useMediaAuthentication: () => true,
}));
vi.mock('../../event-store/cache/attachmentRepository', () => ({
  downloadCachedAttachment: download,
}));
vi.mock('../content/ImageOverlay', () => ({ ImageOverlay: overlay }));
vi.mock('../../avatars/avatarMedia', () => ({
  avatarNeedsFetch,
  canFetchAvatar: () => false,
  fetchAvatar,
  peekFetchedAvatar,
}));

const sdk = createClient({ baseUrl: mx.getHomeserverUrl() });
const originalSvg = new Blob(['<svg xmlns="http://www.w3.org/2000/svg"/>'], {
  type: 'image/svg+xml',
});
const article = 'https://journal.example/guide';
const film = 'https://youtu.be/ExAmplE_0-1?t=1m30s';
const mxc = (id: string) => `mxc://media.example/${id}`;
const post = {
  version: 1,
  kind: 'post',
  platform: 'x',
  author: {
    name: 'Sample Naturalist',
    handle: 'sample.test',
    avatar: mxc('avatar'),
    verified: true,
  },
  created_at: '2026-06-01T14:00:00+02:00',
  text: 'Field notes\nFrom a small reserve.',
};
const pictures = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    kind: 'image',
    url: mxc(`photo-${i}`),
    alt: `Field photo ${i}`,
  }));
let container: HTMLDivElement;
let root: Root;

const render = async (data: unknown, url = article, compact = false) => {
  mx.getUrlPreview.mockResolvedValueOnce(data);
  await act(async () => root.render(createElement(UrlPreviewCard, { url, ts: 1, compact })));
};
// Vanilla Extract recipes return several space-separated classes.
const withClasses = (classes: string) => `.${classes.split(' ').join('.')}`;
const click = async (selector: string) => {
  const control = container.querySelector<HTMLElement>(selector);
  expect(control).not.toBeNull();
  await act(async () => control?.click());
};

beforeEach(() => {
  clearUrlPreviewCache(mx);
  jsdom.reconfigure({ url: 'https://chat.example/' });
  vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(false);
  mx.mxcUrlToHttp.mockImplementation(sdk.mxcUrlToHttp.bind(sdk));
  overlay.mockImplementation(({ src, onImageError }) =>
    createElement(
      'div',
      { 'data-overlay': true },
      src && createElement('img', { src, onError: onImageError })
    )
  );
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  vi.stubGlobal(
    'URL',
    class extends URL {
      static override createObjectURL = createUrl;
      static override revokeObjectURL = revokeUrl;
    }
  );
});
afterEach(() => {
  act(() => root.unmount());
  clearUrlPreviewCache(mx);
  container.remove();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

describe('UrlPreviewCard', () => {
  it('renders a warm preview synchronously on remount without another request', async () => {
    await render({ 'og:title': 'Field guide', 'og:description': 'Notes from the ridge.' });
    expect(container.querySelector('a')?.textContent).toBe('Field guide');
    act(() => root.unmount());
    root = createRoot(container);

    act(() => root.render(createElement(UrlPreviewCard, { url: article, ts: 1 })));

    expect(container.querySelector('a')?.textContent).toBe('Field guide');
    expect(mx.getUrlPreview).toHaveBeenCalledOnce();
  });

  it('paints nothing while loading, on failure, or for an empty preview', async () => {
    let reject!: (error: Error) => void;
    mx.getUrlPreview.mockReturnValueOnce(
      new Promise((_, fail) => {
        reject = fail;
      })
    );
    await act(async () => root.render(createElement(UrlPreviewCard, { url: article, ts: 1 })));
    expect(container.firstElementChild).toBeNull();
    expect(mx.getUrlPreview).toHaveBeenCalledWith(article, 1);
    await act(async () => reject(new Error('Preview unavailable')));
    expect(container.firstElementChild).toBeNull();
    await render({}, 'https://empty.example/');
    expect(container.firstElementChild).toBeNull();
  });

  it.each([{ 'og:title': 'Atlas' }, { 'og:title': 'Atlas', 'og:site_name': 'Journal' }])(
    'renders nothing for a title-only page (%j)',
    async (data) => {
      await render(data);
      expect(mx.getUrlPreview).toHaveBeenCalledWith(article, 1);
      expect(container.firstElementChild).toBeNull();
    }
  );

  it.each([
    ['unknown', 256, 256],
    [640, 800, 600],
  ] as const)(
    'uses a square or large banner for %s width and lazily loads the original',
    async (width, thumbnailWidth, thumbnailHeight) => {
      peekFetchedAvatar.mockImplementation((_mx, src) =>
        new URL(src).pathname.endsWith('/download/media.example/original')
          ? { objectUrl: 'blob:rasterized', downloadBlob: originalSvg }
          : undefined
      );
      await render({
        'og:title': 'Guide',
        'og:image': mxc('original'),
        'og:image:width': width,
        'og:image:height': 360,
        'og:image:alt': 'Hand-drawn map',
      });
      expect(container.firstElementChild?.matches(withClasses(Rich))).toBe(width === 640);
      const src = new URL(container.querySelector('img')!.src);
      expect(src.pathname).toContain('/thumbnail/');
      expect(src.searchParams.get('width')).toBe(String(thumbnailWidth));
      expect(src.searchParams.get('height')).toBe(String(thumbnailHeight));
      expect(mx.mxcUrlToHttp).not.toHaveBeenCalledWith(
        mxc('original'),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        true
      );
      expect(overlay).not.toHaveBeenCalled();
      await click('button');
      expect(overlay.mock.lastCall?.[0]).toMatchObject({
        src: 'blob:rasterized',
        downloadBlob: originalSvg,
        alt: 'Hand-drawn map',
      });
    }
  );

  it('can reopen and fetch the original again after a failed download', async () => {
    avatarNeedsFetch.mockImplementation((_mx, src) => src.includes('/download/'));
    fetchAvatar
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ objectUrl: 'blob:reopened' });
    await render({ 'og:image': mxc('reopen') });
    expect(fetchAvatar).not.toHaveBeenCalled();
    await click('button');
    expect(container.querySelector('[data-overlay]')).toBeNull();
    await click('button');
    expect(container.querySelector('[data-overlay] img')?.getAttribute('src')).toBe(
      'blob:reopened'
    );
    expect(fetchAvatar).toHaveBeenCalledTimes(2);
  });

  it('dismisses a full-size decode failure without disabling thumbnail zoom', async () => {
    await render({ 'og:image': mxc('decode') });
    await click('button');
    await act(async () =>
      container.querySelector('[data-overlay] img')?.dispatchEvent(new Event('error'))
    );
    expect(container.querySelector('[data-overlay]')).toBeNull();
    await click('button');
    expect(container.querySelector('[data-overlay] img')).not.toBeNull();
  });

  it.each([false, true])(
    'removes unavailable media but keeps the text (compact: %s)',
    async (compact) => {
      const wrapper = withClasses(compact ? Square : Media);
      const data = {
        'og:title': 'Guide',
        'og:image': mxc('broken'),
        'twitter:card': 'summary_large_image',
      };
      await render(data, article, compact);
      expect(container.querySelector(`${wrapper} button`)).not.toBeNull();
      await act(async () => container.querySelector('img')?.dispatchEvent(new Event('error')));
      expect(container.querySelector(wrapper)).toBeNull();
      expect(container.textContent).toContain('Guide');
      mx.mxcUrlToHttp.mockReturnValue(null);
      await render(
        { ...data, 'og:title': 'No thumbnail', 'og:image': mxc('unavailable') },
        'https://picture.example/',
        compact
      );
      expect(container.querySelector(wrapper)).toBeNull();
      expect(container.textContent).toContain('No thumbnail');
      expect(overlay).not.toHaveBeenCalled();
    }
  );

  it('reserves thumbnail space until an authenticated fetch fails', async () => {
    let finish!: (image: undefined) => void;
    avatarNeedsFetch.mockReturnValue(true);
    fetchAvatar.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    await render({ 'og:image': mxc('pending'), 'og:title': 'Guide' });
    expect(container.querySelector(withClasses(Square))).not.toBeNull();
    expect(container.querySelector('button')).toBeNull();
    await act(async () => finish(undefined));
    expect(container.querySelector(withClasses(Square))).toBeNull();
  });

  it('renders a text-only card and displays direction controls rather than obeying them', async () => {
    await render({
      'og:site_name': 'Ledger \u202eLabel',
      'og:title': 'Atlas\u202eText',
      'og:description': 'Notes\u2067 for a trip\u2069.',
      'og:url': 'https://spoof.example/',
    });
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('a')).toMatchObject({
      href: article,
      target: '_blank',
      rel: 'noreferrer noopener',
    });
    expect(container.textContent).toContain(
      'journal.example · Ledger <U+202E>LabelAtlas<U+202E>TextNotes<U+2067> for a trip<U+2069>.'
    );
    expect(container.textContent).not.toContain('spoof.example');
    expect(container.querySelector(`p${withClasses(Clamp({ lines: 4 }))}`)?.textContent).toBe(
      'Notes<U+2067> for a trip<U+2069>.'
    );
  });

  it('shows the actual host once when the publisher label already matches it', async () => {
    await render({
      'og:title': 'Atlas',
      'og:site_name': '  JOURNAL.EXAMPLE  ',
      'og:description': 'A trail map.',
    });
    expect(container.textContent).toBe('journal.exampleAtlasA trail map.');
  });

  it.each(['http', 'https'])(
    'embeds YouTube only after Play on a %s web origin',
    async (scheme) => {
      jsdom.reconfigure({ url: `${scheme}://chat.example/` });
      await render({ 'og:title': 'Sample film', 'og:image': mxc('poster') }, film);
      expect(container.querySelector('iframe')).toBeNull();
      expect(container.querySelector('button svg')?.children).toHaveLength(1);
      expect(container.querySelector('button svg')?.firstElementChild?.localName).toBe('path');
      await click('button[aria-label="Play video"]');
      const frame = container.querySelector('iframe');
      expect(frame?.src).toBe(
        'https://www.youtube-nocookie.com/embed/ExAmplE_0-1?autoplay=1&rel=0&start=90'
      );
      expect(frame?.title).toBe('Sample film');
      expect(frame?.hasAttribute('allowfullscreen')).toBe(true);
      expect(frame?.getAttribute('referrerpolicy')).toBe('strict-origin-when-cross-origin');
      expect(frame?.getAttribute('sandbox')).toBe(
        'allow-scripts allow-same-origin allow-presentation allow-popups allow-popups-to-escape-sandbox'
      );
      expect(document.activeElement).toBe(frame);
    }
  );

  it.each([
    ['capacitor://localhost/', false],
    ['https://localhost/', true],
  ] as const)(
    'links Play to the original YouTube video on %s (native: %s)',
    async (url, native) => {
      jsdom.reconfigure({ url });
      vi.mocked(Capacitor.isNativePlatform).mockReturnValue(native);
      await render({ 'og:title': 'Sample film', 'og:url': 'https://spoof.example/' }, film);
      const selector = `a${withClasses(PlayButton)}`;
      const play = container.querySelector<HTMLAnchorElement>(selector);
      expect(play).toMatchObject({ href: film, target: '_blank', rel: 'noreferrer noopener' });
      expect(play?.getAttribute('aria-label')).toBe('Open on YouTube');
      play?.addEventListener('click', (event) => event.preventDefault(), { once: true });
      await click(selector);
      expect(container.querySelector('iframe')).toBeNull();
    }
  );

  it('never embeds YouTube in compact mode', async () => {
    await render({ 'og:title': 'Sample film', 'og:image': mxc('poster') }, film, true);
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.querySelector('a[aria-label="Open on YouTube"]')).toMatchObject({
      href: film,
    });
    expect(container.querySelector('img')?.src).toContain('width=256');
    expect(container.querySelector(`.${Rich}`)).toBeNull();
  });

  it.each(['adaptive', 'social'])(
    'loads an authenticated %s video on click and cleans up on unmount',
    async (variant) => {
      const video = mxc('video');
      download.mockResolvedValueOnce(new Blob(['placeholder'], { type: 'video/mp4' }));
      const data =
        variant === 'adaptive'
          ? { 'og:video': video, 'og:image': mxc('poster') }
          : {
              'io.mindroom.preview': {
                ...post,
                media: [{ kind: 'video', url: video, thumbnail: mxc('poster') }],
              },
            };
      await render(data);
      expect(download).not.toHaveBeenCalled();
      expect(container.querySelector('video')).toBeNull();
      await click('button[aria-label="Play video"]');
      expect(download).toHaveBeenCalledWith(mx, expect.objectContaining({ mxcUri: video }), {
        signal: expect.any(AbortSignal),
      });
      expect(container.querySelector('video')).toMatchObject({
        src: 'blob:preview-video',
        controls: true,
        autoplay: true,
        playsInline: true,
      });
      expect(document.activeElement).toBe(container.querySelector('video'));
      await act(async () => root.render(null));
      expect(revokeUrl).toHaveBeenCalledWith('blob:preview-video');
      expect(download.mock.lastCall?.[2]?.signal?.aborted).toBe(true);
    }
  );

  it('does not create an object URL if a video download finishes after its card unmounts', async () => {
    let finish!: (blob: Blob) => void;
    download.mockReturnValueOnce(
      new Promise<Blob>((resolve) => {
        finish = resolve;
      })
    );
    await render({ 'og:video': mxc('video') });
    await click('button[aria-label="Play video"]');
    await act(async () => root.render(null));
    await act(async () => finish(new Blob(['late video'])));
    expect(createUrl).not.toHaveBeenCalled();
  });

  it.each([1, 2, 3, 4] as const)(
    'shows %d proxied social photos; the first opens in the viewer',
    async (count) => {
      await render({ 'io.mindroom.preview': { ...post, media: pictures(count) } });
      const photos = container.querySelectorAll<HTMLImageElement>('img[alt^="Field photo"]');
      expect(photos).toHaveLength(count);
      expect(photos[0]?.src).toContain(`width=${count === 1 ? 800 : 640}`);
      if (count !== 1) expect(container.querySelector(withClasses(Grid({ count })))).not.toBeNull();
      expect(Boolean(container.querySelector(`.${TallTile}`))).toBe(count === 3);
      expect(container.querySelector<HTMLImageElement>('img[alt=""]')?.src).toContain('width=96');
      expect(container.querySelector('time')?.getAttribute('datetime')).toBe(
        '2026-06-01T12:00:00.000Z'
      );
      expect(container.querySelector('[aria-label="Verified"]')).not.toBeNull();
      await click('button[aria-label="Field photo 0"]');
      expect(overlay.mock.lastCall?.[0]?.src).toContain(
        '/_matrix/client/v1/media/download/media.example/photo-0'
      );
    }
  );

  it('leaves the gallery grid empty when every thumbnail fails', async () => {
    await render({ 'io.mindroom.preview': { ...post, media: pictures(2) } });
    const grid = container.querySelector(withClasses(Grid({ count: 2 })))!;
    const photos = Array.from(grid.querySelectorAll('img'));
    expect(photos).toHaveLength(2);
    await act(async () => photos[0]?.dispatchEvent(new Event('error')));
    expect(grid.matches(':empty')).toBe(false);
    await act(async () => photos[1]?.dispatchEvent(new Event('error')));
    expect(grid.matches(':empty')).toBe(true);
    expect(container.textContent).toContain(post.text);
  });

  it.each([false, true])(
    'renders a quote-only post with its real host (compact: %s)',
    async (compact) => {
      const quoteUrl = 'https://quoted.example/guide';
      await render(
        {
          'io.mindroom.preview': {
            ...post,
            text: undefined,
            quote: { author: { name: 'Quoted Author' }, text: 'Quoted notes', url: quoteUrl },
          },
        },
        'https://social.example/posts/1',
        compact
      );
      expect(container.textContent).toContain('social.example');
      expect(container.textContent).toContain('Quoted notes');
      if (compact) {
        expect(container.querySelector('p[dir="auto"]')?.textContent).toBe(
          'Quoted Author: Quoted notes'
        );
      } else {
        const quote = container.querySelector(`a[href="${quoteUrl}"]`);
        expect(quote?.textContent).toContain('quoted.example');
        expect(quote?.querySelector('[data-own-direction="block"][dir="auto"]')?.textContent).toBe(
          'Quoted notes'
        );
      }
    }
  );

  it('reveals bidi controls throughout a long post and quote, with an accessible expansion toggle', async () => {
    const quoteUrl = 'https://quoted.example/guide';
    await render({
      'io.mindroom.preview': {
        ...post,
        platform: 'bluesky',
        text: 'Post\u202e\n'.repeat(9),
        author: { name: 'Sample\u200f', handle: 'Handle\u200e' },
        quote: {
          author: { name: 'Quote\u2067name' },
          text: 'Reply\u2069',
          url: quoteUrl,
          media_thumbnail: mxc('quote-thumb'),
        },
      },
    });
    expect(container.textContent).toContain('Sample<U+200F>@Handle<U+200E>');
    expect(container.querySelector('a')?.textContent).toBe('Bluesky');
    expect(container.textContent).toContain('Post<U+202E>');
    expect(container.querySelector(`a[href="${quoteUrl}"]`)?.textContent).toContain(
      'Quote<U+2067>nameReply<U+2069>quoted.example'
    );
    expect(container.querySelector(`a[href="${quoteUrl}"] img`)?.getAttribute('src')).toContain(
      'width=256'
    );
    expect(container.querySelector(withClasses(Clamp({ lines: 8 })))).not.toBeNull();
    await click('button[aria-expanded="false"]');
    expect(container.querySelector('button[aria-expanded="true"]')?.textContent).toContain(
      'Show less'
    );
    expect(container.querySelector(withClasses(Clamp({ lines: 8 })))).toBeNull();
  });
});
