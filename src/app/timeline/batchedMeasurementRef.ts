import type { Virtualizer } from '@tanstack/react-virtual';
import { flushSync } from 'react-dom';

/**
 * Pass attached rows to `measure` immediately; scan detached nodes once after
 * React removes them.
 */
export const createBatchedMeasurementRef = <T extends Element>(
  measure: (node: T | null) => void
) => {
  let cleanupQueued = false;
  return (node: T | null) => {
    if (node !== null) {
      measure(node);
      return;
    }
    // virtual-core's null ref scans every cached element. React detaches refs
    // before DOM deletion, so per-row scans are both repeated and premature.
    if (cleanupQueued) return;
    cleanupQueued = true;
    queueMicrotask(() => {
      cleanupQueued = false;
      measure(null);
    });
  };
};

// virtual-core keeps a programmatic scroll's target private and limits
// measurement to rows near that target while it runs.
type ProgrammaticScroll = { scrollState: { toEnd?: boolean } | null };
type SmoothScrollGuard = { shouldMeasureDuringScroll?: (index: number) => boolean };
type ResizeBatch = { notify?: boolean; sync: boolean };
type BatchedResizeVirtualizer = {
  _resizeBatch?: ResizeBatch | null;
  _holdOffset?: number;
  _wheelTimer?: number | null;
  observer?: { observe: (el: Element) => void; unobserve: (el: Element) => void };
  notify?: (sync: boolean) => void;
  _noteClampMax?: () => void;
  _flushHoldIfReady?: (sync: boolean) => void;
  _retryClampedAdjustment?: () => void;
};

const flushResizeBatch = (
  internal: BatchedResizeVirtualizer,
  batch: ResizeBatch,
  flush: boolean
) => {
  const notify = internal.notify;
  if (!batch.notify || typeof notify !== 'function') return;
  if (flush && !batch.sync) flushSync(() => notify.call(internal, false));
  else notify.call(internal, batch.sync);
  internal._noteClampMax?.();
  internal._flushHoldIfReady?.(true);
  internal._retryClampedAdjustment?.();
};

/** Coalesce a measurement pass without changing its caller's before-paint policy. */
const batchResize = (
  internal: BatchedResizeVirtualizer,
  resize: () => void,
  flush = false,
  batch: ResizeBatch = { sync: false }
) => {
  if (typeof internal.notify !== 'function' || internal._resizeBatch) {
    if (flush) flushSync(resize);
    else resize();
    return;
  }
  internal._resizeBatch = batch;
  try {
    resize();
  } finally {
    internal._resizeBatch = null;
    flushResizeBatch(internal, batch, flush);
  }
};

/**
 * Gives the mounted rows the height they have in the layout of now, the size virtual-core's row
 * observer measures from its entry, so that observer's report of the same pass changes nothing.
 * During a smooth scroll virtual-core owns, only the rows its own observer measures then, those
 * near the scroll's target: the new size of a row far from it must not move the target.
 * `beforeRow` runs before each row takes its size.
 */
export const measureMountedRows = <T extends Element>(
  virtualizer: Pick<Virtualizer<Element, T>, 'elementsCache' | 'indexFromElement' | 'resizeItem'>,
  beforeRow: () => void
): void => {
  const internal = virtualizer as SmoothScrollGuard & BatchedResizeVirtualizer;
  const measurements: [number, number][] = [];
  virtualizer.elementsCache.forEach((row) => {
    const index = virtualizer.indexFromElement(row);
    if (!row.isConnected || internal.shouldMeasureDuringScroll?.(index) === false) return;
    measurements.push([index, Math.round(row.getBoundingClientRect().height)]);
  });
  if (measurements.length === 0) return;
  measurements.sort(([left], [right]) => left - right);
  batchResize(internal, () => {
    measurements.forEach(([index, size]) => {
      beforeRow();
      virtualizer.resizeItem(index, size);
    });
  });
};

/**
 * virtual-core measures an attached row at rest or during a programmatic
 * scroll. During a reader's scroll it waits for ResizeObserver, whose update
 * renders after the browser has painted, so a row taller than its estimate is
 * drawn over the next row.
 *
 * Rows attached during a scroll are measured in a microtask instead: after
 * React has flushed the synchronous updates their own mount queued (a
 * first-pass collapse check, for example), but before the browser paints.
 * The synchronous flush commits the corrected offsets in that same paint.
 *
 * A new row attached at rest is read again in that microtask. virtual-core
 * measures it in the ref, before those updates, and returns that cached size
 * for every later mount, so a row that unmounts before ResizeObserver reports
 * it would keep its first-pass height.
 */
