// @vitest-environment jsdom
import { useLayoutEffect, useMemo } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import {
  hasPendingVirtualizerAnchor,
  readVirtualizerHoldOffset,
  type WidthReflowControl,
  useTimelineScrollLedgerController,
} from './timelineScrollLedgerController';
import { SCROLL_QUIESCENCE_IDLE_MS } from './scrollQuiescence';
import { useTimelineLiveEnd } from './timelineLiveEnd';
import { useFooterBottomPin } from './useFooterBottomPin';

const TWO_FRAMES_MS = 40;

type HeldCore = {
  applyScrollAdjustment: (delta: number) => boolean;
  _flushHoldIfReady: (sync: boolean) => void;
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

const mount = ({
  latestAtTop = false,
  threadId,
  pinFooter = false,
  pinLiveEnd = false,
  initialTop = 0,
  itemCount = 40,
  initialHeight = 600,
  initialWidth = 900,
  footer = 0,
  endAligned,
  stickyHeaderHeight = 0,
  tallGrowth,
  initialListTop = tallGrowth ? 0 : 25,
}: {
  latestAtTop?: boolean;
  threadId?: string;
  pinFooter?: boolean;
  pinLiveEnd?: boolean;
  initialTop?: number;
  itemCount?: number;
  initialHeight?: number;
  initialWidth?: number;
  footer?: number;
  endAligned?: { headerHeight: number; contentOffset: number };
  stickyHeaderHeight?: number;
  tallGrowth?: 'bare' | 'above' | 'below' | 'shrink';
  initialListTop?: number;
} = {}) => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
  const scroll = document.createElement('div');
  const topInset = endAligned ? 50 : 0;
  const { headerHeight = stickyHeaderHeight, contentOffset = 0 } = endAligned ?? {};
  const listHeight = () =>
    Number.parseFloat(scroll.querySelector<HTMLElement>('[data-list]')?.style.height ?? '') || 0;
  const layout = {
    itemCount,
    listTop:
      endAligned || stickyHeaderHeight > 0
        ? contentOffset + topInset + headerHeight
        : initialListTop,
    width: initialWidth,
    height: initialHeight,
    extraHeight: footer + contentOffset + topInset + headerHeight,
    renderedInnerHeight: undefined as number | undefined,
    renderedScrollHeight: undefined as number | undefined,
    rowOrder: undefined as number[] | undefined,
    acceptsScrollWrites: true,
  };
  const alignmentSlack = () =>
    endAligned ? Math.max(0, layout.height - layout.extraHeight - listHeight()) : 0;
  scroll.scrollTop = initialTop;
  scroll.style.scrollPaddingTop = tallGrowth ? '0px' : '20px';
  Object.defineProperties(scroll, {
    clientWidth: { get: () => Math.round(layout.width) },
    offsetWidth: { get: () => Math.round(layout.width) },
    clientHeight: { get: () => layout.height },
    offsetHeight: { get: () => layout.height },
    scrollHeight: {
      get: () =>
        layout.renderedScrollHeight ?? layout.extraHeight + listHeight() + alignmentSlack(),
    },
  });
  scroll.getBoundingClientRect = vi.fn(() => new DOMRect(0, 0, layout.width, layout.height));
  const observers: ResizeObserverCallback[] = [];
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private readonly report: ResizeObserverCallback) {}
      observe(element: Element) {
        if (element === scroll) observers.push(this.report);
      }
      unobserve() {}
      disconnect() {}
    }
  );
  const reportWidth = (index: number) =>
    observers[index]!(
      [
        {
          target: scroll,
          borderBoxSize: [{ inlineSize: layout.width, blockSize: layout.height }],
        } as unknown as ResizeObserverEntry,
      ],
      {} as ResizeObserver
    );
  document.body.appendChild(scroll);
  const root = createRoot(scroll);
  let ledger: ReturnType<typeof useTimelineScrollLedgerController>;
  const getScrollElement = () => scroll;
  const widthReflowRef = { current: {} as WidthReflowControl };
  const probeRef = { current: document.createElement('div') };
  const scrollToBottomRef = { current: { count: 0, smooth: false } };
  const followLatestRows = vi.fn(() => {
    scrollToBottomRef.current.count += 1;
  });
  if (pinLiveEnd) {
    Object.defineProperty(scroll, 'scrollTo', {
      value: ({ top }: ScrollToOptions) => {
        if (layout.acceptsScrollWrites) scroll.scrollTop = top ?? 0;
      },
    });
  }
  const rect = (top: number, height: number) =>
    new DOMRect(0, top - scroll.scrollTop, layout.width, height);
  const innerRect = vi.fn(() => rect(layout.listTop + alignmentSlack(), listHeight()));
  const setInner = (node: HTMLDivElement | null) => {
    ledger.virtualInnerRef.current = node;
    if (node) node.getBoundingClientRect = innerRect;
  };
  const setChecklist = (node: HTMLLIElement | null) => {
    if (!node) return;
    const tile = node.closest<HTMLElement>('[data-index]')!;
    const rowTop = () => Number(tile.dataset.start) - scroll.scrollTop;
    tile.getBoundingClientRect = () =>
      new DOMRect(0, rowTop(), layout.width, Number(tile.dataset.size));
    node.getBoundingClientRect = () => {
      const growth = tallGrowth === 'above' && layout.width < 800 ? 600 : 0;
      const offset = tallGrowth === 'shrink' ? (layout.width < 950 ? 4000 : 800) : 400 + growth;
      return new DOMRect(0, rowTop() + offset, 80, 22);
    };
  };
  function Timeline({ beforeLedgerCommit }: { beforeLedgerCommit?: () => void }) {
    useLayoutEffect(() => beforeLedgerCommit?.(), [beforeLedgerCommit]);
    useFooterBottomPin(pinFooter ? scroll : null, probeRef, followLatestRows, widthReflowRef);
    const narrow = scroll.clientWidth < 800;
    const { rowOrder } = layout;
    const sizing = useMemo(
      () => ({
        getItemKey: (index: number) => `ferry-log-${rowOrder?.[index] ?? index}`,
        estimateSize: (index = 0) => {
          if (!tallGrowth || tallGrowth === 'shrink')
            return narrow ? (endAligned ? 200 : 180) : 100;
          if (index === 1) return narrow ? 1800 : 1200;
          return index === 0 ? 100 : 800;
        },
      }),
      [narrow, rowOrder]
    );
    ledger = useTimelineScrollLedgerController({
      ...sizing,
      getScrollElement,
      itemCount: layout.itemCount,
      roomId: 'ferry-log',
      threadId,
      latestAtTop,
      anchorRoomRows: latestAtTop ? () => true : undefined,
      widthReflowRef,
    });
    const { virtualizer: v } = ledger;
    useTimelineLiveEnd({
      surface: pinLiveEnd ? 'room' : undefined,
      opensAtLatest: pinLiveEnd,
      scrollElement: pinLiveEnd ? scroll : null,
      itemCount: layout.itemCount,
      virtualizer: v,
      scrollToBottomRef,
      widthReflowRef,
    });
    const inner = (
      <div
        data-list=""
        ref={setInner}
        style={{ height: layout.renderedInnerHeight ?? v.getTotalSize() }}
      >
        {v.getVirtualItems().map((row) => (
          <div key={row.key} data-index={row.index} data-start={row.start} data-size={row.size}>
            {row.index === 39 && <button type="button">Copy ferry timetable</button>}
            {row.index === 1 && tallGrowth && tallGrowth !== 'bare' && (
              <ul>
                <li ref={setChecklist}>Check the ferry radio</li>
              </ul>
            )}
          </div>
        ))}
      </div>
    );
    return footer || endAligned || stickyHeaderHeight > 0 ? (
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          justifyContent: endAligned ? 'flex-end' : 'flex-start',
          minHeight: '100%',
          paddingTop: topInset,
          paddingBottom: footer,
        }}
        ref={(node) => {
          if (node)
            node.getBoundingClientRect = () =>
              rect(contentOffset, scroll.scrollHeight - contentOffset);
        }}
      >
        {headerHeight > 0 && (
          <div
            style={stickyHeaderHeight > 0 ? { position: 'sticky', top: 0 } : undefined}
            ref={(node) => {
              if (node) {
                node.getBoundingClientRect = () => {
                  const top = contentOffset + topInset + alignmentSlack();
                  return rect(
                    stickyHeaderHeight > 0 ? Math.max(top, scroll.scrollTop) : top,
                    headerHeight
                  );
                };
              }
            }}
          >
            Harbor notice
          </div>
        )}
        {inner}
      </div>
    ) : (
      inner
    );
  }
  const commit = (beforeLedgerCommit?: () => void) =>
    flushSync(() => root.render(<Timeline beforeLedgerCommit={beforeLedgerCommit} />));
  commit();
  if (initialTop !== 0) {
    scroll.scrollTop = initialTop;
    flushSync(() => scroll.dispatchEvent(new Event('scroll')));
  }
  return {
    get ledger() {
      return ledger;
    },
    commit,
    followLatestRows,
    innerRect,
    layout,
    reportWidth: () => reportWidth(pinFooter ? 1 : 0),
    reportFooter: () => reportWidth(0),
    scroll,
    widthReflow: widthReflowRef.current,
    unmount: () => flushSync(() => root.unmount()),
  };
};

