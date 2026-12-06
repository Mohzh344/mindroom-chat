import type { VirtualItem, Virtualizer } from '@tanstack/react-virtual';
import { isScrollNearBottom } from '../event-store/timeline/timelineScrollUtils';

type VirtualItemKey = VirtualItem['key'];
type RowMeasurement = Pick<VirtualItem, 'key' | 'index' | 'start' | 'end' | 'size'>;
type ScrollGeometry = Pick<HTMLElement, 'scrollTop' | 'scrollHeight' | 'clientHeight'>;

// The browser can round a fractional layout position when it reports the top edge.
export const TOP_EDGE_TOLERANCE_PX = 2;
export const COLLAPSED_MESSAGE_SELECTOR = '[data-expanded="false"]';
export const widthChangedFrom = (previous: number, next: number) =>
  previous > 0 && next > 0 && previous !== next;
export const bottomOffset = ({ scrollHeight, clientHeight }: Omit<ScrollGeometry, 'scrollTop'>) =>
  Math.max(0, scrollHeight - clientHeight);

export const measureUnshiftedListLayout = (
  v: Pick<Virtualizer<HTMLDivElement, Element>, 'measurementsCache' | 'options'>,
  scroll: HTMLElement,
  inner: HTMLElement
) => {
  // Mirror virtual-core's single-lane layout size without its rendered hold or sizer clamp.
  const { paddingStart, paddingEnd, scrollMargin } = v.options;
  const last = v.measurementsCache.at(-1);
  const listHeight = Math.max(0, (last ? last.end - scrollMargin : paddingStart) + paddingEnd);
  const { clientHeight } = scroll;
  const content = inner.parentElement;
  if (!content) return { listTop: 0, maxScroll: Math.max(0, listHeight - clientHeight) };

  const { justifyContent, paddingTop, paddingBottom } = getComputedStyle(content);
  const padTop = Number.parseFloat(paddingTop) || 0;
  const padBottom = Number.parseFloat(paddingBottom) || 0;
  const contentRect = content.getBoundingClientRect();
  const at = inner.getBoundingClientRect();
  // Use the content box to count a sticky header's in-flow space, not its pinned rect.
  const contentScrollTop = content === scroll ? scroll.scrollTop : 0;
  let before = Math.max(0, at.top - contentRect.top - padTop + contentScrollTop);
  if (justifyContent === 'flex-end' && scroll.scrollTop === 0) {
    // At the top of an end-aligned list, the first child shares the list's alignment slack.
    const first = inner.previousElementSibling && content.firstElementChild;
    before = first ? Math.max(0, at.top - first.getBoundingClientRect().top) : 0;
  }
  const lastSibling = inner.nextElementSibling && content.lastElementChild;
  const after = lastSibling
    ? Math.max(0, lastSibling.getBoundingClientRect().bottom - at.bottom)
    : 0;
  const contentTop =
    content === scroll
      ? 0
      : scroll.scrollTop + contentRect.top - scroll.getBoundingClientRect().top;
  // The held-end spacer, if present, is outside the content box and does not contribute.
  const contentHeight = contentTop + padTop + before + listHeight + after + padBottom;
  const maxScroll = Math.max(0, contentHeight - clientHeight);
  // End alignment follows the sizer's rendered height. Recover the slack without the hold.
  const slack = justifyContent === 'flex-end' ? Math.max(0, clientHeight - contentHeight) : 0;
  return { listTop: contentTop + padTop + slack + before, maxScroll };
};

type VirtualizerInternals = {
  getMeasurements?: () => VirtualItem[];
  pendingMin?: number | null;
  itemSizeCacheVersion?: number;
  _holdOffset?: number;
  _canWriteScroll?: () => boolean;
  _liveClassificationOffset?: () => number | null;
  applyScrollAdjustment?: (delta: number) => boolean;
  pendingScrollAnchor?: unknown;
  scrollState?: { phase?: string } | null;
  notify?: (sync: boolean) => void;
};

export const asInternals = (virtualizer: unknown): VirtualizerInternals | undefined =>
  (virtualizer as VirtualizerInternals | null | undefined) ?? undefined;

export const canWriteScroll = (virtualizer: unknown): boolean =>
  asInternals(virtualizer)?._canWriteScroll?.() !== false;

export const hasSmoothScroll = (virtualizer: unknown) =>
  asInternals(virtualizer)?.scrollState?.phase?.startsWith('smooth');

