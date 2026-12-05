import { type RefObject, useLayoutEffect } from 'react';
import { isScrollNearBottom } from '../event-store/timeline/timelineScrollUtils';
import type { WidthReflowControl } from './useWidthReflowAnchor';

const nearBottom = (scroll: HTMLElement) =>
  isScrollNearBottom({
    scrollHeight: scroll.scrollHeight,
    scrollTop: scroll.scrollTop,
    clientHeight: scroll.clientHeight,
  });

/**
 * Keeps a reader at the bottom there while the composer grows and while the scroll area changes
 * size, as when a phone's keyboard opens or the phone is turned. The timeline pads its end by the
 * footer's height (`probe` is an element as tall as that inset); when the inset grows, or the
 * scroll area's height shrinks, the scroll position follows by the same amount, before the next
 * paint. A new width wraps every row anew, and the rows measure again over the next frames:
 * `followLatestRows` asks the timeline to keep its newest row at the bottom until the reader
 * scrolls. The width is read unrounded, as the timeline's ledger reads it: a row wraps anew at a
 * change of a fraction of a pixel. A reader up in the history keeps their place.
 */
export function useFooterBottomPin(
  scroll: HTMLElement | null,
  probeRef: RefObject<HTMLElement | null>,
  followLatestRows: () => void,
  widthReflowRef?: RefObject<WidthReflowControl>
): void {
  useLayoutEffect(() => {
    const probe = probeRef.current;
    if (!scroll || !probe || typeof ResizeObserver === 'undefined') return undefined;
    const reflow = widthReflowRef?.current;
    let inset = probe.offsetHeight;
    let viewHeight = scroll.clientHeight;
    let viewWidth = scroll.getBoundingClientRect().width;
    // Read before the sizes change: once they have, the gap they open is not the reader's.
    let readerAtBottom = nearBottom(scroll);
    const onScroll = () => {
      if (reflow?.isActive?.() || scroll.clientHeight !== viewHeight) return;
      const atBottom = nearBottom(scroll);
      // A clamped scroll event can reach us before either width observer.
      if (atBottom !== readerAtBottom && scroll.getBoundingClientRect().width === viewWidth)
        readerAtBottom = atBottom;
    };
    if (reflow) {
      reflow.readWasNearBottom = () => readerAtBottom;
      reflow.onSettled = (clickOwned) => {
        // Return ownership at the actual end, without promoting a reader merely near it.
        if (clickOwned || scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 1)
          readerAtBottom = nearBottom(scroll);
      };
    }
    const observer = new ResizeObserver(() => {
      const nextInset = probe.offsetHeight;
      const nextViewHeight = scroll.clientHeight;
      const nextViewWidth = scroll.getBoundingClientRect().width;
      const covered = nextInset - inset + (viewHeight - nextViewHeight);
      const rewrapped = nextViewWidth !== viewWidth;
      inset = nextInset;
      viewHeight = nextViewHeight;
      viewWidth = nextViewWidth;
      // Capture before a footer-first report can move the scroller.
      const pinBottom = rewrapped ? (reflow?.onWidthChange?.() ?? readerAtBottom) : readerAtBottom;
      const held = reflow?.ownsHeldOffset?.() ?? false;
      if (pinBottom && covered > 0 && !held) {
        const before = scroll.scrollTop;
        scroll.scrollTop += covered;
        if (scroll.scrollTop !== before) reflow?.noteWrite?.(scroll.scrollTop);
      }
      // Don't promote a reader in history when a widening list shrinks under them.
      const followsRows = pinBottom && (rewrapped || (covered > 0 && held));
      // Arm the request during a hold too; the consumers defer its scroll write.
      if (followsRows) followLatestRows();
      if (reflow && rewrapped) readerAtBottom = followsRows;
      else if (!reflow?.isActive?.() && !held) readerAtBottom = followsRows || nearBottom(scroll);
    });
    scroll.addEventListener('scroll', onScroll, { passive: true });
    observer.observe(probe);
    observer.observe(scroll);
    return () => {
      if (reflow) {
        reflow.readWasNearBottom = undefined;
        reflow.onSettled = undefined;
      }
      scroll.removeEventListener('scroll', onScroll);
      observer.disconnect();
    };
  }, [followLatestRows, probeRef, scroll, widthReflowRef]);
}