it.each([
  { latestAtTop: false, resizeFirst: 'render', held: false },
  { latestAtTop: true, resizeFirst: 'observer', held: false },
  { latestAtTop: false, resizeFirst: 'render', held: true },
] as const)(
  'keeps the reading row through a $resizeFirst width change (latestAtTop=$latestAtTop, held=$held)',
  async ({ latestAtTop, resizeFirst, held }) => {
    const { ledger, layout, scroll, commit, reportWidth, unmount } = mount({ latestAtTop });
    const listTop = layout.listTop;
    const anchorIndex = 20;
    const assertReadingPlace = () => {
      const row = scroll.querySelector<HTMLElement>(`[data-index="${anchorIndex}"]`);
      expect(row).not.toBeNull();
      expect(listTop + Number(row?.dataset.start) - scroll.scrollTop).toBe(20);
    };
    try {
      // The oldest row was measured once, but has no mounted element now.
      flushSync(() => ledger.virtualizer.resizeItem(0, 50));
      scroll.scrollTop = anchorIndex * 100 - 50 + listTop - 20;
      flushSync(() => scroll.dispatchEvent(new Event('scroll')));
      assertReadingPlace();

      const beforeResize = scroll.scrollTop;
      if (held)
        Object.defineProperty(ledger.virtualizer, '_canWriteScroll', { value: () => false });
      layout.width = 650;
      if (resizeFirst === 'render') {
        commit();
        assertReadingPlace();
      } else {
        reportWidth();
        expect(ledger.virtualizer.itemSizeCache.has('ferry-log-0')).toBe(true);
      }
      await vi.advanceTimersByTimeAsync(TWO_FRAMES_MS);
      assertReadingPlace();
      expect(ledger.virtualizer.itemSizeCache.has('ferry-log-0')).toBe(false);
      if (held) expect(scroll.scrollTop).toBe(beforeResize);
      expect(scroll.scrollTop + readVirtualizerHoldOffset(ledger.virtualizer)).toBe(
        anchorIndex * 180 + listTop - 20
      );
      expect(ledger.virtualizer.scrollOffset).toBe(anchorIndex * 180 + listTop - 20);
    } finally {
      unmount();
    }
  }
);

