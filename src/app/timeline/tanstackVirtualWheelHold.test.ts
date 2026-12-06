// @vitest-environment jsdom
import {
  _resetIOSDetectionForTests,
  elementScroll,
  observeElementOffset,
  observeElementRect,
  Virtualizer,
} from '@tanstack/virtual-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asInternals } from './widthReflowAnchor';

const SAFARI_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';

const wheel = (el: HTMLElement) => el.dispatchEvent(new WheelEvent('wheel'));
const scroll = (el: HTMLElement) => el.dispatchEvent(new Event('scroll'));

let unmount: (() => void) | undefined;

const mountVirtualizer = (
  anchorTo: 'start' | 'end' = 'start',
  initialOffset = 200,
  estimateSize = (_index: number) => 100
) => {
  const el = document.createElement('div');
  Object.defineProperties(el, {
    clientWidth: { value: 300 },
    clientHeight: { value: 300 },
    scrollHeight: { value: 2000 },
  });
  const scrollTo = vi.fn((options?: ScrollToOptions | number, y?: number) => {
    const top = (typeof options === 'number' ? y : options?.top) ?? el.scrollTop;
    el.scrollTop = Math.min(el.scrollHeight - el.clientHeight, Math.max(0, top));
  });
  el.scrollTo = scrollTo;
  const onChange = vi.fn();
  const v = new Virtualizer<HTMLDivElement, HTMLElement>({
    count: 20,
    estimateSize,
    getScrollElement: () => el,
    anchorTo,
    initialOffset,
    observeElementRect,
    observeElementOffset,
    scrollToFn: elementScroll,
    onChange,
  });
  document.body.append(el);
  unmount = v._didMount();
  v._willUpdate();
  scrollTo.mockClear();
  return { el, v, scrollTo, onChange };
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(SAFARI_UA);
  _resetIOSDetectionForTests();
});

describe('TanStack virtual-core end anchor across estimate rebuilds', () => {
  it('keeps the first visible row in place when an unmeasured row above grows', () => {
    const { el, v } = mountVirtualizer('end');
    const visualTop = () => v.measurementsCache[2]!.start - el.scrollTop;
    const before = visualTop();
    v.setOptions({
      ...v.options,
      getItemKey: (i) => i,
      estimateSize: (i) => (i === 0 ? 150 : 100),
    });
    v._willUpdate();

    expect(el.scrollTop).toBe(250);
    expect(visualTop()).toBe(before);
  });

  it('anchors to the visible row rather than zero-height rows at the same offset', () => {
    const { el, v } = mountVirtualizer('end', 400, (i) => (i === 4 || i === 5 ? 0 : 100));
    expect(v.measurementsCache[6]!.start - el.scrollTop).toBe(0);
    v.setOptions({ ...v.options, getItemKey: (i) => i, estimateSize: () => 100 });
    v._willUpdate();
    v.getTotalSize();

    expect(v.measurementsCache[6]!.start - el.scrollTop).toBe(0);
  });

  it('does not write during negative overscroll when the anchor did not move', () => {
    const { el, v, scrollTo } = mountVirtualizer('end', 0);
    scroll(el);
    el.scrollTop = -20;
    v.setOptions({ ...v.options, getItemKey: (i) => i });
    v._willUpdate();

    expect(scrollTo).not.toHaveBeenCalled();
    expect(el.scrollTop).toBe(-20);
  });
});

afterEach(() => {
  unmount?.();
  unmount = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  _resetIOSDetectionForTests();
});

describe('TanStack virtual-core WebKit wheel hold', () => {
  it('holds adjustments without an opt-in and flushes after 150 ms of rest', () => {
    const { el, v, scrollTo } = mountVirtualizer();
    wheel(el);
    v.resizeItem(0, 140);

    vi.advanceTimersByTime(149);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(el.scrollTop).toBe(200);

    vi.advanceTimersByTime(1);
    expect(el.scrollTop).toBe(240);
  });

  it('rebases a held adjustment on the live offset when the wheel comes to rest', () => {
    const { el, v } = mountVirtualizer();
    scroll(el);
    vi.advanceTimersByTime(20);
    wheel(el);
    v.resizeItem(0, 140);

    // The real debounce reads scrollTop before the wheel timer fires.
    el.scrollTop = 210;
    vi.advanceTimersByTime(130);
    expect(v.isScrolling).toBe(false);
    expect(el.scrollTop).toBe(210);

    el.scrollTop = 220;
    vi.advanceTimersByTime(20);
    expect(el.scrollTop).toBe(260);
  });

  describe.each(['wheel rest', 'top-edge flush'] as const)('at %s', (release) => {
    const shrinkAboveAndReturnToTop = (anchorTo: 'start' | 'end') => {
      const list = mountVirtualizer(anchorTo, 0);
      const { el, v, onChange } = list;
      el.scrollTop = 200;
      scroll(el);
      wheel(el);
      v.resizeItem(0, 40);
      expect(v).toHaveProperty('_holdOffset', -60);

      // At t=140 the rest timer will fire before the two-frame top-edge flush.
      if (release === 'wheel rest') vi.advanceTimersByTime(140);
      el.scrollTop = 0;
      scroll(el);
      onChange.mockClear();
      if (release === 'wheel rest') {
        vi.advanceTimersByTime(10);
      } else {
        vi.advanceTimersToNextFrame();
        expect(onChange).not.toHaveBeenCalled();
        vi.advanceTimersToNextFrame();
      }
      return list;
    };

    it('notifies once without snapping a clamped negative hold in an end-anchored list', () => {
      const { el, v, scrollTo, onChange } = shrinkAboveAndReturnToTop('end');
      expect(onChange).toHaveBeenCalledExactlyOnceWith(v, true);
      expect(scrollTo).not.toHaveBeenCalled();
      expect(el.scrollTop).toBe(0);
      expect(v.getVirtualItems().find((item) => item.index === 1)?.start).toBe(100);
    });

    it('clears the negative hold without leaving a blank gap in a start-anchored list', () => {
      const { el, v } = shrinkAboveAndReturnToTop('start');
      expect(el.scrollTop).toBe(0);
      expect(v.getVirtualItems()[0]?.start).toBe(0);
      expect(v).toHaveProperty('_holdOffset', 0);
    });
  });

  it('flushes the wheel hold before writing an explicit scroll command', () => {
    const { el, v, scrollTo } = mountVirtualizer();
    wheel(el);
    v.resizeItem(0, 140);
    expect(scrollTo).not.toHaveBeenCalled();

    v.scrollToOffset(500);
    expect(v).toHaveProperty('_wheelTimer', null);
    expect(scrollTo).toHaveBeenNthCalledWith(1, { top: 240, behavior: undefined });
    expect(scrollTo).toHaveBeenNthCalledWith(2, { top: 500, behavior: 'auto' });
    expect(el.scrollTop).toBe(500);
  });
});

