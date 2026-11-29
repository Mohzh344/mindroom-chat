import { useLayoutEffect, type RefObject } from 'react';

/** Keep an open toolbar panel inside the bar when either one changes size or the bar wraps. */
export const useKeepInsideToolbar = (panelRef: RefObject<HTMLElement | null>, open: boolean) => {
  useLayoutEffect(() => {
    if (!open) return undefined;
    const panel = panelRef.current;
    const bar = panel?.closest('[role="toolbar"]');
    if (!panel || !bar) return undefined;

    const place = () => {
      // Measure the unshifted position. A newly opened panel has no previous translation.
      const prior = Number.parseFloat(panel.style.translate) || 0;
      const bounds = bar.getBoundingClientRect();
      const box = panel.getBoundingClientRect();
      const start = box.left - prior;
      const end = box.right - prior;
      const shift = Math.max(bounds.left - start, Math.min(0, bounds.right - end));
      panel.style.translate = shift ? `${shift}px` : '';
    };
    place();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(place);
    observer?.observe(bar);
    observer?.observe(panel);
    return () => observer?.disconnect();
  }, [panelRef, open]);
};