it.each(['two frames', 'content growth'] as const)(
  'still follows the live end after an unrelated click invalidated by %s',
  async (invalidatedBy) => {
    const timeline = mount({ pinFooter: true, initialTop: 3400 });
    try {
      const button = timeline.scroll.querySelector('button')!;
      button.getBoundingClientRect = () => new DOMRect(0, 450, 80, 25);
      button.click();
      if (invalidatedBy === 'two frames') await vi.advanceTimersByTimeAsync(TWO_FRAMES_MS);
      else {
        timeline.layout.extraHeight = 40;
        timeline.commit();
      }

      timeline.layout.width = 650;
      // The footer can report first. It must follow as well as capturing the live end.
      timeline.reportFooter();
      expect(timeline.followLatestRows).toHaveBeenCalledOnce();
    } finally {
      timeline.unmount();
    }
  }
);

it.each([6, 40])(
  'keeps the first row in view when the thread banner wraps taller at the start (%d rows)',
  (itemCount) => {
    const timeline = mount({ threadId: 'ferry-log', itemCount });
    try {
      timeline.layout.listTop = 80;
      timeline.layout.extraHeight = 80;
      timeline.ledger.holdThreadBannerResize(55, 0);
      timeline.commit();
      timeline.layout.width = 650;
      timeline.commit();
      timeline.layout.listTop = 112;
      timeline.ledger.holdThreadBannerResize(32, 0);
      flushSync(() => timeline.ledger.virtualizer.resizeItem(0, 220));
      expect(timeline.scroll.scrollTop).toBe(0);
      expect(timeline.ledger.virtualizer.scrollOffset).toBe(0);
    } finally {
      timeline.unmount();
    }
  }
);

it.each([false, true])(
  'does not promote history during width and height growth (footer=%s)',
  async (pinFooter) => {
    const timeline = mount({ pinFooter, initialTop: 3200 });
    try {
      expect(timeline.scroll.scrollHeight).toBe(4000);
      timeline.layout.width = 1000;
      timeline.layout.height = 750;
      if (pinFooter) timeline.reportFooter();
      else timeline.reportWidth();
      timeline.commit();
      await vi.advanceTimersByTimeAsync(TWO_FRAMES_MS);
      expect(timeline.scroll.scrollTop).toBe(3200);
      expect(timeline.followLatestRows).not.toHaveBeenCalled();
    } finally {
      timeline.unmount();
    }
  }
);

it('does not re-read row or scroll rects while committing an ordinary scroll', () => {
  const timeline = mount();
  try {
    vi.mocked(timeline.scroll.getBoundingClientRect).mockClear();
    timeline.innerRect.mockClear();
    timeline.scroll.scrollTop = 175;
    flushSync(() => timeline.scroll.dispatchEvent(new Event('scroll')));
    timeline.commit();
    expect(timeline.scroll.getBoundingClientRect).not.toHaveBeenCalled();
    expect(timeline.innerRect).not.toHaveBeenCalled();
  } finally {
    timeline.unmount();
  }
});

it('refreshes the list origin when content above it changes before the next reflow', () => {
  const timeline = mount({ initialTop: 2005 });
  try {
    // Dismissing a loading placeholder changes only the geometry outside the rows.
    timeline.layout.listTop = 5;
    timeline.layout.extraHeight = -20;
    timeline.commit();
    timeline.scroll.scrollTop = 1985;
    flushSync(() => timeline.scroll.dispatchEvent(new Event('scroll')));
    timeline.layout.width = 650;
    timeline.commit();
    expect(timeline.scroll.scrollTop).toBe(3585);
  } finally {
    timeline.unmount();
  }
});

