// @vitest-environment jsdom
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { useVirtualizer, type Virtualizer } from '@tanstack/react-virtual';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createBatchedMeasurementRef, createScrollMountMeasurement } from './batchedMeasurementRef';
import { useHeldRowsLayout } from './timelineLiveEnd';
import { useTimelineScrollLedgerController } from './timelineScrollLedgerController';

type Harness = {
  virtualizer?: Virtualizer<HTMLDivElement, HTMLDivElement>;
  setCount?: (count: number) => void;
};

const ROW_HEIGHT = 80;
const ESTIMATE = 50;

function List({ harness }: { harness: Harness }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [count, setCount] = useState(1);
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count,
    estimateSize: () => ESTIMATE,
    getScrollElement: () => scrollRef.current,
    observeElementRect: (_instance, callback) => callback({ width: 390, height: 844 }),
    observeElementOffset: (_instance, callback) => callback(0, false),
    scrollToFn: () => undefined,
  });
  const measureRef = useMemo(
    () => createBatchedMeasurementRef(createScrollMountMeasurement(virtualizer)),
    [virtualizer]
  );
  harness.virtualizer = virtualizer;
  harness.setCount = setCount;
  return (
    <div ref={scrollRef}>
      {virtualizer.getVirtualItems().map((item) => (
        <div
          key={item.key}
          ref={measureRef}
          data-index={item.index}
          data-testid={`row-${item.index}`}
          style={{ position: 'absolute', top: item.start }}
        />
      ))}
    </div>
  );
}

let root: Root | undefined;
let container: HTMLDivElement;

beforeEach(() => {
  // Outside act(), React schedules ordinary updates the way a browser does.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}

      unobserve() {}

      disconnect() {}
    }
  );
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(ROW_HEIGHT);
  container = document.createElement('div');
  document.body.append(container);
});

afterEach(() => {
  flushSync(() => root?.unmount());
  root = undefined;
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('commits corrected offsets for rows mounted during a scroll before the next task', async () => {
  const harness: Harness = {};
  root = createRoot(container);
  flushSync(() => root?.render(<List harness={harness} />));
  // The first row mounted at rest, where virtual-core measures it itself.
  expect(harness.virtualizer?.itemSizeCache.get(0)).toBe(ROW_HEIGHT);

  harness.virtualizer!.isScrolling = true;
  flushSync(() => harness.setCount?.(3));
  const row = (index: number) =>
    container.querySelector<HTMLElement>(`[data-testid="row-${index}"]`);
  // Rows attached during the scroll still sit at their estimates.
  expect(row(2)?.style.top).toBe(`${ROW_HEIGHT + ESTIMATE}px`);

  // One microtask later the measured offsets are already in the DOM, before
  // a scheduled render (which runs after the browser paints) could commit them.
  await Promise.resolve();
  expect(row(2)?.style.top).toBe(`${ROW_HEIGHT * 2}px`);
});

it('gives opening pins a synchronous size and flushes the settled offsets only once', async () => {
  let firstHeight = ROW_HEIGHT;
  const settledHeight = ROW_HEIGHT + 30;
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
    this: HTMLElement
  ) {
    return this.dataset.index === '0' ? firstHeight : ROW_HEIGHT;
  });
  container.scrollTo = vi.fn();
  const commits: (number | undefined)[] = [];
  let ledger!: ReturnType<typeof useTimelineScrollLedgerController>;
  const getScrollElement = () => container;
  function ListAtRest() {
    ledger = useTimelineScrollLedgerController({
      roomId: '!room:example.org',
      itemCount: 2,
      getScrollElement,
      estimateSize: () => ESTIMATE,
      getItemKey: (index) => index,
    });
    const secondStart = ledger.virtualizer.getVirtualItems()[1]?.start;
    useLayoutEffect(() => {
      commits.push(secondStart);
    });
    return <div data-index={0} />;
  }
  root = createRoot(container);
  flushSync(() => root?.render(<ListAtRest />));
  commits.length = 0;
  const { virtualizer, measureElement } = ledger;
  virtualizer.scrollRect = { width: 390, height: ROW_HEIGHT };
  virtualizer.scrollOffset = 0;
  const attachNotify = vi.spyOn(virtualizer.options, 'onChange');
  measureElement(container.querySelector('[data-index="0"]'));
  expect(virtualizer.itemSizeCache.get(0)).toBe(ROW_HEIGHT);
  expect(ledger.unrenderedRowMove()).toBe(true);
  expect(attachNotify).not.toHaveBeenCalled();
  firstHeight = settledHeight;

  await Promise.resolve();
  await Promise.resolve();
  expect(commits).toEqual([settledHeight]);
});

it('settles a long run of hidden rows revealed by collapsing a tall reply', async () => {
  const count = 130;
  const getScrollElement = () => container;
  const getItemKey = (index: number) => index;
  const estimateSize = () => 2000;
  let firstHeight = 1800;
  Object.assign(container, { scrollTo: vi.fn() });
  Object.defineProperties(container, { clientWidth: { value: 390 }, clientHeight: { value: 600 } });
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
    this: HTMLElement
  ) {
    if (this.dataset.index === '0') return firstHeight;
    if (this.dataset.index === '1') return 1500;
    return this.dataset.index === String(count - 1) ? ROW_HEIGHT : 0;
  });
  function Thread() {
    const [, update] = useState(0);
    const forceRender = useCallback(() => update((n) => n + 1), []);
    const ledger = useTimelineScrollLedgerController({
      roomId: 'harbor',
      threadId: 'ferry-log',
      itemCount: count,
      getScrollElement,
      estimateSize,
      getItemKey,
    });
    const { virtualItems, listHeight } = useHeldRowsLayout({
      ledger,
      itemCount: count,
      contentRef: ledger.virtualInnerRef,
      latestAtTop: false,
      startAligned: false,
      forceRender,
    });
    return (
      <div ref={ledger.virtualInnerRef} style={{ height: listHeight }}>
        {virtualItems.map((row) => (
          <div
            key={row.key}
            ref={ledger.measureElement}
            data-index={row.index}
            style={{ top: row.start }}
          >
            {row.index === 0 && (
              <button
                type="button"
                onClick={() => {
                  firstHeight = 40;
                  ledger.virtualizer.resizeItem(0, firstHeight);
                }}
              >
                Collapse
              </button>
            )}
          </div>
        ))}
      </div>
    );
  }
  const onUncaughtError = vi.fn<(error: unknown) => void>();
  root = createRoot(container, { onUncaughtError });
  flushSync(() => root?.render(<Thread />));
  await Promise.resolve();
  expect(container.querySelectorAll('[data-index]')).toHaveLength(2);

  // Each zero-height measurement opens another slot in the thread's pixel buffer.
  flushSync(() => container.querySelector('button')!.click());
  expect(onUncaughtError.mock.calls.map(([error]) => String(error))).toEqual([]);
  for (let pass = 0; pass < count; pass++) await Promise.resolve();
  expect(container.querySelectorAll('[data-index]')).toHaveLength(count);
  expect(container.querySelector<HTMLElement>(`[data-index="${count - 1}"]`)?.style.top).toBe(
    '1540px'
  );
  expect(container.firstElementChild).toHaveProperty('style.height', '1620px');
  expect(onUncaughtError).not.toHaveBeenCalled();
});
