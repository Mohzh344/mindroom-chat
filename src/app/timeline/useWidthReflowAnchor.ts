import { useCallback, useLayoutEffect, useMemo, useRef, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import type { ReactVirtualizer } from '@tanstack/react-virtual';
import { isScrollNearBottom } from '../event-store/timeline/timelineScrollUtils';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { onNextFrame } from '../lib/nextPaint';
import { readTopInset } from '../ui/styles/threadHeaderInset';
import { READER_INTENT_EVENTS, SCROLL_QUIESCENCE_IDLE_MS } from './scrollQuiescence';
import {
  asInternals,
  bottomOffset,
  canWriteScroll,
  captureWidthReflowSession,
  COLLAPSED_MESSAGE_SELECTOR,
  evictOffscreenItemSizes,
  findVisibleBlockInRow,
  findWidthReflowRow,
  hasSmoothScroll,
  isPendingClickAnchorValid,
  measureUnshiftedListLayout,
  pinsTop,
  readVirtualizerHoldOffset,
  solveWidthReflowElementOffset,
  solveWidthReflowOffset,
  TOP_EDGE_TOLERANCE_PX,
  widthChangedFrom,
  type PendingClickAnchor,
  type VisibleBlockAnchor,
  type WidthReflowSession,
} from './widthReflowAnchor';

/** Shared by the width anchor and footer, whichever sees the resize first. */
export type WidthReflowControl = {
  isActive?: () => boolean;
  ownsHeldOffset?: () => boolean;
  reset?: () => void;
  onWidthChange?: () => boolean | undefined;
  noteWrite?: (scrollTop: number) => void;
  readWasNearBottom?: () => boolean;
  onSettled?: (clickOwned: boolean) => void;
};

type TimelineVirtualizer = ReactVirtualizer<HTMLDivElement, Element>;
type Options = {
  virtualizerRef: RefObject<TimelineVirtualizer>;
  virtualInnerRef: RefObject<HTMLDivElement | null>;
  getScrollElement: () => HTMLDivElement | null;
  latestAtTop: boolean;
  resettingView: boolean;
  widthReflowRef?: RefObject<WidthReflowControl>;
  requestCommit: () => void;
};

const SCROLL_READBACK_TOLERANCE_PX = 1.5;

const clampedBelow = (scroll: HTMLElement, previousTop: number) => {
  if (scroll.scrollTop >= previousTop) return false;
  const bottom = bottomOffset(scroll);
  return previousTop > bottom && scroll.scrollTop >= bottom - 1;
};

const afterTwoFrames = (run: () => void) => {
  let cancel = onNextFrame(() => {
    cancel = onNextFrame(run);
  });
  return () => cancel();
};

export const useWidthReflowAnchor = ({
  virtualizerRef,
  virtualInnerRef,
  getScrollElement,
  latestAtTop,
  resettingView,
  widthReflowRef,
  requestCommit,
}: Options) => {
  const control = widthReflowRef?.current;
  const sessionRef = useRef<WidthReflowSession>(undefined);
  const pendingClick = useRef<PendingClickAnchor>(undefined);
  const visibleBlock = useRef<VisibleBlockAnchor>(undefined);
  const snapshotTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const latestAtTopRef = useLatestRef(latestAtTop);
  const cancelSettle = useRef<() => void>(undefined);
  const cancelClickExpiry = useRef<() => void>(undefined);
  const committed = useRef<{
    scroll: HTMLDivElement;
    inner: HTMLDivElement;
    clientWidth: number;
    viewWidth: number;
    clientHeight: number;
    scrollHeight: number;
    scrollTop: number;
    outsideListHeight: number;
    beforeList: Element | null;
  }>(undefined);
  const committedListTopRef = useRef(0);
  const listHasLayoutRef = useRef(false);
  const readCommittedListTop = useCallback(
    (scroll: HTMLDivElement, inner: HTMLDivElement | null) => {
      const geometry = committed.current;
      return geometry?.scroll === scroll &&
        geometry.inner === inner &&
        geometry.viewWidth > 0 &&
        listHasLayoutRef.current &&
        scroll.isConnected &&
        inner.isConnected
        ? committedListTopRef.current
        : undefined;
    },
    []
  );
  const expectedScrollTop = useRef(0);
  const getKind = useCallback(() => sessionRef.current?.kind, []);
  const ownsOffset = useCallback(
    () => sessionRef.current?.kind === 'row' || pinsTop(sessionRef.current, latestAtTopRef.current),
    [latestAtTopRef]
  );
  const elementNeedsCorrection = useCallback((scroll: HTMLElement) => {
    const session = sessionRef.current;
    if (session?.kind !== 'row' || !session.element?.isConnected) return false;
    // This is the live, post-wrap position, never the pre-resize snapshot.
    const y = session.element.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    return Math.abs(y - session.anchorY) > 0.5;
  }, []);
  const noteWrite = useCallback((scrollTop: number) => {
    expectedScrollTop.current = scrollTop;
  }, []);
  const writeTop = useCallback(
    (scroll: HTMLElement, target: number) => {
      const before = scroll.scrollTop;
      if (Math.abs(target - before) > 0.01) {
        scroll.scrollTop = target;
        if (scroll.scrollTop !== before) noteWrite(scroll.scrollTop);
      }
      return scroll.scrollTop;
    },
    [noteWrite]
  );
  const syncListTop = useCallback(
    (scroll: HTMLElement, viewTop = scroll.getBoundingClientRect().top) => {
      const inner = virtualInnerRef.current;
      const rect = inner?.getBoundingClientRect();
      listHasLayoutRef.current = !!rect && rect.width > 0;
      if (rect) committedListTopRef.current = scroll.scrollTop + rect.top - viewTop;
      return committedListTopRef.current;
    },
    [virtualInnerRef]
  );
  const clearClick = useCallback(() => {
    cancelClickExpiry.current?.();
    cancelClickExpiry.current = undefined;
    pendingClick.current = undefined;
  }, []);
  const clearBlock = useCallback(() => {
    clearTimeout(snapshotTimer.current);
    snapshotTimer.current = undefined;
    visibleBlock.current = undefined;
  }, []);
  const snapshotBlock = useCallback(
    (scroll: HTMLDivElement) => {
      if (sessionRef.current) return;
      visibleBlock.current = undefined;
      const previous = committed.current;
      const v = virtualizerRef.current;
      const { scrollTop, clientWidth, clientHeight } = scroll;
      if (
        previous?.scroll !== scroll ||
        !previous.inner.isConnected ||
        clientWidth !== previous.clientWidth ||
        scrollTop <= 0 ||
        hasSmoothScroll(v) ||
        clampedBelow(scroll, previous.scrollTop)
      )
        return;
      const headerInset = readTopInset(scroll);
      const readingRow = findWidthReflowRow(
        v.measurementsCache,
        scrollTop + readVirtualizerHoldOffset(v) + headerInset - committedListTopRef.current,
        clientHeight - headerInset
      );
      if (!readingRow?.offsetInRow || scroll.getBoundingClientRect().width !== previous.viewWidth)
        return;
      const { index, key, size } = readingRow.item;
      const cached = v.elementsCache.get(key);
      const row =
        cached && previous.inner.contains(cached)
          ? cached
          : previous.inner.querySelector(`[data-index="${index}"]`);
      if (!row) return;
      const block = findVisibleBlockInRow(row, scroll, headerInset);
      if (block) visibleBlock.current = { ...block, rowKey: key, rowSize: size, scrollTop };
    },
    [virtualizerRef]
  );
  const snapshotAtRest = useCallback(
    (scroll: HTMLDivElement) => {
      clearTimeout(snapshotTimer.current);
      snapshotTimer.current = setTimeout(() => snapshotBlock(scroll), SCROLL_QUIESCENCE_IDLE_MS);
    },
    [snapshotBlock]
  );
  const reset = useCallback(() => {
    cancelSettle.current?.();
    cancelSettle.current = undefined;
    sessionRef.current = undefined;
    clearClick();
  }, [clearClick]);
  const finish = useCallback(
    (scroll: HTMLDivElement) => {
      const session = sessionRef.current;
      const clickOwned = session?.kind === 'row' && session.clickOwned === true;
      reset();
      control?.onSettled?.(clickOwned);
      if (committed.current?.scroll === scroll)
        committed.current.viewWidth = scroll.getBoundingClientRect().width;
      snapshotBlock(scroll);
    },
    [control, reset, snapshotBlock]
  );

  const ensure = useCallback(
    (scroll: HTMLDivElement) => {
      const v = virtualizerRef.current;
      const previous = committed.current;
      if (!v || previous?.scroll !== scroll) return;
      if (hasSmoothScroll(v)) {
        reset();
        return;
      }
      if (!sessionRef.current) {
        const block = visibleBlock.current;
        sessionRef.current = captureWidthReflowSession({
          measurements: v.measurementsCache,
          pendingClickAnchor: pendingClick.current,
          visibleBlockAnchor: block && previous.inner.contains(block.element) ? block : undefined,
          latestAtTop: latestAtTopRef.current,
          scrollTop: previous.scrollTop,
          scrollHeight: previous.scrollHeight,
          clientHeight: previous.clientHeight,
          holdOffset: readVirtualizerHoldOffset(v),
          wasNearBottom: control?.readWasNearBottom?.() ?? isScrollNearBottom(previous),
          listTop: committedListTopRef.current,
          headerInset: readTopInset(scroll),
        });
        clearClick();
        clearBlock();
        expectedScrollTop.current = scroll.scrollTop;
      }
      if (!sessionRef.current) return;
      cancelSettle.current?.();
      // Eviction can change list height even if no mounted row changed. Keep it out of RO.
      cancelSettle.current = afterTwoFrames(() => {
        cancelSettle.current = undefined;
        const session = sessionRef.current;
        if (!session || scroll.clientWidth <= 0 || hasSmoothScroll(v)) {
          reset();
          return;
        }
        const evicted = evictOffscreenItemSizes(v.itemSizeCache, v.elementsCache);
        if (evicted > 0) {
          const internal = asInternals(v)!;
          internal.pendingMin = 0;
          internal.itemSizeCacheVersion = (internal.itemSizeCacheVersion ?? 0) + 1;
        }
        session.settled = true;
        const pinnedTop = pinsTop(session, latestAtTopRef.current);
        const liveEndNeedsCorrection = () => {
          const inner = virtualInnerRef.current;
          if (canWriteScroll(v) || !inner) return bottomOffset(scroll) - scroll.scrollTop > 1;
          const { maxScroll: target } = measureUnshiftedListLayout(v, scroll, inner);
          return Math.abs(target - (scroll.scrollTop + readVirtualizerHoldOffset(v))) > 0.01;
        };
        if (
          evicted > 0 ||
          widthChangedFrom(committed.current?.clientWidth ?? 0, scroll.clientWidth) ||
          (session.kind !== 'row' &&
            (pinnedTop ? scroll.scrollTop !== 0 : liveEndNeedsCorrection()))
        ) {
          flushSync(requestCommit);
        } else finish(scroll);
      });
    },
    [
      clearBlock,
      clearClick,
      control,
      finish,
      latestAtTopRef,
      requestCommit,
      reset,
      virtualInnerRef,
      virtualizerRef,
    ]
  );

  const scroll = getScrollElement();
  const clientWidth = scroll?.clientWidth ?? 0;
  const previous = committed.current;
  const widthChangedInRender =
    previous?.scroll === scroll && widthChangedFrom(previous?.clientWidth ?? 0, clientWidth);
  // Capture before setOptions can re-estimate unmeasured rows at the new width.
  if (resettingView || hasSmoothScroll(virtualizerRef.current)) {
    reset();
    clearBlock();
  } else if (scroll && widthChangedInRender) ensure(scroll);

  const plan = (v: TimelineVirtualizer, canResizeList: boolean): WidthReflowSession | undefined => {
    const session = sessionRef.current;
    if (!session || !scroll) return undefined;
    if (pinsTop(session, latestAtTop)) v.scrollOffset = 0;
    else if (session.kind === 'row') {
      const internal = asInternals(v)!;
      const offset = solveWidthReflowOffset(
        session,
        internal.getMeasurements?.() ?? v.measurementsCache,
        committedListTopRef.current
      );
      if (offset !== undefined) {
        v.scrollOffset = offset;
        internal.pendingScrollAnchor = null;
      }
    } else if (session.settled || (widthChangedInRender && canResizeList)) {
      v.scrollOffset =
        Math.max(0, committedListTopRef.current + v.getTotalSize() - scroll.clientHeight) +
        readVirtualizerHoldOffset(v);
    } else if (canWriteScroll(v)) return undefined;
    return session;
  };

  const commit = (v: TimelineVirtualizer, session?: WidthReflowSession) => {
    const inner = virtualInnerRef.current;
    const committedWidth = scroll?.clientWidth ?? 0;
    if (!scroll || !inner || !committedWidth) {
      committed.current = undefined;
      clearBlock();
      return;
    }
    // A sibling can resize the scroller in this commit. Keep the old geometry until capture.
    if (
      !resettingView &&
      !sessionRef.current &&
      !hasSmoothScroll(v) &&
      previous?.scroll === scroll &&
      widthChangedFrom(previous.clientWidth, committedWidth)
    )
      return;
    const { clientHeight, scrollHeight } = scroll;
    // Ignore sizer-only changes. The preceding sibling also catches a toggle or loading
    // placeholder disappearing while scrollHeight is still floored by the viewport.
    const outsideListHeight = Math.round(
      scrollHeight - (Number.parseFloat(inner.style?.height ?? '') || 0)
    );
    const beforeList = inner.previousElementSibling;
    const element = session?.kind === 'row' ? session.element : undefined;
    const syncGeometry =
      resettingView ||
      widthChangedInRender ||
      sessionRef.current ||
      !previous ||
      !listHasLayoutRef.current ||
      previous.scroll !== scroll ||
      previous.inner !== inner ||
      previous.outsideListHeight !== outsideListHeight ||
      previous.beforeList !== beforeList;
    const earlyClamp = previous?.scroll === scroll && clampedBelow(scroll, previous.scrollTop);
    const view = syncGeometry || earlyClamp ? scroll.getBoundingClientRect() : undefined;
    // A fractional width change can clamp the DOM before the observer reports it.
    if (earlyClamp && !resettingView && !sessionRef.current && view?.width !== previous.viewWidth)
      return;
    if (syncGeometry) syncListTop(scroll, view?.top);
    committed.current = {
      scroll,
      inner,
      clientWidth: committedWidth,
      viewWidth: view?.width ?? previous?.viewWidth ?? committedWidth,
      clientHeight,
      scrollHeight,
      scrollTop: scroll.scrollTop,
      outsideListHeight,
      beforeList,
    };
    if (!session || session !== sessionRef.current) {
      if (!sessionRef.current && (resettingView || previous?.inner !== inner)) {
        snapshotBlock(scroll);
        // The initial virtual range may not have mounted the reading row yet.
        if (!visibleBlock.current && scroll.scrollTop > 0) snapshotAtRest(scroll);
      }
      return;
    }
    // The new row positions and list height are in the DOM; don't clamp to the old sizer.
    const held = readVirtualizerHoldOffset(v);
    const logicalTop = scroll.scrollTop + held;
    const pinnedTop = pinsTop(session, latestAtTop);
    const writable = canWriteScroll(v);
    const layout =
      !writable && !pinnedTop ? measureUnshiftedListLayout(v, scroll, inner) : undefined;
    const listTop = layout?.listTop ?? committedListTopRef.current;
    const elementTop =
      element?.isConnected && inner.contains(element)
        ? element.getBoundingClientRect().top
        : undefined;
    const clip = element?.closest(COLLAPSED_MESSAGE_SELECTOR);
    let target: number | undefined;
    if (session.kind === 'row') {
      if (
        element &&
        elementTop !== undefined &&
        (!clip || !inner.contains(clip) || elementTop < clip.getBoundingClientRect().bottom)
      ) {
        target = solveWidthReflowElementOffset(session, v, inner, element, elementTop, listTop);
        if (target === undefined && writable) {
          target = Math.max(0, logicalTop + elementTop - (view?.top ?? 0) - session.anchorY);
        }
      }
      target ??= solveWidthReflowOffset(session, v.measurementsCache, listTop);
    } else {
      target = layout?.maxScroll ?? (pinnedTop ? 0 : bottomOffset(scroll)) + held;
    }
    if (target !== undefined) {
      const internal = asInternals(v);
      if (!writable) {
        // Inertia owns the DOM offset. Replace only the not-yet-applied part of the hold.
        v.scrollOffset = logicalTop;
        if (layout) {
          const delta = Math.min(layout.maxScroll, target) - logicalTop;
          if (Math.abs(delta) > 0.01 && internal?.applyScrollAdjustment?.(delta)) requestCommit();
        }
      } else {
        v.scrollOffset = writeTop(scroll, Math.max(0, target - held)) + held;
      }
    }
    committed.current.scrollTop = scroll.scrollTop;
    if (session.settled) finish(scroll);
  };

  useLayoutEffect(() => {
    const scroll = getScrollElement();
    if (!scroll) return undefined;
    if (control) {
      control.isActive = () => !!sessionRef.current;
      control.ownsHeldOffset = () => {
        const v = virtualizerRef.current;
        // The core must publish and release a banked hold even after the width session settles.
        return readVirtualizerHoldOffset(v) !== 0 || (!!sessionRef.current && !canWriteScroll(v));
      };
      control.reset = reset;
      control.onWidthChange = () => {
        ensure(scroll);
        const session = sessionRef.current;
        return session && session.kind === 'live-end' && !latestAtTopRef.current;
      };
      control.noteWrite = noteWrite;
    }
    const onClick = (event: MouseEvent) => {
      const inner = virtualInnerRef.current;
      if (!(event.target instanceof Element) || !inner?.contains(event.target)) return;
      const element = event.target.closest('a, button, [role="link"], [role="button"]');
      const tile = element?.closest('[data-index]');
      if (!element || !tile || !inner.contains(tile)) return;
      const rowIndex = Number(tile.getAttribute('data-index'));
      const rowKey = virtualizerRef.current.options.getItemKey(rowIndex);
      const viewportY = element.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
      clearClick();
      pendingClick.current = {
        element,
        rowKey,
        rowIndex,
        viewportY,
        scrollTop: scroll.scrollTop,
        scrollHeight: scroll.scrollHeight,
      };
      cancelClickExpiry.current = afterTwoFrames(() => {
        cancelClickExpiry.current = undefined;
        pendingClick.current = undefined;
      });
    };
    const onPointerDown = () => {
      snapshotBlock(scroll);
      clearClick();
    };
    const onScroll = (event: Event) => {
      const previous = committed.current;
      if (
        event.target !== scroll ||
        previous?.scroll !== scroll ||
        scroll.clientWidth !== previous.clientWidth ||
        clampedBelow(scroll, previous.scrollTop)
      )
        return;
      if (pendingClick.current && !isPendingClickAnchorValid(pendingClick.current, scroll))
        clearClick();
      const top = scroll.scrollTop;
      const session = sessionRef.current;
      if (session) {
        if (Math.abs(top - expectedScrollTop.current) <= SCROLL_READBACK_TOLERANCE_PX) return;
        // A live-end pin can write after this ledger's layout effect.
        if (pinsTop(session, latestAtTopRef.current)) {
          if (Math.abs(top) <= TOP_EDGE_TOLERANCE_PX) return;
        } else if (
          session.kind === 'live-end' &&
          Math.abs(top - bottomOffset(scroll)) <= SCROLL_READBACK_TOLERANCE_PX
        )
          return;
        reset();
      }
      if (Math.abs(top - previous.scrollTop) > 1) visibleBlock.current = undefined;
      previous.scrollTop = top;
      snapshotAtRest(scroll);
    };
    scroll.addEventListener('click', onClick, true);
    scroll.addEventListener('scroll', onScroll, { passive: true, capture: true });
    scroll.ownerDocument?.addEventListener('pointerdown', onPointerDown, true);
    scroll.ownerDocument?.addEventListener('keydown', clearClick, true);
    READER_INTENT_EVENTS.forEach((name) =>
      scroll.addEventListener(name, reset, { passive: true, capture: true })
    );
    return () => {
      scroll.removeEventListener('click', onClick, true);
      scroll.removeEventListener('scroll', onScroll, true);
      scroll.ownerDocument?.removeEventListener('pointerdown', onPointerDown, true);
      scroll.ownerDocument?.removeEventListener('keydown', clearClick, true);
      READER_INTENT_EVENTS.forEach((name) => scroll.removeEventListener(name, reset, true));
      if (control) {
        control.isActive = undefined;
        control.ownsHeldOffset = undefined;
        control.reset = undefined;
        control.onWidthChange = undefined;
        control.noteWrite = undefined;
      }
      reset();
      clearBlock();
    };
  }, [
    clearBlock,
    clearClick,
    control,
    ensure,
    getScrollElement,
    latestAtTopRef,
    noteWrite,
    reset,
    snapshotAtRest,
    snapshotBlock,
    virtualInnerRef,
    virtualizerRef,
  ]);

  const reflow = useMemo(
    () => ({
      ensure,
      reset,
      getKind,
      elementNeedsCorrection,
      ownsOffset,
      writeTop,
      syncListTop,
      committedListTopRef,
      readCommittedListTop,
    }),
    [
      ensure,
      getKind,
      elementNeedsCorrection,
      ownsOffset,
      readCommittedListTop,
      reset,
      syncListTop,
      writeTop,
    ]
  );
  return { reflow, plan, commit };
};