it('follows the live end when a taller viewport clamps the old bottom to zero before rewrap', async () => {
  const timeline = mount({
    pinFooter: true,
    itemCount: 7,
    initialTop: 200,
    initialHeight: 500,
  });
  const { scroll, layout } = timeline;
  try {
    expect(scroll.scrollHeight).toBe(700);
    expect(scroll.scrollTop).toBe(200);
    layout.width = 480;
    layout.height = 800;
    layout.renderedScrollHeight = 800; // The browser clamps before the narrower rows lay out.
    scroll.scrollTop = 0;
    flushSync(() => scroll.dispatchEvent(new Event('scroll')));
    timeline.reportFooter();
    layout.renderedScrollHeight = 1400;
    await vi.advanceTimersByTimeAsync(TWO_FRAMES_MS);
    expect(timeline.followLatestRows).toHaveBeenCalledOnce();
    expect(scroll.scrollHeight).toBe(1400);
    expect(scroll.scrollTop).toBe(600);
  } finally {
    timeline.unmount();
  }
});

it('follows the live end when a fitting thread starts scrolling during the panel commit', async () => {
  const timeline = mount({ pinFooter: true, itemCount: 6, threadId: 'ferry-log' });
  const { scroll, layout } = timeline;
  try {
    scroll.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(scroll.scrollTop).toBe(0);
    expect(scroll.scrollHeight).toBe(scroll.clientHeight);

    timeline.commit(() => {
      // With reduced motion the panel takes its full width before the ledger's layout effect.
      layout.width = 510;
      layout.renderedScrollHeight = 1100;
    });
    timeline.reportFooter();
    expect(timeline.followLatestRows).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(TWO_FRAMES_MS);
    expect(scroll.scrollTop).toBe(500);
  } finally {
    timeline.unmount();
  }
});

it('records the new width during a smooth scroll without restoring the old offset', () => {
  const timeline = mount({ initialTop: 1000 });
  try {
    const { virtualizer } = timeline.ledger;
    Object.assign(virtualizer, { scrollState: { phase: 'smooth' } });
    timeline.layout.width = 850;
    timeline.commit();
    timeline.scroll.scrollTop = 2500;
    timeline.scroll.dispatchEvent(new Event('scroll'));
    Object.assign(virtualizer, { scrollState: null });
    timeline.commit();
    expect(timeline.scroll.scrollTop).toBe(2500);
  } finally {
    timeline.unmount();
  }
});

it.each(['bare', 'below', 'above'] as const)(
  'keeps the reading line inside a spanning row when growth is %s',
  async (tallGrowth) => {
    const timeline = mount({ itemCount: 3, initialTop: 500, tallGrowth });
    const { scroll, layout } = timeline;
    const checkbox = scroll.querySelector('li');
    try {
      if (checkbox) expect(checkbox.getBoundingClientRect().top).toBe(0);
      // A header pointerdown and a paused reader before an OS resize both capture the old block.
      if (tallGrowth === 'above')
        document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      else await vi.advanceTimersByTimeAsync(SCROLL_QUIESCENCE_IDLE_MS + 1);
      layout.width = 480;
      timeline.commit();
      if (checkbox) expect(checkbox.getBoundingClientRect().top).toBe(0);
      expect(scroll.scrollTop).toBe(tallGrowth === 'above' ? 1100 : 500);
    } finally {
      timeline.unmount();
    }
  }
);

it('honors a last-row click when the browser grows the tail before measuring it', () => {
  const timeline = mount({ pinFooter: true, initialTop: 3400 });
  try {
    const button = timeline.scroll.querySelector('button')!;
    button.getBoundingClientRect = () => new DOMRect(0, 450, 80, 25);
    button.click();
    timeline.layout.width = 650;
    timeline.layout.renderedScrollHeight = 4400;
    timeline.reportFooter();
    expect(timeline.followLatestRows).not.toHaveBeenCalled();
  } finally {
    timeline.unmount();
  }
});

it.each(['last reply rewraps', 'new reply arrives', 'next resize after settling'] as const)(
  'keeps the checklist anchored when the %s',
  async (scenario) => {
    const timeline = mount({ tallGrowth: 'above', itemCount: 2, initialTop: 500 });
    const { scroll, layout } = timeline;
    try {
      const line = scroll.querySelector('li')!;
      expect(line.getBoundingClientRect().top).toBe(0);
      await vi.advanceTimersByTimeAsync(SCROLL_QUIESCENCE_IDLE_MS + 1);
      if (scenario === 'new reply arrives') {
        const oldHeight = scroll.scrollHeight;
        layout.itemCount += 1;
        timeline.commit();
        expect(scroll.scrollHeight).toBeGreaterThan(oldHeight);
      }
      layout.width = 480;
      // The last row can overflow the old sizer as soon as the browser rewraps it.
      if (scenario === 'last reply rewraps') layout.renderedScrollHeight = 1900;
      timeline.commit();
      expect(line.getBoundingClientRect().top).toBe(0);
      expect(scroll.scrollTop).toBe(1100);
      if (scenario === 'next resize after settling') {
        await vi.advanceTimersByTimeAsync(TWO_FRAMES_MS);
        // A splitter pause ends the session but is shorter than the normal scroll-idle delay.
        layout.width = 900;
        timeline.commit();
        expect(line.getBoundingClientRect().top).toBe(0);
        expect(scroll.scrollTop).toBe(500);
      }
    } finally {
      timeline.unmount();
    }
  }
);

