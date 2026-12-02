// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Capacitor } from '@capacitor/core';
import { createClient, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as matrixClientHooks from '../matrix/hooks/useMatrixClient';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { SpecVersionsProvider } from '../matrix/hooks/useSpecVersions';
import { ModelIcon } from '../models/ModelIcon';
import { PackAvatar } from '../emoji/packs/PackMetaEditor';
import { AuthenticatedImage } from './AuthenticatedImage';
import { clearFetchedAvatars, fetchAvatar } from './avatarMedia';

const HS = 'https://hs.test';
const mx = createClient({
  baseUrl: HS,
  userId: '@me:hs.test',
  accessToken: 'cap-token',
});

const mediaUrl = (id: string) => `${HS}/_matrix/client/v1/media/download/hs.test/${id}`;

const mockViewport = () => {
  const observers: Observer[] = [];
  class Observer {
    observe = vi.fn();
    disconnect = vi.fn();

    constructor(
      private readonly report: IntersectionObserverCallback,
      readonly options: IntersectionObserverInit
    ) {
      observers.push(this);
    }

    intersect(isIntersecting: boolean) {
      act(() =>
        this.report(
          [{ isIntersecting } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver
        )
      );
    }
  }
  vi.stubGlobal('IntersectionObserver', Observer);
  return observers;
};

describe('authenticated image rendering on Capacitor', () => {
  let container: HTMLDivElement;
  let root: Root;
  let fetchMock: ReturnType<typeof vi.fn>;
  let blobCount: number;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    blobCount = 0;
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: undefined });
    fetchMock = vi.fn(async () => new Response(new Blob(['png']), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      blobCount += 1;
      return `blob:cap-${blobCount}`;
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    void clearFetchedAvatars();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

  const renderWithProviders = (node: React.ReactNode) =>
    act(() =>
      root.render(
        <SpecVersionsProvider value={{ versions: ['v1.11'] }}>
          <MatrixClientProvider value={mx}>{node}</MatrixClientProvider>
        </SpecVersionsProvider>
      )
    );

  it('fetches AuthenticatedImage with Authorization Bearer outside MatrixClientProvider using explicit client', async () => {
    const src = `${HS}/_matrix/client/v1/media/download/hs.test/sticker`;
    act(() =>
      root.render(
        <SpecVersionsProvider value={{ versions: ['v1.11'] }}>
          <AuthenticatedImage client={mx} src={src} alt="sticker" />
        </SpecVersionsProvider>
      )
    );

    expect(container.querySelector('img')).toBeNull();
    await settle();

    expect(fetchMock).toHaveBeenCalledWith(src, {
      headers: { Authorization: 'Bearer cap-token' },
      cache: 'no-store',
    });
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:cap-1');
    expect(container.querySelector('img')?.getAttribute('alt')).toBe('sticker');
  });

  it('uses native lazy loading for an image the service worker can load directly', () => {
    const observers = mockViewport();
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { controller: {} },
    });
    const src = mediaUrl('direct');
    renderWithProviders(<AuthenticatedImage src={src} loading="lazy" width={160} height={120} />);

    const image = container.querySelector('img');
    expect(image?.getAttribute('src')).toBe(src);
    expect(image?.getAttribute('loading')).toBe('lazy');
    expect(image?.getAttribute('width')).toBe('160');
    expect(image?.getAttribute('height')).toBe('120');
    expect(container.querySelector('span')).toBeNull();
    expect(observers).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reserves the lazy image box before and during the renderer fetch', async () => {
    const observers = mockViewport();
    let respond!: (response: Response) => void;
    fetchMock.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        respond = resolve;
      })
    );
    renderWithProviders(
      <AuthenticatedImage
        src={mediaUrl('with-size')}
        loading="lazy"
        className="message-image"
        width={160}
        height="120"
        fallback="Chart"
        showFallbackWhileLoading
      />
    );
    const placeholderSize = () => {
      const placeholder = container.querySelector<HTMLElement>('span.message-image');
      return [
        placeholder?.style.width,
        placeholder?.style.height,
        placeholder?.style.aspectRatio,
        placeholder?.style.display,
      ];
    };
    expect(placeholderSize()).toEqual(['160px', '', '160 / 120', '']); // The class can still set display.
    expect(fetchMock).not.toHaveBeenCalled();

    const placeholder = container.querySelector('span.message-image');
    observers[0]!.intersect(true);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(container.querySelector('span.message-image')).toBe(placeholder);
    expect(placeholder?.textContent).toBe('Chart');
    expect(placeholderSize()).toEqual(['160px', '', '160 / 120', '']);
    await act(async () => respond(new Response(new Blob(['png']))));
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:cap-1');
    expect(container.querySelector('span')).toBeNull();
  });

  it('preserves a height-only placeholder and explicit style dimensions', () => {
    mockViewport();
    const src = mediaUrl('height-only');
    renderWithProviders(<AuthenticatedImage src={src} loading="lazy" height={120} />);
    const size = () => container.querySelector('span')?.style;
    expect(size()?.height).toBe('120px');
    expect(size()?.aspectRatio).toBe('');

    renderWithProviders(
      <AuthenticatedImage
        src={src}
        loading="lazy"
        width={160}
        height={120}
        style={{ height: 64, aspectRatio: '1 / 1' }}
      />
    );
    expect(size()?.height).toBe('64px');
    expect(size()?.aspectRatio).toBe('1 / 1');
  });

  it('fetches only the lazy pack rows that approach the viewport', async () => {
    const observers = mockViewport();
    const rows = Array.from({ length: 301 }, (_, i) => (
      <AuthenticatedImage
        key={i}
        loading="lazy"
        src={mediaUrl(`row-${i}`)}
        className="pack-image"
        style={{ width: 32, height: 32 }}
        fallback="Sticker"
        showFallbackWhileLoading
      />
    ));
    renderWithProviders(<>{rows}</>);
    expect(observers).toHaveLength(rows.length);
    const placeholder = container.querySelector<HTMLElement>('span.pack-image');
    expect(placeholder?.style.width).toBe('32px');
    expect(placeholder?.textContent).toBe('Sticker');
    expect(placeholder?.hasAttribute('aria-hidden')).toBe(false);
    const first = observers[0]!;
    expect(first.options.rootMargin).toBe('200px');
    expect(first.observe).toHaveBeenCalledWith(placeholder);
    first.intersect(false);
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(container.querySelector('img')).toBeNull();

    first.intersect(true);
    await settle();
    expect(first.disconnect).toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(mediaUrl('row-0'), {
      headers: { Authorization: 'Bearer cap-token' },
      cache: 'no-store',
    });
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:cap-1');
  });

  it('reacquires an evicted lazy image once if decoding fails', async () => {
    const observers = mockViewport();
    const src = mediaUrl('visible');
    renderWithProviders(<AuthenticatedImage src={src} loading="lazy" fallback="Missing" />);
    expect(container.querySelector('span')?.getAttribute('aria-hidden')).toBe('true');
    observers[0]!.intersect(true);
    await settle();

    const imageSource = () => container.querySelector('img')?.getAttribute('src');
    const failToDecode = () =>
      act(() => {
        container.querySelector('img')!.dispatchEvent(new Event('error'));
      });
    const evict = (prefix: string) =>
      Promise.all(
        Array.from({ length: 300 }, (_, i) => fetchAvatar(mx, mediaUrl(`${prefix}-${i}`)))
      );
    expect(imageSource()).toBe('blob:cap-1');
    await evict('first');
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:cap-1');
    failToDecode();
    await settle();
    const replacement = imageSource();
    expect(replacement).toMatch(/^blob:/);
    expect(replacement).not.toBe('blob:cap-1');

    await evict('second');
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(replacement);
    failToDecode();
    await settle();
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toBe('Missing');
    expect(fetchMock.mock.calls.filter(([url]) => url === src)).toHaveLength(2);
  });

  it('drops the old account’s object URL when the client changes but the source does not', async () => {
    const src = `${HS}/_matrix/client/v1/media/download/hs.test/sticker`;
    const next = createClient({ baseUrl: HS, userId: '@next:hs.test', accessToken: 'next-token' });
    renderWithProviders(<AuthenticatedImage client={mx} src={src} alt="sticker" />);
    await settle();
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:cap-1');

    renderWithProviders(<AuthenticatedImage client={next} src={src} alt="sticker" />);
    expect(container.querySelector('img')).toBeNull();
    await settle();
    expect(fetchMock).toHaveBeenLastCalledWith(src, {
      headers: { Authorization: 'Bearer next-token' },
      cache: 'no-store',
    });
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:cap-2');
  });

  it('does not restart the same image when the client hook returns a fresh object', async () => {
    vi.spyOn(matrixClientHooks, 'useMatrixClient').mockImplementation(
      () =>
        ({
          getHomeserverUrl: () => HS,
          getAccessToken: () => 'cap-token',
          getUserId: () => '@me:hs.test',
        }) as MatrixClient
    );
    const src = `${HS}/_matrix/client/v1/media/download/hs.test/sticker`;
    renderWithProviders(<AuthenticatedImage src={src} alt="sticker" />);
    await settle();
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:cap-1');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('shows provider fallback while fetching ModelIcon and swaps to the fetched object URL', async () => {
    renderWithProviders(
      <ModelIcon provider="OpenAI" id="fast-model" iconUrl="mxc://hs.test/model-icon" size={24} />
    );

    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('svg')).not.toBeNull();
    await settle();

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/_matrix/client/v1/media/thumbnail/hs.test/model-icon');
    expect(url).not.toContain('access_token');
    expect(init).toEqual({ headers: { Authorization: 'Bearer cap-token' }, cache: 'no-store' });
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:cap-1');
  });

  it('shows PackAvatar fallback while fetching and renders AvatarImage once resolved', async () => {
    renderWithProviders(<PackAvatar mxc="mxc://hs.test/pack-avatar" name="Birds" size="400" />);

    expect(container.querySelector('img')).toBeNull();
    await settle();

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/_matrix/client/v1/media/thumbnail/hs.test/pack-avatar');
    expect(url).not.toContain('access_token');
    expect(init).toEqual({ headers: { Authorization: 'Bearer cap-token' }, cache: 'no-store' });
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:cap-1');
    expect(container.querySelector('img')?.getAttribute('alt')).toBe('Birds');
  });
});
