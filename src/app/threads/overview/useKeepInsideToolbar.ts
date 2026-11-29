import { useLayoutEffect, type RefObject } from 'react';

/** Keep an open toolbar panel inside the bar when either one changes size or the bar wraps. */
export const useKeepInsideToolbar = (panelRef: RefObject<HTMLElement | null>, open: boolean) => {
  useLayoutEffect(() => {
    if (!open) return undefined;
    const panel = panelRef.current;
    const anchor = panel?.parentElement;
    const bar = anchor?.closest('[role="toolbar"]');
    if (!panel || !anchor || !bar) return undefined;

    const place = () => {
      // The panel starts at the wrapper's inline start. Use that layout anchor rather than
      // subtracting a translate that may not yet be reflected in the panel's rect during focus.
      const bounds = bar.getBoundingClientRect();
      const { left, right } = anchor.getBoundingClientRect();
      const { width } = panel.getBoundingClientRect();
      const start = getComputedStyle(anchor).direction === 'rtl' ? right - width : left;
      const shift = Math.max(bounds.left - start, Math.min(0, bounds.right - start - width));
      panel.style.translate = shift ? `${shift}px` : '';
    };
    place();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(place);
    observer?.observe(bar);
    observer?.observe(panel);
    return () => observer?.disconnect();
  }, [panelRef, open]);
};