it('discards the old block position if its own row grew before a width change', () => {
  const timeline = mount({ tallGrowth: 'below', itemCount: 3, initialTop: 500 });
  const { scroll, layout, ledger } = timeline;
  try {
    const measuredHeight = 1199;
    flushSync(() => ledger.virtualizer.resizeItem(1, measuredHeight));
    const line = scroll.querySelector('li')!;
    let growth = 0;
    line.getBoundingClientRect = () => new DOMRect(0, 555 + growth - scroll.scrollTop, 80, 22);
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(line.getBoundingClientRect().top).toBe(55);

    // Opening a disclosure above the checklist moves it without scrolling or changing width.
    growth = 1200;
    flushSync(() => ledger.virtualizer.resizeItem(1, measuredHeight + growth));
    expect(line.getBoundingClientRect().top).toBe(1255);
    expect(scroll.scrollTop).toBe(500);

    layout.width = 510;
    timeline.commit();
    expect(scroll.scrollTop).toBe(500);
  } finally {
    timeline.unmount();
  }
});

it('keeps a measured row mounted when it shrinks past the old block offset', () => {
  const timeline = mount({ tallGrowth: 'shrink' });
  const { scroll, layout } = timeline;
  const { virtualizer: v } = timeline.ledger;
  try {
    flushSync(() => v.resizeItem(1, 5400));
    scroll.scrollTop = 4100;
    flushSync(() => scroll.dispatchEvent(new Event('scroll')));
    const tile = scroll.querySelector('[data-index="1"]')!;
    const line = tile.querySelector('li')!;
    expect(line.getBoundingClientRect().top).toBe(0);
    tile.getBoundingClientRect = () =>
      new DOMRect(0, 100 - scroll.scrollTop, 100, layout.width < 950 ? 5400 : 1800);
    v.elementsCache.set('ferry-log-1', tile);
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));

    layout.width = 1000;
    timeline.reportWidth();
    timeline.commit();
    expect(v.getVirtualItems()).toContainEqual(expect.objectContaining({ index: 1, size: 1800 }));
    expect(line.isConnected).toBe(true);
    expect(line.getBoundingClientRect().top).toBe(0);
    expect(scroll.scrollTop).toBe(900);
  } finally {
    timeline.unmount();
  }
});

it.each([
  { intent: 'start', initialTop: 0, writable: true, target: 0 },
  { intent: 'row', initialTop: 2005, writable: true, target: 3605 },
  { intent: 'live-end', initialTop: 3400, writable: true, target: 6600 },
  { intent: 'live-end', initialTop: 3400, writable: false, target: 6600 },
])(
  'keeps a same-edge estimate rebuild under $intent width ownership (writable=$writable)',
  ({ intent, initialTop, writable, target }) => {
    // This live-end fixture has no content outside its sizer.
    const timeline = mount({ initialTop, initialListTop: intent === 'live-end' ? 0 : 25 });
    const { virtualizer } = timeline.ledger;
    try {
      if (intent === 'start') {
        // The DOM is at the start, but core may still track a deeper layout offset.
        virtualizer.scrollOffset = 300;
      }
      if (!writable) Object.defineProperty(virtualizer, '_canWriteScroll', { value: () => false });
      const coreSetOptions = virtualizer.setOptions;
      const rebuild = vi.fn();
      vi.spyOn(virtualizer, 'setOptions').mockImplementation((options) => {
        const changedEstimates = virtualizer.options.getItemKey !== options.getItemKey;
        coreSetOptions(options);
        if (changedEstimates)
          rebuild(hasPendingVirtualizerAnchor(virtualizer), readVirtualizerHoldOffset(virtualizer));
      });

      timeline.layout.width = 480;
      timeline.commit();
      // Observe setOptions before the reflow plan can clear a write or apply its own hold.
      expect(rebuild).toHaveBeenCalledExactlyOnceWith(false, 0);
      expect(timeline.scroll.scrollTop + readVirtualizerHoldOffset(virtualizer)).toBe(target);
      timeline.commit();
      expect(virtualizer.options.anchorTo).toBe('end');
    } finally {
      timeline.unmount();
    }
  }
);

