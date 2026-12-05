// @vitest-environment jsdom
import { useLayoutEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { useHeldRowsLayout } from './timelineLiveEnd';
import { useTimelineScrollLedgerController } from './timelineScrollLedgerController';

type Rect = { width: number; height: number };
type Instance = {
  scrollElement: object;
  elementsCache: Map<number, Element>;
  indexFromElement: (row: Element) => number;
  resizeItem: (index: number, size: number) => void;
};
type Options = {
  measureElement: (
    element: Element,
    entry: ResizeObserverEntry | undefined,
    instance: object
  ) => number;
  observeElementRect: (instance: Instance, onRect: (rect: Rect) => void) => void;
};
type Correction = (
  item: { key: number; start: number; end: number; index: number },
  delta: number,
  instance: { scrollOffset: number; itemSizeCache: Map<number, number> }
) => boolean;

/* eslint-disable @typescript-eslint/no-unnecessary-type-assertion -- the types do not check without them */
const virtualizer = vi.hoisted(() => ({
  itemSizeCache: new Map<string, number>(),
  options: undefined as unknown,
  reportRect: undefined as unknown,
  setOptions: () => {},
  shouldAdjustScrollPositionOnItemSizeChange: undefined as unknown,
  getVirtualItems: () => virtualizer.measurementsCache.slice(0, 1),
  getTotalSize: (): number => 4000,
  measurementsCache: Array.from({ length: 40 }, (_, index) => ({
    key: index,
    index,
    start: index * 100,
    end: (index + 1) * 100,
    size: 100,
  })),
  getMeasurements: () => virtualizer.measurementsCache,
}));
/* eslint-enable @typescript-eslint/no-unnecessary-type-assertion */

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: (options: unknown) => {
    virtualizer.options = options;
    return virtualizer;
  },
  measureElement: () => 0,
  // As virtual-core: it reads the rect once itself, then its observer reports.
  observeElementRect: (_instance: unknown, onRect: (rect: Rect) => void) => {
    onRect({ width: 700, height: 800 });
    virtualizer.reportRect = onRect;
  },
}));

/**
 * The ledger of a room of 40 rows whose reader is at the newest one, the commits it rendered, and
 * whether each took its rows as wrapped anew.
 * - `reportRows` is one report of virtual-core's row observer: the newest row, 22 px taller.
 * - `reportScrollArea` is one report of its observer of the scroll area, whose width is `width`.
 *   `mountedRowPx` is the height of the one mounted row, the newest, which virtual-core has at 22.
 */