export const readVirtualizerHoldOffset = (virtualizer: unknown): number =>
  asInternals(virtualizer)?._holdOffset ?? 0;

type ElementAnchor = {
  element: Element;
  rowKey: VirtualItemKey;
  viewportY: number;
  scrollTop: number;
};

export type VisibleBlockAnchor = ElementAnchor & { rowSize: number };
export type PendingClickAnchor = ElementAnchor & { rowIndex: number; scrollHeight: number };

const isElementAnchorValid = (
  anchor: ElementAnchor | undefined,
  preScrollTop: number
): anchor is ElementAnchor =>
  !!anchor?.element.isConnected && Math.abs(anchor.scrollTop - preScrollTop) <= 1;

export const isPendingClickAnchorValid = (
  anchor: PendingClickAnchor | undefined,
  geometry: ScrollGeometry
): anchor is PendingClickAnchor =>
  isElementAnchorValid(anchor, geometry.scrollTop) &&
  Math.abs(anchor.scrollHeight - geometry.scrollHeight) <= 1 &&
  anchor.viewportY >= 0 &&
  anchor.viewportY <= geometry.clientHeight;

export type WidthReflowSession =
  | { kind: 'live-end'; settled: boolean }
  | { kind: 'start'; settled: boolean }
  | {
      kind: 'row';
      key: VirtualItemKey;
      index: number;
      offsetInRow: number;
      anchorY: number;
      element?: Element;
      clickOwned?: true;
      settled: boolean;
    };

export const pinsTop = (session: WidthReflowSession | undefined, latestAtTop: boolean) =>
  session?.kind === 'start' || (session?.kind === 'live-end' && latestAtTop);

/** Find the first nonempty row reaching past the anchor line, without rebuilding the cache. */
export function findMeasurementAtOffset(
  measurements: readonly RowMeasurement[],
  offset: number
): RowMeasurement | undefined {
  let low = 0;
  let high = measurements.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (measurements[mid]!.end <= offset) low = mid + 1;
    else high = mid;
  }
  while (low < measurements.length && measurements[low]!.size <= 0) low += 1;
  return measurements[low];
}

const findRow = (measurements: readonly RowMeasurement[], key: VirtualItemKey, index: number) => {
  const indexed = measurements[index];
  return indexed?.key === key ? indexed : measurements.find((item) => item.key === key);
};

export const solveWidthReflowElementOffset = (
  session: Extract<WidthReflowSession, { kind: 'row' }>,
  v: Pick<Virtualizer<HTMLDivElement, Element>, 'measurementsCache' | 'elementsCache'>,
  inner: HTMLElement,
  element: Element,
  elementTop: number,
  listTop: number
): number | undefined => {
  const item = findRow(v.measurementsCache, session.key, session.index);
  const row = (item && v.elementsCache.get(item.key)) ?? element.closest('[data-index]');
  if (!item || !row?.isConnected || !inner.contains(row) || !row.contains(element))
    return undefined;
  // The row and link share the same hold transform; only their local gap survives.
  const offsetInRow = elementTop - row.getBoundingClientRect().top;
  return Math.max(0, listTop + item.start + offsetInRow - session.anchorY);
};

export function findWidthReflowRow(
  measurements: readonly RowMeasurement[],
  line: number,
  readableHeight: number
) {
  const first = findMeasurementAtOffset(measurements, line);
  if (!first) return undefined;
  // A row starting just above the line is still the boundary the reader is looking at.
  if (first.start >= line - TOP_EDGE_TOLERANCE_PX) return { item: first, offsetInRow: 0 };
  const next = findMeasurementAtOffset(measurements, first.end);
  if (next && next.start - line < Math.max(1, readableHeight) / 2)
    return { item: next, offsetInRow: 0 };
  return { item: first, offsetInRow: line - first.start };
}

/** Read DOM geometry only before a width change and only within the one tall reading row. */
export function findVisibleBlockInRow(rowEl: Element, scrollEl: HTMLElement, headerInset: number) {
  const viewport = scrollEl.getBoundingClientRect();
  const row = rowEl.getBoundingClientRect();
  const line = Math.max(viewport.top + headerInset, row.top);
  const rowBottom = Math.min(viewport.bottom, row.bottom);
  let intersecting: { element: Element; viewportY: number } | undefined;
  for (const element of rowEl.querySelectorAll(
    'p, li, tr, h1, h2, h3, h4, h5, h6, pre, blockquote, hr'
  )) {
    // A block can move under the fold's clip even when the row stays the same height.
    const clip = element.closest(COLLAPSED_MESSAGE_SELECTOR);
    if (clip && rowEl.contains(clip)) continue;
    // Chromium can report nonzero boxes in a closed details body; only its first summary shows.
    const closedBody = element.closest('details:not([open]) > :not(summary:first-of-type)');
    if (closedBody && rowEl.contains(closedBody.parentElement)) continue;
    const { top, bottom } = element.getBoundingClientRect();
    if (bottom <= top || rowBottom <= line || bottom <= line + 1 || top >= rowBottom) continue;
    const block = { element, viewportY: top - viewport.top };
    if (top >= line - 1) return block;
    intersecting ??= block;
  }
  return intersecting;
}