it.each([
  { anchor: 'clipped paragraph', initialTop: 1000, wideTop: 320 },
  { anchor: 'visible paragraph', initialTop: 920, wideTop: 205 },
  { anchor: 'clicked link', initialTop: 920, wideTop: 205 },
])(
  'keeps the reading offset instead of following a $anchor out of a fold',
  ({ anchor, initialTop, wideTop }) => {
    const timeline = mount({ itemCount: 3, initialHeight: 360 });
    const { scroll, layout, ledger } = timeline;
    try {
      flushSync(() => {
        ledger.virtualizer.resizeItem(0, initialTop + 7);
        ledger.virtualizer.resizeItem(1, 220);
        ledger.virtualizer.resizeItem(2, 800);
      });
      scroll.style.scrollPaddingTop = '120px';
      scroll.scrollTop = initialTop;
      flushSync(() => scroll.dispatchEvent(new Event('scroll')));

      const tile = scroll.querySelector<HTMLElement>('[data-index="1"]')!;
      const fold = document.createElement('div');
      fold.dataset.expanded = 'false';
      const first = document.createElement('p');
      first.textContent = 'Check the ferry fenders.';
      const second = document.createElement('p');
      const link = document.createElement('a');
      link.textContent = 'Log the tide at the outer pier.';
      second.append(link);
      fold.append(first, second);
      tile.append(fold);
      const rect = (topAtRest: number, height: number) =>
        new DOMRect(0, topAtRest + initialTop - scroll.scrollTop, layout.width, height);
      tile.getBoundingClientRect = () => rect(32, 220);
      fold.getBoundingClientRect = () => rect(72, 180);
      first.getBoundingClientRect = () => rect(100, 90);
      second.getBoundingClientRect = () => rect(wideTop + (layout.width === 510 ? 100 : 0), 40);
      link.getBoundingClientRect = second.getBoundingClientRect;
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      if (anchor === 'clicked link') link.click();

      layout.width = 510;
      timeline.commit();
      expect(second.getBoundingClientRect().top).toBeGreaterThan(
        fold.getBoundingClientRect().bottom
      );
      expect(scroll.scrollTop).toBe(initialTop);
      expect(first.getBoundingClientRect().top).toBe(100);
    } finally {
      timeline.unmount();
    }
  }
);

it.each(['rect residual', 'subpixel width', 'Threads reorder', 'publication shift'] as const)(
  'anchors a held inline link through %s',
  async (scenario) => {
    const subpixelWidth = scenario === 'subpixel width';
    const reorders = scenario === 'Threads reorder';
    const initialTop = 1730;
    const timeline = mount({
      initialTop,
      initialWidth: subpixelWidth ? 480.25 : 480,
      latestAtTop: reorders,
    });
    const { layout, scroll, ledger } = timeline;
    const v = ledger.virtualizer;
    try {
      Object.defineProperty(v, '_canWriteScroll', { value: () => false });
      const adjust = vi.spyOn(v as unknown as HeldCore, 'applyScrollAdjustment');
      const tile = scroll.querySelector<HTMLElement>('[data-index="10"]')!;
      const link = document.createElement('a');
      link.textContent = 'Harbor tide chart';
      tile.append(link);
      const start = () => Number(tile.dataset.start);
      const initialStart = start();
      const topAtRest = layout.listTop + initialStart - initialTop;
      const wrap = subpixelWidth ? 24.125 : 24;
      const rowTop = () => {
        const drawn = layout.listTop + start() - scroll.scrollTop;
        if (scenario === 'rect residual' && start() !== initialStart)
          return Math.ceil(drawn) + 1 / 64;
        if (layout.rowOrder) return topAtRest - wrap; // The reordered rect is still stale.
        return Math.round(drawn);
      };
      const inset = () =>
        28 +
        (layout.width < 480 ? wrap : 0) +
        (scenario === 'publication shift' && start() !== initialStart ? 12.125 : 0);
      tile.getBoundingClientRect = () => new DOMRect(0, rowTop(), layout.width, 180);
      link.getBoundingClientRect = () => new DOMRect(0, rowTop() + inset(), 80, 20);
      const anchorY = link.getBoundingClientRect().top;
      link.click();

      layout.width = subpixelWidth ? 479.875 : 479;
      if (subpixelWidth) {
        expect(scroll.clientWidth).toBe(480);
        timeline.reportWidth();
        await Promise.resolve(); // The observer schedules an in-row correction before paint.
      } else timeline.commit();
      expect(v.measurementsCache[10]?.size).toBe(180);
      expect(adjust.mock.calls).toEqual(
        scenario === 'publication shift' ? [[24], [12.125]] : [[wrap]]
      );
      let expectedHold = scenario === 'publication shift' ? 36.125 : wrap;
      expect(readVirtualizerHoldOffset(v)).toBe(expectedHold);

      if (reorders) {
        layout.rowOrder = Array.from({ length: layout.itemCount }, (_, index) => index);
        [layout.rowOrder[10], layout.rowOrder[12]] = [12, 10];
        v.elementsCache.set('ferry-log-10', tile);
        timeline.commit();
        expect(tile.dataset.index).toBe('12');
        expect(adjust.mock.calls).toEqual([[24], [360]]);
        expectedHold += 360;
      }
      expect(scroll.scrollTop).toBe(initialTop);
      expect(readVirtualizerHoldOffset(v)).toBe(expectedHold);
      const item = v.measurementsCache[Number(tile.dataset.index)]!;
      expect(start()).toBe(item.start - expectedHold);
      expect(layout.listTop + item.start + inset() - (scroll.scrollTop + expectedHold)).toBe(
        anchorY
      );
    } finally {
      timeline.unmount();
    }
  }
);