const mount = (history = false) => {
  // Outside act(), React schedules ordinary updates the way a browser does.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  const layout = { width: 700, mountedRowPx: 22 };
  const scrollElement = document.createElement('div');
  scrollElement.scrollTop = 3400;
  Object.defineProperties(scrollElement, {
    clientWidth: { get: () => Math.round(layout.width) },
    clientHeight: { value: 600 },
    scrollHeight: { value: history ? 4400 : 4000 },
  });
  scrollElement.getBoundingClientRect = () => ({ width: layout.width, top: 0 }) as DOMRect;
  const getScrollElement = () => scrollElement;
  const commits: boolean[] = [];
  const inRowReport: boolean[] = [];
  const heldLists: (readonly [held: boolean, height: string, rows: number])[] = [];
  const forceRender = vi.fn();
  function Harness({
    afterCommit,
    itemCount,
  }: {
    afterCommit?: ((rerender: () => void) => void) | undefined;
    itemCount: number;
  }) {
    const [, setTick] = useState(0);
    const rerender = () => setTick((n) => n + 1);
    const controller = useTimelineScrollLedgerController({
      estimateSize: () => 100,
      getItemKey: (index) => index,
      getScrollElement,
      itemCount,
      roomId: '!room:example.org',
    });
    const rewrapped = controller.unrenderedRewrap();
    const reported = controller.unrenderedInRowReport();
    const { listHeight, listHeightHeld, virtualItems } = useHeldRowsLayout({
      ledger: controller,
      itemCount,
      contentRef: controller.virtualInnerRef,
      latestAtTop: true,
      startAligned: true,
      forceRender: () => {
        forceRender();
        rerender();
      },
    });
    useLayoutEffect(() => {
      commits.push(rewrapped);
      inRowReport.push(reported);
      const inner = controller.virtualInnerRef.current!;
      heldLists.push([listHeightHeld, inner.style.height, inner.childElementCount]);
      afterCommit?.(rerender);
    });
    return (
      <div ref={controller.virtualInnerRef} style={{ height: listHeight }}>
        {virtualItems.map(({ key }) => (
          <div key={key} />
        ))}
      </div>
    );
  }
  const root = createRoot(document.createElement('div'));
  const commit = (afterCommit?: (rerender: () => void) => void, itemCount = 40) =>
    flushSync(() => root.render(<Harness afterCommit={afterCommit} itemCount={itemCount} />));
  commit();
  const options = virtualizer.options as Options;
  const correct = (row: { end: number; index: number }, delta: number): boolean =>
    (virtualizer.shouldAdjustScrollPositionOnItemSizeChange as Correction)(
      { key: row.index, start: row.end - 100, ...row },
      delta,
      {
        scrollOffset: scrollElement.scrollTop,
        itemSizeCache: new Map([[row.index, 100]]),
      }
    );
  // The observer's callback returns, and the microtasks it queued run before the paint.
  const callbackReturns = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };
  const mountedRow = {
    isConnected: true,
    getBoundingClientRect: () => ({ height: layout.mountedRowPx }),
  } as unknown as Element;
  const resized: [number, number][] = [];
  let cachedRowPx = 22;
  const instance: Instance = {
    scrollElement,
    elementsCache: new Map([[39, mountedRow]]),
    indexFromElement: () => 39,
    // As virtual-core: a row at a new size asks whether to correct the scroll position.
    resizeItem: (index, size) => {
      resized.push([index, size]);
      if (size !== cachedRowPx)
        expect(correct({ end: 4000, index }, size - cachedRowPx)).toBe(false);
      cachedRowPx = size;
    },
  };
  options.observeElementRect(instance, () => {});
  const reportRect = virtualizer.reportRect as (rect: Rect) => void;
  const reportScrollArea = async () => {
    reportRect({ width: Math.round(layout.width), height: 800 });
    await callbackReturns();
  };
  const measure = () => options.measureElement(mountedRow, {} as ResizeObserverEntry, instance);
  const reportRows = async (row = { end: 4000, index: 39 }) => {
    measure();
    expect(correct(row, 22)).toBe(false);
    await callbackReturns();
  };
  commits.length = 0;
  inRowReport.length = 0;
  heldLists.length = 0;
  return {
    callbackReturns,
    commit,
    commits,
    inRowReport,
    correct,
    forceRender,
    heldLists,
    layout,
    measure,
    reportRows,
    reportScrollArea,
    resized,
    unmount: () => flushSync(() => root.unmount()),
  };
};

it('renders rows that wrapped anew at the new height when the rows are reported first', async () => {
  const { commits, layout, reportRows, reportScrollArea, unmount } = mount();
  // The newest row grows on its own (an image loads): no row moves, and nothing renders.
  await reportRows();
  expect(commits).toEqual([]);

  // A splitter narrows the room: the rows wrap anew in the layout that resized the scroll area,
  // and the browser reports both in one pass, the rows first.
  layout.width = 640;
  await reportRows();
  expect(commits).toEqual([true]);
  await reportScrollArea();

  // Rows that change size on their own in a later pass of that frame did not wrap anew.
  await reportRows();
  expect(commits).toEqual([true]);
  unmount();
});

it('measures the rows itself when the scroll area is reported first', async () => {
  const { commits, layout, reportRows, reportScrollArea, resized, unmount } = mount();
  // The newest row wrapped to two lines in the layout that narrowed the scroll area.
  layout.width = 640;
  layout.mountedRowPx = 44;
  await reportScrollArea();
  expect(resized).toEqual([[39, 44]]);
  expect(commits).toEqual([true]);

  // The rows' observer reports that row in the same pass: virtual-core has its size already.
  // A row it reports in a later pass changed size on its own.
  await reportRows();
  expect(commits).toEqual([true]);
  unmount();
});

it('leaves the list alone for rows reported in a later pass than the scroll area', async () => {
  const { commits, layout, reportRows, reportScrollArea, resized, unmount } = mount();
  // The scroll area narrows and no mounted row changes height with it.
  layout.width = 640;
  await reportScrollArea();
  expect(resized).toEqual([[39, 22]]);
  expect(commits).toEqual([]);

  // A row measured in a later pass of the same frame, before any animation frame: a list that
  // changed size there would leave the observers of the scroll content unreported.
  await reportRows();
  expect(commits).toEqual([]);
  unmount();
});

it('sees a new width that crosses no whole pixel', async () => {
  const { commits, layout, reportRows, reportScrollArea, unmount } = mount();
  // 0.2 px narrower, at the same rounded width: a word no longer fits its line.
  layout.width = 699.90625;
  await reportRows();
  expect(commits).toEqual([true]);
  await reportScrollArea();
  layout.width = 700.109375;
  layout.mountedRowPx = 44;
  await reportScrollArea();
  expect(commits).toEqual([true, true]);
  unmount();
});