describe('TanStack DOM measurement provenance', () => {
  it.each(['ref', 'observer'])(
    'records exact measurements from the %s without shifting a straddling row',
    (path) => {
      let report: ((entries: ResizeObserverEntry[]) => void) | undefined;
      vi.stubGlobal(
        'ResizeObserver',
        class {
          constructor(callback: typeof report) {
            report = callback;
          }
          observe() {}
          unobserve() {}
          disconnect() {}
        }
      );
      const { el, v, scrollTo, onChange } = mountVirtualizer('start', 150);
      onChange.mockClear();
      const row = document.createElement('div');
      row.dataset.index = '1';
      Object.defineProperty(row, 'offsetHeight', { value: 100 });
      el.append(row);
      const internals = asInternals(v)!;
      const version = internals.itemSizeCacheVersion;
      v.isScrolling = path === 'observer';
      v.measureElement(row);
      if (path === 'observer') {
        expect(v.itemSizeCache.has(1)).toBe(false);
        const size = { blockSize: 100, inlineSize: 300 };
        report!([
          {
            target: row,
            borderBoxSize: [size],
            contentBoxSize: [size],
            devicePixelContentBoxSize: [size],
            contentRect: new DOMRect(0, 0, size.inlineSize, size.blockSize),
          },
        ]);
      }
      expect(v.itemSizeCache.get(1)).toBe(100);
      expect(internals.itemSizeCacheVersion).toBe(version);
      expect(onChange).not.toHaveBeenCalled();
      v.resizeItem(1, 240);
      expect(scrollTo).not.toHaveBeenCalled();
    }
  );

  it('does not mistake estimates and a display:none zero for real DOM measurements', () => {
    const { el, v, scrollTo } = mountVirtualizer('start', 100, (i) => (i === 1 ? 0 : 100));
    const row = document.createElement('div');
    row.dataset.index = '0';
    el.append(row);
    v.resizeItem(0, 100); // Turn/approval fold estimate.
    v.resizeItem(1, 0); // Synthetic hidden row size.
    v.setOptions({ ...v.options, useCachedMeasurements: true });
    v.measureElement(row);
    expect(v.itemSizeCache.size).toBe(0);
    v.setOptions({ ...v.options, useCachedMeasurements: false });
    row.dataset.index = '1';
    row.style.display = 'none';
    v.measureElement(row);
    expect(v.measurementsCache[1]).toMatchObject({ start: 100, end: 100 });
    expect(v.itemSizeCache.has(1)).toBe(false);
    v.resizeItem(1, 100); // Revealed exactly at the fold, not above it.
    expect(scrollTo).not.toHaveBeenCalled();
  });
});

it.each([-60, 60])(
  'classifies from live scrollTop with %dpx held even after an iOS tail sample',
  (hold) => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('iPhone AppleWebKit/605.1.15');
    _resetIOSDetectionForTests();
    const { el, v, scrollTo } = mountVirtualizer();
    const classificationOffset = () => asInternals(v)!._liveClassificationOffset?.();
    scroll(el); // Clear the initial write readback and let the scroll debounce finish.
    vi.advanceTimersByTime(150);
    el.dispatchEvent(new Event('touchstart'));
    v.resizeItem(0, 100 + hold);
    expect(v).toHaveProperty('_holdOffset', hold);
    expect(classificationOffset()).toBe(200 + hold);
    el.dispatchEvent(new Event('touchend'));
    el.scrollTop = 170; // No scroll event yet.
    expect(classificationOffset()).toBe(170 + hold);
    vi.advanceTimersByTime(150);
    expect(v).toHaveProperty('_lastElementOffset', 170);
    expect(v.scrollOffset).toBe(200 + hold);
    expect(classificationOffset()).toBe(170 + hold);
    expect(scrollTo).not.toHaveBeenCalled();
  }
);