it.each(['frozen sizer', 'shrunk sizer with footer', 'viewport floor with footer'] as const)(
  'banks the live end once with a held %s and releases it after settling',
  async (scenario) => {
    const footer = scenario === 'frozen sizer' ? 0 : 200;
    const initialTop = 3400 + footer;
    const timeline = mount({ initialTop, initialListTop: 0, footer });
    const { layout, scroll, ledger, widthReflow } = timeline;
    const v = ledger.virtualizer;
    let writable = false;
    try {
      // Use the real core release; jsdom doesn't implement scrolling by scrollTo.
      Object.defineProperty(scroll, 'scrollTo', {
        value: ({ top }: ScrollToOptions) => {
          scroll.scrollTop = top ?? 0;
        },
      });
      const core = v as unknown as HeldCore;
      const adjust = vi.spyOn(core, 'applyScrollAdjustment');
      Object.defineProperty(v, '_canWriteScroll', { value: () => writable });
      layout.width = 650;
      if (scenario === 'frozen sizer') layout.renderedInnerHeight = 7200;
      timeline.commit();
      expect(scroll.scrollTop).toBe(initialTop);
      expect(readVirtualizerHoldOffset(v)).toBe(3200);
      expect(adjust.mock.calls).toEqual([[3200]]);
      expect(widthReflow.isActive?.()).toBe(true);

      let target = initialTop + 3200;
      if (footer) {
        // Change the viewport without committing. Settle must use current layout, not the old bottom.
        layout.height = scenario === 'viewport floor with footer' ? 4500 : 700;
        if (layout.height === 4500) {
          layout.renderedScrollHeight = layout.height;
          scroll.scrollTop = 0;
        } else {
          layout.renderedScrollHeight = 7400; // Stale scrollHeight despite the shrunk sizer.
        }
        target = 7200 + footer - layout.height;
      }
      await vi.advanceTimersByTimeAsync(TWO_FRAMES_MS);
      expect(widthReflow.isActive?.()).toBe(false);
      expect(scroll.scrollTop + readVirtualizerHoldOffset(v)).toBe(target);
      expect(adjust).toHaveBeenCalledTimes(footer ? 2 : 1);

      writable = true;
      layout.renderedInnerHeight = undefined;
      layout.renderedScrollHeight = undefined;
      flushSync(() => core._flushHoldIfReady(true));
      expect(readVirtualizerHoldOffset(v)).toBe(0);
      expect(scroll.scrollTop).toBe(target);
    } finally {
      timeline.unmount();
    }
  }
);

it('lets a held reflow settle and hand back the live end without either follow pin clearing it', async () => {
  const timeline = mount({
    pinFooter: true,
    pinLiveEnd: true,
    initialTop: 3400,
    initialListTop: 0,
  });
  const { layout, scroll, ledger, widthReflow, followLatestRows } = timeline;
  const v = ledger.virtualizer;
  const core = v as unknown as HeldCore;
  let writable = false;
  try {
    Object.defineProperty(v, '_canWriteScroll', { value: () => writable });
    const repin = vi.spyOn(v, 'scrollToIndex');
    const adjust = vi.spyOn(core, 'applyScrollAdjustment');
    layout.acceptsScrollWrites = false; // Inertia prevents the live-end command from landing.
    layout.width = 650;
    layout.height = 550;
    timeline.reportFooter();
    timeline.commit();
    expect(readVirtualizerHoldOffset(v)).toBe(3250);
    expect(followLatestRows).toHaveBeenCalledOnce();
    expect(repin).not.toHaveBeenCalled();
    expect(scroll.scrollTop).toBe(3400);

    layout.height = 500;
    await vi.advanceTimersByTimeAsync(TWO_FRAMES_MS);
    expect(widthReflow.isActive?.()).toBe(false);
    expect(adjust.mock.calls).toEqual([[3250], [50]]);
    expect(readVirtualizerHoldOffset(v)).toBe(3300);
    expect(repin).not.toHaveBeenCalled();

    writable = true;
    layout.acceptsScrollWrites = true;
    flushSync(() => core._flushHoldIfReady(true));
    expect(readVirtualizerHoldOffset(v)).toBe(0);
    expect(scroll.scrollTop).toBe(6700);
    timeline.commit();
    expect(repin).toHaveBeenCalled();
    expect(scroll.scrollTop).toBe(6700);
  } finally {
    timeline.unmount();
  }
});

it.each([
  { headerHeight: 0, contentOffset: 0, expected: 0 },
  { headerHeight: 170, contentOffset: 30, expected: 100 },
])(
  'counts the $headerHeight px above the list, not flex-end alignment slack',
  async ({ headerHeight, contentOffset, expected }) => {
    const timeline = mount({
      itemCount: 4,
      initialHeight: 1000,
      footer: 50,
      endAligned: { headerHeight, contentOffset },
    });
    const { layout, scroll, ledger } = timeline;
    const v = ledger.virtualizer;
    try {
      expect(scroll.scrollHeight).toBe(1000);
      expect(timeline.innerRect().top).toBe(550); // Both short lists flex-align at the same baseline.
      Object.defineProperty(v, '_canWriteScroll', { value: () => false });
      const adjust = vi.spyOn(v as unknown as HeldCore, 'applyScrollAdjustment');
      layout.renderedInnerHeight = 400;
      layout.width = 650;
      timeline.commit();
      expect(v.measurementsCache.at(-1)?.end).toBe(800);
      await vi.advanceTimersByTimeAsync(TWO_FRAMES_MS);
      expect(scroll.scrollTop).toBe(0);
      expect(readVirtualizerHoldOffset(v)).toBe(expected);
      expect(adjust.mock.calls).toEqual(expected ? [[expected]] : []);
    } finally {
      timeline.unmount();
    }
  }
);