export const createScrollMountMeasurement = <T extends Element>(
  virtualizer: Virtualizer<HTMLDivElement, T>
) => {
  const internal = virtualizer as unknown as BatchedResizeVirtualizer;
  const attached = new Set<T>();
  let pending: ResizeBatch = { sync: false };
  let queued = false;
  const programmaticScroll = () => {
    const state = (virtualizer as unknown as ProgrammaticScroll).scrollState;
    return !!state && !state.toEnd;
  };
  // virtual-core's default measurement without its cached-size shortcut.
  const readSize = (node: T) => {
    const element = node as unknown as HTMLElement;
    return virtualizer.options.horizontal ? element.offsetWidth : element.offsetHeight;
  };
  const measureAttached = () => {
    queued = false;
    const nodes = Array.from(attached);
    attached.clear();
    const batch = pending;
    pending = { sync: false };
    if (virtualizer.scrollElement === null) return;
    // A programmatic scroll started by the same commit owns measurement now.
    if (programmaticScroll()) {
      flushResizeBatch(internal, batch, true);
      return;
    }
    // Read every mounted row's size before writing into virtual-core so layout reads
    // never interleave with scroll adjustments or synchronous re-renders.
    const measurements: [index: number, size: number, hasBox: boolean][] = [];
    nodes.forEach((node) => {
      if (!node.isConnected) return;
      const index = virtualizer.indexFromElement(node);
      if (index < 0 || index >= virtualizer.options.count) return;
      const size = readSize(node);
      const hasBox =
        size > 0 || (typeof node.getClientRects === 'function' && node.getClientRects().length > 0);
      measurements.push([index, size, hasBox]);
    });
    if (measurements.length === 0 && !batch.notify) return;
    batchResize(
      internal,
      () =>
        measurements.forEach(([index, size, hasBox]) => {
          const key = virtualizer.options.getItemKey(index);
          virtualizer.resizeItem(index, size);
          // Equal sizes need no layout update, but the ledger must know this was a real row.
          if (
            hasBox &&
            !virtualizer.options.useCachedMeasurements &&
            !virtualizer.itemSizeCache.has(key)
          )
            virtualizer.itemSizeCache.set(key, size);
        }),
      true,
      batch
    );
  };
  const queueMeasurement = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(measureAttached);
  };
  const measureInRef = (node: T) => {
    if (typeof internal.notify !== 'function' || internal._resizeBatch)
      return virtualizer.measureElement(node);
    // Keep registration and the initial size synchronous, but never force another
    // commit from each ref when smaller rows expose more unmeasured rows.
    // Core uses sync to refresh positions after an earlier scroll adjustment in this pass.
    internal._resizeBatch = pending;
    try {
      virtualizer.measureElement(node);
    } finally {
      internal._resizeBatch = null;
      if (pending.notify) queueMeasurement();
    }
  };
  return (node: T | null) => {
    if (!node) return virtualizer.measureElement(node);
    if (programmaticScroll()) return measureInRef(node);
    // A remounted row keeps its cached size without forcing layout;
    // ResizeObserver reports any later change.
    const index = virtualizer.indexFromElement(node);
    const isNew =
      index >= 0 &&
      index < virtualizer.options.count &&
      !virtualizer.itemSizeCache.has(virtualizer.options.getItemKey(index));
    if (!isNew) return measureInRef(node);
    // Queue this before a synchronous resize requests its own before-paint render.
    queueMeasurement();
    attached.add(node);
    // During a live wheel gesture or held prepend, isScrolling can time out to false while
    // scrollTop sits at 0. Register with elementsCache and ResizeObserver without an unbatched
    // synchronous resizeItem per row so measureAttached measures all new rows once in _resizeBatch.
    // At rest (and during scrollToEnd), let virtual-core measure synchronously in the ref so
    // opening pins and layout effects see measured heights before the microtask runs.
    if ((internal._holdOffset || internal._wheelTimer != null) && internal.observer) {
      const key = virtualizer.options.getItemKey(index);
      const prevNode = virtualizer.elementsCache.get(key);
      if (prevNode !== node) {
        if (prevNode) internal.observer.unobserve(prevNode);
        internal.observer.observe(node);
        virtualizer.elementsCache.set(key, node);
      }
    } else {
      measureInRef(node);
    }
  };
};
