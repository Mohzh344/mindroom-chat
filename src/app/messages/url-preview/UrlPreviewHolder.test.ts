// @vitest-environment jsdom
/* eslint-disable react/prop-types */
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UrlPreviewCard, UrlPreviewHolder } from './UrlPreviewCard';
import {
  UrlPreviewHolderRoot,
  UrlPreviewHolderScroll,
  UrlPreviewHolderTrack,
} from './UrlPreviewCard.css';
import { clearUrlPreviewCache } from './urlPreviewCache';

const { mx } = vi.hoisted(() => ({ mx: { getUrlPreview: vi.fn() } }));

vi.mock('folds', () => {
  const tag =
    (name: string, extra = {}) =>
    ({
      children,
      className,
      style,
      ref,
    }: Record<string, unknown> & { children?: React.ReactNode; ref?: React.Ref<HTMLElement> }) =>
      React.createElement(name, { ref, className, style, ...extra }, children);
  return {
    Box: tag('div'),
    Scroll: tag('div', { 'data-scroll': true }),
    Icon: ({ src }: { src: string }) => React.createElement('span', null, src),
    IconButton: ({ children, onClick }: { children: React.ReactNode; onClick: () => void }) =>
      React.createElement('button', { onClick }, children),
    Icons: { ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight' },
    Spinner: tag('span'),
    Text: ({
      as: element = 'span',
      children,
      href,
    }: {
      as?: string;
      children: React.ReactNode;
      href?: string;
    }) => React.createElement(element, { href }, children),
    as:
      (render: (props: object, ref: React.Ref<HTMLElement>) => React.ReactNode) =>
      ({ ref, ...props }: { ref?: React.Ref<HTMLElement> } & Record<string, unknown>) =>
        render(props, ref ?? null),
    color: { Success: { Main: 'green' } },
    config: { space: { S200: '8px' } },
  };
});
vi.mock('./UrlPreview', () => ({
  UrlPreview: ({ rich, ...props }: React.ComponentPropsWithRef<'div'> & { rich?: boolean }) =>
    React.createElement('div', { ...props, 'data-preview': true, 'data-rich': String(rich) }),
  external: { target: '_blank', rel: 'noreferrer noopener' },
}));
vi.mock('./UrlPreview.css', () => ({
  Clamp: () => 'clamp',
  Link: 'link',
  Body: 'body',
  Title: 'title',
  Destination: 'destination',
  Publisher: 'publisher',
  PostText: 'post-text',
  Avatar: 'avatar',
  SmallAvatar: 'small-avatar',
  Badge: 'badge',
}));
vi.mock('./UrlPreviewCard.css', () => ({
  UrlPreviewHolderRoot: 'holder-root',
  UrlPreviewHolderTrack: 'holder-track',
  UrlPreviewHolderScroll: 'holder-scroll',
  Square: 'square',
  Zoom: 'zoom',
  Picture: 'picture',
  PlayBadge: 'play-badge',
  UrlPreviewHolderGradient: () => 'gradient',
  UrlPreviewHolderBtn: () => 'arrow',
}));
vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => mx }));
vi.mock('../../matrix/hooks/useMediaAuthentication', () => ({
  useMediaAuthentication: () => false,
}));
vi.mock('../../matrix/mediaUrl', () => ({
  mxcUrlToHttp: (_mx: unknown, id: string) => id.replace('mxc://', 'https://'),
}));
vi.mock('../../avatars/useAvatarImage', () => ({
  useAvatarImage: (imageSrc?: string) => ({ imageSrc }),
}));
vi.mock('../../event-store/cache/attachmentRepository', () => ({
  downloadCachedAttachment: vi.fn(),
}));
vi.mock('../content/ImageOverlay', () => ({ ImageOverlay: () => null }));
vi.mock('../viewers/ImageViewer', () => ({ ImageViewer: () => null }));

let viewportWidth = 600;
let container: HTMLDivElement;
let root: Root;
const textPreview = (title: string) => ({ 'og:title': title, 'og:description': 'A trail map.' });
const observers: Array<{
  callback: ResizeObserverCallback;
  observe: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
}> = [];
const scrollTo = vi.fn();

const contentWidth = (scroll: HTMLElement) => {
  const count = scroll.firstElementChild?.childElementCount ?? 0;
  return count * 400 + Math.max(0, count - 1) * 8;
};
const viewport = () => container.querySelector<HTMLElement>('[data-scroll]')!;
const trackEmpty = () =>
  container.querySelector(`.${UrlPreviewHolderRoot} .${UrlPreviewHolderTrack}`)?.matches(':empty');