it('hands all size corrections in a width reflow to the row anchor', async () => {
  const {
    callbackReturns,
    commits,
    correct,
    layout,
    measure,
    reportRows,
    reportScrollArea,
    unmount,
  } = mount(true);
  // Two rows above the reader change height. The session, not individual resizes, will
  // correct the offset after both of the new heights have committed.
  layout.width = 640;
  measure();
  expect(correct({ end: 3000, index: 20 }, 22)).toBe(false);
  measure();
  expect(correct({ end: 2900, index: 19 }, -22)).toBe(false);
  await callbackReturns();
  expect(commits).toEqual([true]);
  await reportScrollArea();

  // A row in view grows alone in a later pass: the list keeps its height in that render.
  await reportRows({ end: 3900, index: 38 });
  expect(commits).toEqual([true, false]);
  unmount();
});

it('tells a size the rows observer reported from one set outside of its report', async () => {
  const { callbackReturns, correct, inRowReport, reportRows, unmount } = mount();
  // A row in view grows in a report of the rows' observer: the render before the paint runs in
  // the browser's ResizeObserver loop, where the list keeps its height.
  await reportRows({ end: 3900, index: 38 });
  expect(inRowReport).toEqual([true]);

  // A row measured as it mounts is sized outside of that loop: the render may resize the list.
  await vi.waitFor(() => expect(inRowReport).toEqual([true, false]));
  expect(correct({ end: 3900, index: 38 }, 22)).toBe(false);
  await callbackReturns();
  expect(inRowReport).toEqual([true, false, false]);
  unmount();
});

it('takes a size set without a measurement as not wrapped anew', async () => {
  const { callbackReturns, commits, correct, layout, measure, unmount } = mount();
  // A row of one line is reported with the new width and keeps its size: virtual-core asks for
  // no correction.
  layout.width = 640;
  measure();
  await callbackReturns();

  // A fold then sets a row's size itself, with no report of any observer, before the scroll
  // area's observer is called.
  expect(correct({ end: 3900, index: 38 }, 22)).toBe(false);
  await callbackReturns();
  expect(commits).toEqual([false]);
  unmount();
});

it('does not attribute an explicit resize in a row-observer commit to that observer', async () => {
  const { callbackReturns, commit, commits, correct, inRowReport, layout, measure, unmount } =
    mount(true);
  try {
    // A rewrap is still an observer measurement, but does not keep the list held.
    layout.width = 640;
    const row = { end: 3900, index: 38 };
    measure();
    correct(row, 22);
    measure(); // The last observer entry matches its cached size, so it asks for no correction.
    let resized = false;
    commit(() => {
      if (resized) return;
      resized = true;
      correct(row, 15);
    }); // A layout effect sets another size before RO returns.
    await callbackReturns();
    expect(inRowReport).toEqual([true, false]);
    expect(commits).toEqual([true, false]);
  } finally {
    unmount();
  }
});

it.each([
  { change: 'a row before the end grows', index: 38, held: true },
  { change: 'only the last row grows', index: 39 },
  { change: 'the item count changes', index: 38, itemCount: 41 },
  { change: 'a virtualizer anchor is pending', index: 38, pendingAnchor: true },
])(
  'holds the sizer and row set across nested commits only until a task can release it ($change)',
  async ({ index, held, itemCount, pendingAnchor }) => {
    const { callbackReturns, commit, correct, forceRender, heldLists, measure, unmount } = mount();
    const total = vi.spyOn(virtualizer, 'getTotalSize').mockReturnValue(4050);
    const items = vi
      .spyOn(virtualizer, 'getVirtualItems')
      .mockReturnValue(virtualizer.measurementsCache.slice(0, 2));
    const internal = virtualizer as typeof virtualizer & { pendingScrollAnchor?: object };
    if (pendingAnchor) internal.pendingScrollAnchor = {};
    try {
      measure();
      correct({ end: (index + 1) * 100, index }, 50);
      let nested = false;
      commit((rerender) => {
        if (nested || itemCount !== undefined) return;
        nested = true;
        rerender();
      }, itemCount);
      const released = [false, '4050px', 2];
      const duringReport = held ? [true, '4000px', 1] : released;
      const expectedCommits = itemCount === undefined ? [duringReport, duringReport] : [released];
      expect(heldLists).toEqual(expectedCommits);
      expect(forceRender).not.toHaveBeenCalled();

      await callbackReturns();
      expect(heldLists).toEqual(expectedCommits);
      expect(forceRender).not.toHaveBeenCalled();

      if (held) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        await vi.waitFor(() => expect(heldLists).toEqual([duringReport, duringReport, released]));
        expect(forceRender).not.toHaveBeenCalled();
      }
    } finally {
      unmount();
      delete internal.pendingScrollAnchor;
      total.mockRestore();
      items.mockRestore();
    }
  }
);