export function captureWidthReflowSession({
  measurements,
  pendingClickAnchor,
  visibleBlockAnchor,
  latestAtTop,
  scrollTop: preScrollTop,
  holdOffset = 0,
  scrollHeight,
  clientHeight: preClientHeight,
  wasNearBottom = isScrollNearBottom({
    scrollTop: preScrollTop,
    scrollHeight,
    clientHeight: preClientHeight,
  }),
  listTop,
  headerInset,
}: ScrollGeometry & {
  measurements: readonly RowMeasurement[];
  pendingClickAnchor?: PendingClickAnchor;
  visibleBlockAnchor?: VisibleBlockAnchor;
  holdOffset?: number;
  wasNearBottom?: boolean;
  latestAtTop: boolean;
  listTop: number;
  headerInset: number;
}): WidthReflowSession | undefined {
  const row = ({ key, index }: RowMeasurement, offsetInRow: number, anchorY: number) =>
    ({ kind: 'row', key, index, offsetInRow, anchorY, settled: false }) as const;
  const elementRow = (item: RowMeasurement, anchor: ElementAnchor) => ({
    ...row(
      item,
      anchor.scrollTop + holdOffset + anchor.viewportY - listTop - item.start,
      anchor.viewportY
    ),
    element: anchor.element,
  });
  if (
    isPendingClickAnchorValid(pendingClickAnchor, {
      scrollTop: preScrollTop,
      scrollHeight,
      clientHeight: preClientHeight,
    })
  ) {
    const { rowKey, rowIndex } = pendingClickAnchor;
    const item = findRow(measurements, rowKey, rowIndex) ?? measurements[rowIndex];
    if (item) return { ...elementRow(item, pendingClickAnchor), clickOwned: true };
  }
  // On a short scrollable list, zero is the start even inside the bottom-follow threshold.
  const wasAtStart = preScrollTop <= 0 && scrollHeight > preClientHeight;
  const atLiveEnd = latestAtTop ? preScrollTop <= 1 : wasNearBottom && !wasAtStart;
  if (atLiveEnd) return { kind: 'live-end', settled: false };
  if (preScrollTop <= 0) return { kind: 'start', settled: false };
  const logicalTop = preScrollTop + holdOffset;
  const readingRow = findWidthReflowRow(
    measurements,
    logicalTop + headerInset - listTop,
    preClientHeight - headerInset
  );
  if (!readingRow) return undefined;
  const { item, offsetInRow } = readingRow;
  if (
    offsetInRow > 0 &&
    visibleBlockAnchor?.rowKey === item.key &&
    Math.abs(visibleBlockAnchor.rowSize - item.size) <= 1 &&
    isElementAnchorValid(visibleBlockAnchor, preScrollTop)
  )
    return elementRow(item, visibleBlockAnchor);
  return row(item, offsetInRow, listTop + item.start + offsetInRow - logicalTop);
}

export function solveWidthReflowOffset(
  session: Extract<WidthReflowSession, { kind: 'row' }>,
  measurements: readonly RowMeasurement[],
  listTop: number
): number | undefined {
  const item = findRow(measurements, session.key, session.index);
  if (!item) return undefined;
  // Keep the element's row mounted so the layout effect can locate it after rewrapping.
  const offset = session.element
    ? Math.min(session.offsetInRow, Math.max(0, item.size - 1))
    : session.offsetInRow;
  return Math.max(0, listTop + item.start + offset - session.anchorY);
}

export function evictOffscreenItemSizes(
  itemSizeCache: Map<VirtualItemKey, number>,
  elementsCache: ReadonlyMap<VirtualItemKey, Element>
): number {
  const before = itemSizeCache.size;
  for (const key of itemSizeCache.keys()) {
    if (!elementsCache.has(key)) itemSizeCache.delete(key);
  }
  return before - itemSizeCache.size;
}
