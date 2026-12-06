import {
  useCallback,
  useEffect,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from 'react';
import { flushSync } from 'react-dom';
import {
  defaultRangeExtractor,
  measureElement as measureRowElement,
  observeElementRect,
  useVirtualizer,
  type Range,
  type ReactVirtualizer,
  type VirtualItem,
  type Virtualizer,
} from '@tanstack/react-virtual';
import { threadScrollRange } from './threadScrollRange';
import { readTopInset, readVisibleTopInset } from '../ui/styles/threadHeaderInset';
import {
  createBatchedMeasurementRef,
  createScrollMountMeasurement,
  measureMountedRows,
} from './batchedMeasurementRef';
import { planRoomLedgerRender, type RoomLedgerAnchor } from './roomScrollLedger';
import { STATUS_BAR_SCROLL_TOP_EVENT } from '../native/statusBarTapScroll';
import { listShrinkAfterResize, pastEndCorrection } from './timelineListShrink';
import { useWidthReflowAnchor, type WidthReflowControl } from './useWidthReflowAnchor';
import {
  asInternals,
  canWriteScroll,
  readVirtualizerHoldOffset,
  widthChangedFrom,
} from './widthReflowAnchor';

export type { WidthReflowControl } from './useWidthReflowAnchor';
export { canWriteScroll, readVirtualizerHoldOffset } from './widthReflowAnchor';

type VirtualItemKey = VirtualItem['key'];

type RowReport = {
  fromObserver: boolean;
  visibleInset?: { scroll: HTMLElement; top: number };
  activePass: number;
  held: boolean;
  releaseTimer: ReturnType<typeof setTimeout> | null;
};

const cancelRowReportRelease = (tx: RowReport) => {
  if (tx.releaseTimer === null) return;
  clearTimeout(tx.releaseTimer);
  tx.releaseTimer = null;
};

export type TimelineScrollLedgerControllerOptions = {
  /**
   * The room's rows keep the reader's rows still when rows land above them: in the Threads view
   * sorted by last reply, newest first, whose top is the room's latest end. Asked whenever the
   * reader's row is recorded; a reader it answers false for (at the latest end) sees new rows
   * arrive.
   */
  anchorRoomRows?: () => boolean;
  estimateSize: (index?: number) => number;
  getItemKey: (index: number) => VirtualItemKey;
  getScrollElement: () => HTMLDivElement | null;
  itemCount: number;
  widthReflowRef?: RefObject<WidthReflowControl>;
  /** Whether the room's newest row sits at index 0 (Threads view sorted newest-first). */
  latestAtTop?: boolean;
  roomId: string;
  threadId?: string;
  opensAtLatest?: boolean;
  /** Keep thread virtual item 0 (Load Older) mounted while scrolled down. */
  pinThreadLeadingItem?: boolean;
  /** Stable leading items before prepended content (`anchorTo: 'end'`). */
  anchorSkipLeading?: number;
  /** Whether older history can still prepend above item 0 (keeps clamped negative holds). */
  canLoadOlder?: boolean;
  automaticFill?: {
    geometryReader: MutableRefObject<() => string | undefined>;
  };
};

export type TimelineScrollLedgerController = {
  holdThreadBannerResize: (deltaPx: number, scrollTop: number) => void;
  measureElement: (node: Element | null) => void;
  /** Applied upward measurement corrections, including those whose rows already rendered. */
  readMeasurementCorrectionPx: () => number;
  /** Whether a row changed size in place and the rows after it are not rendered at their new places yet. */
  unrenderedRowMove: () => boolean;
  /**
   * Whether rows that are not rendered at their new sizes yet changed size as the scroll area's
   * width changed: the render that shows them may give the list its new height before the paint.
   */
  unrenderedRewrap: () => boolean;
  /**
   * Whether a size that is not rendered yet came from the rows' observer: the render that shows it
   * before the paint then runs in the browser's ResizeObserver loop.
   */
  unrenderedInRowReport: () => boolean;
  /** Whether the ledger owns releasing a held ResizeObserver commit. */
  rowReportHoldActive: () => boolean;
  virtualInnerRef: RefObject<HTMLDivElement | null>;
  virtualizer: ReactVirtualizer<HTMLDivElement, Element>;
};

export const hasPendingVirtualizerAnchor = (virtualizer: unknown): boolean =>
  Boolean(asInternals(virtualizer)?.pendingScrollAnchor);

/**
 * Wheel holds release before explicit commands, but touch and overscroll holds can survive
 * even `cancelScroll()`. Clear those on jumps and pins so quiescence cannot shift the target.
 */
export const clearVirtualizerHoldOffset = (virtualizer: {
  cancelScroll: () => void;
  scrollElement?: { scrollTop: number } | null;
  scrollOffset?: number | null;
}): void => {
  const internal = asInternals(virtualizer);
  if (!internal?._holdOffset) return;
  internal._holdOffset = 0;
  if (virtualizer.scrollElement) virtualizer.scrollOffset = virtualizer.scrollElement.scrollTop;
  internal.notify?.(false);
};

/**
 * Owns the timeline virtualizer, its resize-observer rewrap coordination,
 * status-bar tap handling, and newest-first Threads-view row anchoring.
 */
export const useTimelineScrollLedgerController = ({
  anchorRoomRows,
  estimateSize,
  getItemKey,
  getScrollElement,
  itemCount,
  latestAtTop = false,
  roomId,
  threadId,
  opensAtLatest = false,
  pinThreadLeadingItem = false,
  anchorSkipLeading = 0,
  canLoadOlder = false,
  automaticFill,
  widthReflowRef,
}: TimelineScrollLedgerControllerOptions): TimelineScrollLedgerController => {
  const virtualInnerRef = useRef<HTMLDivElement>(null);
  const viewKey = `${roomId}|${threadId ?? ''}|${latestAtTop}`;
  const viewKeyRef = useRef(viewKey);
  const resettingView = viewKeyRef.current !== viewKey;
  const [, setCommitTick] = useState(0);
  const virtualizerRef = useRef<ReactVirtualizer<HTMLDivElement, Element>>(null!);
  const requestCommit = useCallback(() => setCommitTick((tick) => tick + 1), []);
  const { reflow, plan, commit } = useWidthReflowAnchor({
    getScrollElement,
    virtualInnerRef,
    virtualizerRef,
    latestAtTop,
    resettingView,
    widthReflowRef,
    requestCommit,
  });
  // Pricing for newest-first Threads-view reorders uses the previous committed cache.
  const anchorSizeCacheRef = useRef<Map<VirtualItemKey, number>>(undefined);

  const priceRoomRowForAnchor = useCallback(
    (key: VirtualItemKey, index: number): number =>
      anchorSizeCacheRef.current?.get(key) ?? estimateSize(index),
    [estimateSize]
  );

  // Anchored room rows (newest-first Threads view): rows a render puts above the reader's first
  // visible row shift scrollTop directly on commit so the reader keeps their place.
  const roomLedgerAnchorRef = useRef<RoomLedgerAnchor>(undefined);
  const anchoringRoomRows = !threadId && !!anchorRoomRows;
  const roomRowKeys = anchoringRoomRows
    ? Array.from({ length: itemCount }, (_, index) => getItemKey(index))
    : [];
  const roomAnchorDeltaPx =
    anchoringRoomRows && !resettingView
      ? planRoomLedgerRender(roomLedgerAnchorRef.current, roomRowKeys, priceRoomRowForAnchor)
      : 0;

  // A rewrap or height-only resize can change the pixel buffer without changing the visible indexes.
  const [viewportResizeTick, setViewportResizeTick] = useState(0);
  const observeThreadRectRef = useRef(!!threadId);
  useInsertionEffect(() => {
    observeThreadRectRef.current = !!threadId;
  }, [threadId]);
  // Resize the sizer before paint only in the RO pass that reports the scroll area's new
  // width. Its descendants can still be reported in a later pass without a loop error.
  // Either the scroll area's observer measures the rows, or the rows report first and see
  // the unrounded width the outer observer is about to report in this same pass.
  const reportedWidthRef = useRef<{ scrollElement: Element; width: number }>(undefined);
  const widthUnreportedRef = useRef<boolean>(undefined);
  const rowRewrappedRef = useRef(false);
  const unrenderedRewrapRef = useRef(false);
  const unrenderedInRowReportRef = useRef(false);
  const rowReportRef = useRef<RowReport>({
    fromObserver: false,
    activePass: 0,
    held: false,
    releaseTimer: null,
  });
  const enterPass = useCallback(() => {
    const tx = rowReportRef.current;
    tx.activePass += 1;
    cancelRowReportRelease(tx);
  }, []);
  const leavePass = useCallback(() => {
    const tx = rowReportRef.current;
    tx.activePass -= 1;
    if (tx.activePass !== 0 || !tx.held || tx.releaseTimer !== null) return;
    // The browser runs microtasks within ResizeObserver delivery. Resize the
    // sizer only in a new task, after those notifications have all finished.
    tx.releaseTimer = setTimeout(() => {
      tx.releaseTimer = null;
      if (tx.activePass === 0 && tx.held) {
        tx.held = false;
        requestCommit();
      }
    }, 0);
  }, [requestCommit]);
  useEffect(() => {
    const tx = rowReportRef.current;
    return () => cancelRowReportRelease(tx);
  }, []);
  // A row that changes size in view or wraps anew moves sibling rows or the list end, which
  // virtual-core renders in React's next task: render them in a microtask before paint instead.
  const unrenderedRowMoveRef = useRef(false);
  const renderRowMoveBeforePaint = useCallback(() => {
    if (unrenderedRowMoveRef.current) return;
    unrenderedRowMoveRef.current = true;
    queueMicrotask(() => {
      if (unrenderedRowMoveRef.current) {
        const inRowReport = unrenderedInRowReportRef.current;
        if (inRowReport) enterPass();
        try {
          flushSync(requestCommit);
        } finally {
          if (inRowReport) leavePass();
        }
      }
      unrenderedRewrapRef.current = false;
    });
  }, [enterPass, leavePass, requestCommit]);
  const measureRow = useCallback<typeof measureRowElement>(
    (element, entry, instance) => {
      const tx = rowReportRef.current;
      tx.fromObserver = !!entry;
      if (entry && tx.activePass === 0) {
        enterPass();
        queueMicrotask(() => {
          tx.fromObserver = false;
          tx.visibleInset = undefined;
          widthUnreportedRef.current = undefined;
          rowRewrappedRef.current = false;
          leavePass();
        });
      }
      const scrollElement = getScrollElement();
      if (entry && scrollElement && widthUnreportedRef.current === undefined) {
        const reported = reportedWidthRef.current;
        widthUnreportedRef.current =
          reported?.scrollElement === scrollElement &&
          widthChangedFrom(reported.width, scrollElement.getBoundingClientRect().width);
        if (widthUnreportedRef.current) reflow.ensure(scrollElement);
      }
      rowRewrappedRef.current = !!entry && !!widthUnreportedRef.current;
      return measureRowElement(element, entry, instance);
    },
    [enterPass, getScrollElement, leavePass, reflow]
  );
  const observeTimelineRect = useCallback(
    (
      instance: Virtualizer<HTMLDivElement, Element>,
      onRect: (rect: { width: number; height: number }) => void
    ) => {
      let previousHeight: number | undefined;
      // virtual-core reads the rect once itself, before its observer reports.
      let observing = false;
      const stop = observeElementRect(instance, (rect) => {
        const heightChanged = previousHeight !== rect.height;
        previousHeight = rect.height;
        let widthChanged = false;
        const { scrollElement } = instance;
        if (scrollElement) {
          const width = scrollElement.getBoundingClientRect().width;
          const reported = reportedWidthRef.current;
          reportedWidthRef.current = { scrollElement, width };
          widthChanged =
            reported?.scrollElement === scrollElement && widthChangedFrom(reported.width, width);
          if (observing && widthChanged) {
            reflow.ensure(scrollElement);
            // Not `measureRow`: without an entry it takes the row as not wrapped anew.
            measureMountedRows(instance, () => {
              rowReportRef.current.fromObserver = false;
              rowRewrappedRef.current = true;
            });
            rowRewrappedRef.current = false;
            // A block or inline link can move even when its row's measured height didn't.
            if (!unrenderedRowMoveRef.current && reflow.elementNeedsCorrection(scrollElement)) {
              unrenderedRewrapRef.current = true;
              renderRowMoveBeforePaint();
            }
          }
        }
        onRect(rect);
        if (observeThreadRectRef.current && (heightChanged || widthChanged))
          setViewportResizeTick((tick) => tick + 1);
      });
      observing = true;
      return stop;
    },
    [reflow, renderRowMoveBeforePaint]
  );
  // virtual-core caches the range by visible indexes, not by measured or estimated sizes.
  const sizeVersion = asInternals(virtualizerRef.current)?.itemSizeCacheVersion ?? 0;
  const rangeExtractor = useCallback(
    (range: Range): number[] => {
      void sizeVersion;
      void getItemKey;
      void viewportResizeTick;
      return virtualizerRef.current
        ? threadScrollRange(range, virtualizerRef.current, pinThreadLeadingItem)
        : defaultRangeExtractor(range);
    },
    [getItemKey, pinThreadLeadingItem, sizeVersion, viewportResizeTick]
  );
  // Oldest-first rooms/threads use upstream `anchorTo: 'end'` (`scrollEndThreshold: -1`; pin hooks
  // own bottom-following). Newest-first Threads view keeps `anchorTo: 'start'` + `roomScrollLedger`.
  const anchorToEnd = !!threadId || !latestAtTop;
  const previousOptions = virtualizerRef.current?.options;
  // The width session owns same-edge estimate rebuilds, including when core would bank a hold
  // instead of queuing a DOM write. Keep end anchoring for actual prepend/trim outside that case.
  const reflowRebuild =
    anchorToEnd &&
    reflow.getKind() !== undefined &&
    previousOptions?.count === itemCount &&
    previousOptions.getItemKey !== getItemKey &&
    itemCount > 0 &&
    previousOptions.getItemKey(0) === getItemKey(0) &&
    previousOptions.getItemKey(itemCount - 1) === getItemKey(itemCount - 1);
  const virtualizer = useVirtualizer<HTMLDivElement, Element>({
    count: itemCount,
    getScrollElement,
    estimateSize,
    overscan: 10,
    ...(anchorToEnd
      ? { anchorTo: reflowRebuild ? 'start' : 'end', scrollEndThreshold: -1, anchorSkipLeading }
      : {}),
    ...(threadId ? { rangeExtractor } : {}),
    ...(opensAtLatest && itemCount > 0
      ? {
          // Core calls this from getScrollOffset, after setOptions, and reuses its measurements.
          initialOffset: (instance: Virtualizer<HTMLDivElement, Element>) =>
            Math.max(
              0,
              instance.getTotalSize() -
                (getScrollElement()?.clientHeight ||
                  (typeof window !== 'undefined' ? window.innerHeight : 640))
            ),
        }
      : {}),
    observeElementRect: observeTimelineRect,
    measureElement: measureRow,
    // Stable across scroll renders; row or estimate changes invalidate virtual-core's cache.
    getItemKey,
  });
  virtualizerRef.current = virtualizer;
  const reflowPlan = plan(
    virtualizer,
    !(unrenderedInRowReportRef.current || rowReportRef.current.held) || unrenderedRewrapRef.current
  );
  useLayoutEffect(() => commit(virtualizer, reflowPlan));
  const reflowOwnsOffset = reflow.ownsOffset();
  const measureElement = useMemo(
    () => createBatchedMeasurementRef(createScrollMountMeasurement(virtualizer)),
    [virtualizer]
  );

  // Record the reader's row in newest-first Threads view at each commit and scroll.
  const roomLedgerViewRef = useRef<{
    keys: readonly (string | number | bigint)[];
    priceRow: RoomLedgerAnchor['priceRow'];
    listTop: number;
    inset: number;
  }>(undefined);
  const anchorRoomRowsRef = useRef(anchorRoomRows);
  useLayoutEffect(() => {
    anchorSizeCacheRef.current = virtualizer.itemSizeCache;
    anchorRoomRowsRef.current = anchorRoomRows;
    // Drop a clamped negative hold once at rest at the true start of the list (no older page left).
    const internal = asInternals(virtualizer);
    const { scrollElement } = virtualizer;
    if (
      !canLoadOlder &&
      scrollElement &&
      scrollElement.scrollTop <= 0 &&
      (internal?._holdOffset ?? 0) < 0 &&
      internal?._canWriteScroll?.() !== false &&
      internal?.scrollState?.phase !== 'smooth'
    )
      clearVirtualizerHoldOffset(virtualizer);
  });
  const anchorRoomLedgerAt = useCallback((scrollTop: number) => {
    const view = roomLedgerViewRef.current;
    if (!view || !anchorRoomRowsRef.current?.()) {
      roomLedgerAnchorRef.current = undefined;
      return;
    }
    const offset =
      scrollTop + readVirtualizerHoldOffset(virtualizerRef.current) + view.inset - view.listTop;
    const item = virtualizerRef.current.getVirtualItemForOffset(offset);
    const index = item && item.start <= offset ? item.index : undefined;
    const key = index === undefined ? undefined : view.keys[index];
    roomLedgerAnchorRef.current =
      index === undefined || key === undefined
        ? undefined
        : { key, index, keys: view.keys, priceRow: view.priceRow };
  }, []);
  useLayoutEffect(() => {
    if (!anchoringRoomRows || roomAnchorDeltaPx === 0 || reflowOwnsOffset) return;
    const scrollElement = getScrollElement();
    if (!scrollElement) return;
    const internal = asInternals(virtualizerRef.current);
    if (internal?._canWriteScroll?.() === false && internal.applyScrollAdjustment) {
      internal.applyScrollAdjustment.call(virtualizerRef.current, roomAnchorDeltaPx);
    } else {
      const nextTop = Math.max(0, scrollElement.scrollTop + roomAnchorDeltaPx);
      scrollElement.scrollTop = nextTop;
      virtualizerRef.current.scrollOffset = nextTop;
    }
    requestCommit();
  }, [anchoringRoomRows, getScrollElement, reflowOwnsOffset, requestCommit, roomAnchorDeltaPx]);
  useLayoutEffect(() => {
    const scrollElement = getScrollElement();
    const inner = virtualInnerRef.current;
    if (!anchoringRoomRows || !scrollElement?.clientWidth || !inner) {
      roomLedgerViewRef.current = undefined;
      roomLedgerAnchorRef.current = undefined;
      return;
    }
    roomLedgerViewRef.current = {
      keys: roomRowKeys,
      priceRow: priceRoomRowForAnchor,
      listTop: reflow.committedListTopRef.current,
      inset: readTopInset(scrollElement),
    };
    anchorRoomLedgerAt(scrollElement.scrollTop);
  });
  useEffect(() => {
    const scrollElement = getScrollElement();
    if (!scrollElement || !anchoringRoomRows) return undefined;
    const onScroll = () => anchorRoomLedgerAt(scrollElement.scrollTop);
    scrollElement.addEventListener('scroll', onScroll, { passive: true });
    return () => scrollElement.removeEventListener('scroll', onScroll);
  }, [anchorRoomLedgerAt, anchoringRoomRows, getScrollElement]);

  // The banner above a thread's rows changes height without a timeline commit (tags, resolution,
  // pins, wrapping). A reader in the rows keeps their row in place; a reader at the top stays.
  const holdThreadBannerResize = useCallback(
    (deltaPx: number, scrollTop: number) => {
      const scrollElement = getScrollElement();
      const inner = virtualInnerRef.current;
      if (!scrollElement || !inner || !threadId) return;
      const kind = reflow.getKind();
      if (kind === 'row') {
        // The banner writes its height in rAF, outside any observer or timeline commit.
        flushSync(requestCommit);
        return;
      }
      const listTop = reflow.syncListTop(scrollElement);
      if (kind === 'start' || scrollTop <= 0) return;
      if (listTop - scrollElement.scrollTop - deltaPx > readTopInset(scrollElement)) return;
      const virtualizer = virtualizerRef.current;
      const hold = readVirtualizerHoldOffset(virtualizer);
      if (!canWriteScroll(virtualizer)) {
        const live = scrollElement.scrollTop;
        const remaining = scrollTop + deltaPx - live;
        virtualizer.scrollOffset = live + hold;
        if (Math.abs(remaining) > 0.01) {
          asInternals(virtualizer)?.applyScrollAdjustment?.(remaining);
          flushSync(requestCommit);
        }
        return;
      }
      virtualizer.scrollOffset = reflow.writeTop(scrollElement, scrollTop + deltaPx) + hold;
    },
    [getScrollElement, reflow, requestCommit, threadId]
  );

  const measurementCorrectionPxRef = useRef(0);
  const readMeasurementCorrectionPx = useCallback(() => measurementCorrectionPxRef.current, []);
  const unrenderedRowMove = useCallback(
    () => unrenderedRowMoveRef.current || rowReportRef.current.held,
    []
  );
  const unrenderedRewrap = useCallback(() => unrenderedRewrapRef.current, []);
  const unrenderedInRowReport = useCallback(
    () => unrenderedInRowReportRef.current || rowReportRef.current.held,
    []
  );
  const rowReportHoldActive = useCallback(() => rowReportRef.current.held, []);
  const unrenderedRowMovesPxRef = useRef(0);
  useInsertionEffect(() => {
    const tx = rowReportRef.current;
    // An unchanged entry never calls the adjustment predicate. Don't carry its
    // provenance into explicit resizes in this commit's layout effects.
    if (tx.fromObserver) rowRewrappedRef.current = false;
    tx.fromObserver = false;
    // Sibling effects can commit again before the row report returns. Keep the sizer
    // and mounted range held across those commits, until the release task.
    if (
      tx.activePass > 0 &&
      unrenderedRowMoveRef.current &&
      unrenderedInRowReportRef.current &&
      !unrenderedRewrapRef.current
    ) {
      tx.held = true;
      cancelRowReportRelease(tx);
    }
    unrenderedRowMoveRef.current = false;
    unrenderedInRowReportRef.current = false;
    // The render that showed the rows wrapped anew has committed: a later one asks again.
    unrenderedRewrapRef.current = false;
    unrenderedRowMovesPxRef.current = 0;
  });

  useEffect(() => {
    const scrollElement = getScrollElement();
    if (!scrollElement) return undefined;
    const onStatusBarScrollTop = (event: Event) => {
      reflow.reset();
      event.preventDefault();
      const v = virtualizerRef.current;
      v.cancelScroll();
      clearVirtualizerHoldOffset(v);
      roomLedgerAnchorRef.current = undefined;
      if (typeof scrollElement.scrollTo === 'function') {
        scrollElement.scrollTo({ top: 0 });
      } else {
        scrollElement.scrollTop = 0;
      }
      v.scrollOffset = scrollElement.scrollTop;
      flushSync(requestCommit);
    };
    scrollElement.addEventListener(STATUS_BAR_SCROLL_TOP_EVENT, onStatusBarScrollTop);
    return () =>
      scrollElement.removeEventListener(STATUS_BAR_SCROLL_TOP_EVENT, onStatusBarScrollTop);
  }, [getScrollElement, reflow, requestCommit]);

  useLayoutEffect(() => {
    if (!automaticFill) return;
    automaticFill.geometryReader.current = () => {
      const root = getScrollElement();
      const inner = virtualInnerRef.current;
      const holdOffset = readVirtualizerHoldOffset(virtualizer);
      if (!root || !inner || holdOffset !== 0) return undefined;
      const items = virtualizer.getVirtualItems();
      if (items.some((item) => !virtualizer.itemSizeCache.has(item.key))) return undefined;
      return `${root.clientHeight}|${root.scrollTop}|${root.scrollHeight}|${items
        .map((item) => `${item.key}:${item.start}:${item.size}`)
        .join(',')}`;
    };
  }, [automaticFill, getScrollElement, virtualizer]);

  // Configure only the committed virtualizer; abandoned renders must not mutate it.
  useInsertionEffect(() => {
    if (resettingView) {
      viewKeyRef.current = viewKey;
      roomLedgerAnchorRef.current = undefined;
    }
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, delta, instance) => {
      const tx = rowReportRef.current;
      const fromObserver = tx.fromObserver;
      if (fromObserver) unrenderedInRowReportRef.current = true;
      tx.fromObserver = false;
      const rewrapped = rowRewrappedRef.current;
      rowRewrappedRef.current = false;
      if (rewrapped) unrenderedRewrapRef.current = true;
      if (reflow.ownsOffset()) {
        renderRowMoveBeforePaint();
        return false;
      }
      const internal = asInternals(instance);
      const holdOffset = readVirtualizerHoldOffset(instance);
      const offset = !hasPendingVirtualizerAnchor(instance)
        ? (internal?._liveClassificationOffset?.() ?? instance.scrollOffset ?? 0)
        : (instance.scrollOffset ?? 0);
      const { scrollElement } = instance;
      const listTop =
        scrollElement && reflow.readCommittedListTop(scrollElement, virtualInnerRef.current);
      let foldOffset = offset;
      if (scrollElement && listTop != null) {
        // Read computed padding once per row observer batch, not once per tile.
        const visibleTop =
          fromObserver && tx.visibleInset?.scroll === scrollElement
            ? tx.visibleInset.top
            : readVisibleTopInset(scrollElement);
        if (fromObserver) tx.visibleInset = { scroll: scrollElement, top: visibleTop };
        foldOffset += visibleTop - listTop;
      }
      const above = instance.itemSizeCache?.has(item.key)
        ? item.end <= foldOffset
        : item.start < foldOffset;
      if (above) {
        if (delta < 0) measurementCorrectionPxRef.current += delta;
        if (holdOffset === 0) unrenderedRowMovesPxRef.current += delta;
        renderRowMoveBeforePaint();
        return true;
      }
      let endCorrection = 0;
      let shownPx: number | undefined;
      if (delta < 0 && canWriteScroll(instance) && holdOffset === 0) {
        shownPx =
          item.index !== undefined
            ? listShrinkAfterResize(
                virtualInnerRef.current,
                instance.measurementsCache,
                item.index,
                delta
              )
            : undefined;
        if (!threadId || shownPx !== undefined) {
          const scrollElement = instance.scrollElement;
          const liveOffset = scrollElement?.scrollTop ?? offset;
          const rowMovesPx = unrenderedRowMovesPxRef.current;
          endCorrection = pastEndCorrection(
            delta,
            liveOffset,
            liveOffset - rowMovesPx,
            scrollElement,
            shownPx,
            rowMovesPx
          );
        }
      }
      if (endCorrection < 0 && (instance.scrollElement?.scrollTop ?? offset) + endCorrection >= 0) {
        measurementCorrectionPxRef.current += endCorrection;
        if (shownPx === undefined) unrenderedRowMovesPxRef.current += endCorrection;
        renderRowMoveBeforePaint();
        const applyAdjustment = internal?.applyScrollAdjustment;
        if (endCorrection !== delta && typeof applyAdjustment === 'function') {
          applyAdjustment.call(instance, endCorrection);
          return false;
        }
        return true;
      }
      if (rewrapped || (item.index ?? itemCount) < itemCount - 1) renderRowMoveBeforePaint();
      return false;
    };
  }, [itemCount, reflow, renderRowMoveBeforePaint, resettingView, threadId, viewKey, virtualizer]);

  return {
    holdThreadBannerResize,
    measureElement,
    unrenderedRowMove,
    unrenderedRewrap,
    unrenderedInRowReport,
    rowReportHoldActive,
    virtualInnerRef,
    virtualizer,
    readMeasurementCorrectionPx,
  };
};