it('includes the sticky thread header in the held live end after it sticks', async () => {
  const timeline = mount({ threadId: 'harbor', initialTop: 3550, stickyHeaderHeight: 150 });
  const { layout, scroll, ledger, widthReflow } = timeline;
  const v = ledger.virtualizer;
  try {
    const inner = ledger.virtualInnerRef.current!;
    expect(inner.previousElementSibling?.getBoundingClientRect().top).toBe(0);
    expect(inner.getBoundingClientRect().top).toBe(-3400);
    expect(scroll.scrollHeight - scroll.clientHeight).toBe(3550);

    Object.defineProperty(v, '_canWriteScroll', { value: () => false });
    layout.width = 650;
    timeline.commit();
    await vi.advanceTimersByTimeAsync(TWO_FRAMES_MS);

    expect(widthReflow.isActive?.()).toBe(false);
    expect(scroll.scrollTop).toBe(3550);
    expect(scroll.scrollTop + readVirtualizerHoldOffset(v)).toBe(6750);
    expect(v.scrollOffset).toBe(6750);
  } finally {
    timeline.unmount();
  }
});

it.each([
  { itemCount: 9, initialTop: 0, hold: 0 },
  { itemCount: 20, initialTop: 300, hold: 16 },
])(
  'clamps a held inline anchor to the unshifted scroll range of an end-aligned room with $itemCount rows',
  async ({ itemCount, initialTop, hold }) => {
    const timeline = mount({
      itemCount,
      initialTop,
      initialHeight: 1024,
      endAligned: { headerHeight: 0, contentOffset: 0 },
    });
    const { layout, scroll, ledger, widthReflow } = timeline;
    const v = ledger.virtualizer;
    try {
      const tile = scroll.querySelector<HTMLElement>('[data-index="5"]')!;
      const link = document.createElement('a');
      link.textContent = 'Harbor tide chart';
      tile.append(link);
      tile.getBoundingClientRect = () =>
        new DOMRect(0, timeline.innerRect().top + Number(tile.dataset.start), layout.width, 100);
      link.getBoundingClientRect = () =>
        new DOMRect(0, tile.getBoundingClientRect().top + (layout.width === 900 ? 12 : 28));
      const anchorY = link.getBoundingClientRect().top;
      link.click();
      Object.defineProperty(v, '_canWriteScroll', { value: () => false });
      const adjust = vi.spyOn(v as unknown as HeldCore, 'applyScrollAdjustment');
      layout.width = 850;
      timeline.commit();
      await vi.advanceTimersByTimeAsync(TWO_FRAMES_MS);

      expect(widthReflow.isActive?.()).toBe(false);
      expect(scroll.scrollTop).toBe(initialTop);
      expect(readVirtualizerHoldOffset(v)).toBe(hold);
      expect(adjust.mock.calls).toEqual(hold ? [[hold]] : []);
      expect(link.getBoundingClientRect().top).toBe(anchorY + 16 - hold);
    } finally {
      timeline.unmount();
    }
  }
);

it('rearms live follow when the footer observes a held rewrap after the reader wheels to latest', async () => {
  const timeline = mount({
    pinFooter: true,
    pinLiveEnd: true,
    initialTop: 3400,
    initialListTop: 0,
  });
  const { layout, scroll, ledger, widthReflow } = timeline;
  const v = ledger.virtualizer;
  const core = v as unknown as HeldCore;
  let writable = false;
  try {
    scroll.dispatchEvent(new Event('wheel'));
    const repin = vi.spyOn(v, 'scrollToIndex');
    timeline.commit();
    expect(repin).not.toHaveBeenCalled();
    expect(scroll.scrollTop).toBe(scroll.scrollHeight - scroll.clientHeight);

    Object.defineProperty(v, '_canWriteScroll', { value: () => writable });
    layout.acceptsScrollWrites = false;
    layout.width = 650;
    timeline.reportFooter();
    timeline.commit();
    expect(repin).not.toHaveBeenCalled();
    expect(readVirtualizerHoldOffset(v)).toBe(3200);

    await vi.advanceTimersByTimeAsync(TWO_FRAMES_MS);
    expect(widthReflow.isActive?.()).toBe(false);
    writable = true;
    layout.acceptsScrollWrites = true;
    flushSync(() => core._flushHoldIfReady(true));
    expect(scroll.scrollTop).toBe(6600);
    expect(readVirtualizerHoldOffset(v)).toBe(0);

    flushSync(() => v.resizeItem(39, 360));
    timeline.commit();
    expect(scroll.scrollHeight - scroll.clientHeight).toBe(6780);
    expect(scroll.scrollTop).toBe(6780);
  } finally {
    timeline.unmount();
  }
});