const buttons = () => Array.from(container.querySelectorAll('button')).map((e) => e.textContent);
const notifyResize = () => {
  act(() =>
    observers.forEach((observer) => observer.callback([], observer as unknown as ResizeObserver))
  );
  act(() => {
    vi.advanceTimersToNextFrame();
  });
};
const renderCards = (urls: string[]) => {
  act(() => {
    root.render(
      React.createElement(
        UrlPreviewHolder,
        null,
        urls.map((url) =>
          React.createElement(UrlPreviewCard, { key: url, url, ts: 1, compact: urls.length > 1 })
        )
      )
    );
  });
};
const flushPreviews = async () => {
  await act(async () => {
    await Promise.resolve();
  });
  notifyResize();
};
const moveTo = (position: number) => {
  act(() => {
    viewport().scrollLeft = position;
    viewport().dispatchEvent(new Event('scroll'));
  });
};

beforeEach(() => {
  clearUrlPreviewCache(mx);
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
  viewportWidth = 600;
  mx.getUrlPreview.mockReset().mockResolvedValue(textPreview('Preview'));
  scrollTo.mockReset();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = vi.fn();

      disconnect = vi.fn();

      constructor(public callback: ResizeObserverCallback) {
        observers.push(this);
      }
    }
  );
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function measureViewport(
    this: HTMLElement
  ) {
    return this.hasAttribute('data-scroll') ? viewportWidth : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function measureContent(
    this: HTMLElement
  ) {
    return this.hasAttribute('data-scroll') ? Math.max(viewportWidth, contentWidth(this)) : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(() => viewportWidth);
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: scrollTo });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  clearUrlPreviewCache(mx);
  container.remove();
  document.documentElement.dir = '';
  observers.length = 0;
  delete (HTMLElement.prototype as Partial<HTMLElement>).scrollTo;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('UrlPreviewHolder', () => {
  it('applies the native scrollbar override to the empty scroll viewport', () => {
    renderCards([]);
    expect(viewport().classList.contains(UrlPreviewHolderScroll)).toBe(true);
  });

  it('shows no controls when cards fit', async () => {
    renderCards(['https://one.example']);
    await flushPreviews();
    expect(buttons()).toEqual([]);
    expect(trackEmpty()).toBe(false);
    expect(observers[0]!.observe.mock.calls.map(([element]) => element)).toEqual([
      viewport(),
      viewport().firstElementChild,
    ]);
  });

  it('keeps rich social and YouTube links compact together, with one thumbnail per card', async () => {
    mx.getUrlPreview
      .mockResolvedValueOnce({
        'io.mindroom.preview': {
          version: 1,
          kind: 'post',
          platform: 'x',
          author: { handle: 'field-notes' },
          text: 'Trail map',
          media: [
            { kind: 'image', url: 'mxc://media.example/map' },
            { kind: 'image', url: 'mxc://media.example/trail' },
          ],
          quote: { author: { name: 'Sample Scout' }, text: 'A new route' },
        },
      })
      .mockResolvedValueOnce({
        'og:title': 'Sample film',
        'og:image': 'mxc://media.example/poster',
      });
    renderCards(['https://social.example/post', 'https://youtu.be/ExAmplE_0-1']);
    await flushPreviews();
    expect(container.querySelectorAll('[data-preview][data-rich="false"]')).toHaveLength(2);
    expect([...container.querySelectorAll('img')].map((img) => img.getAttribute('src'))).toEqual([
      'https://media.example/map',
      'https://media.example/poster',
    ]);
    expect(container.textContent).not.toContain('A new route');
    expect(container.textContent).toContain('social.example');
    expect(container.textContent).toContain('youtu.be');
    expect(container.querySelector('iframe')).toBeNull();
  });

  it('shows only the usable direction at either edge and both in the middle', async () => {
    renderCards(['https://one.example', 'https://two.example', 'https://three.example']);
    await flushPreviews();
    expect(buttons()).toEqual(['ArrowRight']);
    moveTo(200);
    expect(buttons()).toEqual(['ArrowLeft', 'ArrowRight']);
    // Keyboard order stays back control, cards, forward control.
    const [back, forward] = Array.from(container.querySelectorAll('button'));
    expect(
      back!.compareDocumentPosition(viewport()) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      forward!.compareDocumentPosition(viewport()) & Node.DOCUMENT_POSITION_PRECEDING
    ).toBeTruthy();
    moveTo(contentWidth(viewport()) - viewportWidth);
    expect(buttons()).toEqual(['ArrowLeft']);
    container.querySelector('button')!.click();
    expect(scrollTo).toHaveBeenCalledWith({ left: 616 - 600 / 1.3, behavior: 'smooth' });
  });

  it.each(['ltr', 'rtl'])('scrolls forward and back in %s layout', async (direction) => {
    renderCards(['https://one.example', 'https://two.example', 'https://three.example']);
    viewport().style.direction = direction;
    await flushPreviews();
    const sign = direction === 'rtl' ? -1 : 1;
    moveTo(sign * 200);
    const [previous, next] = Array.from(container.querySelectorAll('button'));
    next!.click();
    expect(scrollTo).toHaveBeenLastCalledWith({
      left: sign * (200 + 600 / 1.3),
      behavior: 'smooth',
    });
    previous!.click();
    expect(scrollTo).toHaveBeenLastCalledWith({
      left: sign * (200 - 600 / 1.3),
      behavior: 'smooth',
    });
  });

  it('updates when the viewport changes or mounted children grow', async () => {
    renderCards(['https://one.example', 'https://two.example']);
    await flushPreviews();
    expect(buttons()).toEqual(['ArrowRight']);
    viewportWidth = 900;
    notifyResize();
    expect(buttons()).toEqual([]);
    renderCards(['https://one.example', 'https://two.example', 'https://three.example']);
    await flushPreviews();
    expect(buttons()).toEqual(['ArrowRight']);
    viewportWidth = 0;
    notifyResize();
    expect(buttons()).toEqual([]);
    viewportWidth = 1300;
    notifyResize();
    expect(buttons()).toEqual([]);
  });

  it('takes no room while every preview loads or fails, then shows one that arrives', async () => {
    let reject!: (error: Error) => void;
    const request = new Promise((_, fail) => {
      reject = fail;
    });
    mx.getUrlPreview.mockReturnValue(request);
    renderCards(['https://one.example', 'https://two.example', 'https://three.example']);
    notifyResize();
    expect(container.querySelectorAll('[data-preview]')).toHaveLength(0);
    expect(buttons()).toEqual([]);
    expect(trackEmpty()).toBe(true);
    await act(async () => {
      reject(new Error('Preview failed'));
    });
    notifyResize();
    expect(container.querySelectorAll('[data-preview]')).toHaveLength(0);
    expect(buttons()).toEqual([]);
    expect(trackEmpty()).toBe(true);
    mx.getUrlPreview.mockResolvedValue(textPreview('Recovered'));
    renderCards(['https://new.example']);
    await flushPreviews();
    expect(container.querySelectorAll('[data-preview]')).toHaveLength(1);
    expect(trackEmpty()).toBe(false);
  });

  it('shows Next when a late card mounts without a resize', async () => {
    let resolveSecond!: (preview: ReturnType<typeof textPreview>) => void;
    mx.getUrlPreview.mockResolvedValueOnce(textPreview('First')).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSecond = resolve;
        })
    );
    renderCards(['https://one.example', 'https://two.example']);
    await flushPreviews();
    expect(buttons()).toEqual([]);
    await act(async () => {
      resolveSecond(textPreview('Second'));
    });
    act(() => {
      vi.advanceTimersToNextFrame();
    });
    expect(buttons()).toEqual(['ArrowRight']);
  });

  it('keeps a successful card while another loads and after it fails, without controls', async () => {
    let reject!: (error: Error) => void;
    mx.getUrlPreview.mockImplementation((url: string) =>
      url.includes('two')
        ? new Promise((_, fail) => {
            reject = fail;
          })
        : Promise.resolve(textPreview('Kept'))
    );
    renderCards(['https://one.example', 'https://two.example']);
    await flushPreviews();
    expect(container.querySelectorAll('[data-preview]')).toHaveLength(1);
    expect(buttons()).toEqual([]);
    await act(async () => {
      reject(new Error('Preview failed'));
    });
    notifyResize();
    expect(container.querySelectorAll('[data-preview]')).toHaveLength(1);
    expect(buttons()).toEqual([]);
    expect(container.textContent).toContain('Kept');
  });

  it('preserves RTL directions and clamps elastic overscroll', async () => {
    document.documentElement.dir = 'rtl';
    renderCards(['https://one.example', 'https://two.example']);
    viewport().style.direction = 'rtl';
    await flushPreviews();
    expect(buttons()).toEqual(['ArrowRight']);
    container.querySelector('button')!.click();
    expect(scrollTo).toHaveBeenCalledWith({ left: -600 / 1.3, behavior: 'smooth' });
    moveTo(-208);
    expect(buttons()).toEqual(['ArrowLeft']);
    moveTo(-300);
    expect(buttons()).toEqual(['ArrowLeft']);
    moveTo(30);
    expect(buttons()).toEqual(['ArrowRight']);
  });

  it('tolerates fractional scroll positions and disconnects on unmount', async () => {
    renderCards(['https://one.example', 'https://two.example']);
    await flushPreviews();
    moveTo(207.5);
    expect(buttons()).toEqual(['ArrowLeft']);
    const remove = vi.spyOn(viewport(), 'removeEventListener');
    const observer = observers[0];
    act(() => root.unmount());
    expect(observer!.disconnect).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledWith('scroll', expect.any(Function));
    root = createRoot(container);
  });
});
