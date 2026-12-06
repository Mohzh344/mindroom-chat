/** Marks the scroller a thread's sticky header (ThreadTimelineHeader) sits in, while it is mounted. */
export const THREAD_HEADER_SCROLLER_ATTRIBUTE = 'data-thread-header-scroller';
/** Transparent space between the painted banner and the bottom of its sticky wrapper. */
export const THREAD_HEADER_BOTTOM_GAP_ATTRIBUTE = 'data-thread-header-bottom-gap';
/** Marks that sticky header. */
export const THREAD_HEADER_ATTRIBUTE = 'data-thread-header';
/** Marks the painted banner inside the sticky header. */
export const THREAD_HEADER_BANNER_ATTRIBUTE = 'data-thread-header-banner';
/**
 * Set on the scroller by the rule that takes the thread header out of its scroll padding while a
 * text field of the header has the focus (ThreadTimelineHeader.css.ts). The rule sets both, so a
 * browser that does not apply it (one without `:has()`) leaves the padding whole and the flag
 * unset alike.
 */
export const HEADER_OUT_OF_PADDING = '--thread-header-out-of-padding';

/**
 * How far down from a scroller's top the bars over its rows reach (the room header and a thread's
 * banner): its `scroll-padding-top` in px, plus the banner's height (which ThreadTimelineHeader
 * writes in px as `--room-thread-header-height` on the scroller's parent) while the rule above
 * leaves the banner out of the padding.
 */
export const readTopInset = (scroller: Element): number => {
  const style = getComputedStyle(scroller);
  const padding = Number.parseFloat(style.scrollPaddingTop);
  const top = Number.isFinite(padding) ? padding : 0;
  // Some tests stand in a computed style with the padding alone.
  const flag =
    typeof style.getPropertyValue === 'function'
      ? style.getPropertyValue(HEADER_OUT_OF_PADDING)
      : '';
  if (!flag.trim()) return top;
  const banner = Number.parseFloat(
    scroller.parentElement?.style.getPropertyValue('--room-thread-header-height') ?? ''
  );
  return top + (Number.isFinite(banner) ? banner : 0);
};

/** The bottom of the painted header, excluding transparent thread spacing. */
export const readVisibleTopInset = (scroller: Element): number => {
  const gap = Number(scroller.getAttribute(THREAD_HEADER_BOTTOM_GAP_ATTRIBUTE));
  return Math.max(0, readTopInset(scroller) - (Number.isFinite(gap) ? gap : 0));
};

/**
 * Scroll padding covering the top (header and thread banner) and bottom (floating composer) bands
 * of a scroller, in px.
 */
export const readScrollPadding = (scrollElement: HTMLElement): { top: number; bottom: number } => {
  if (typeof getComputedStyle !== 'function') return { top: 0, bottom: 0 };
  const style = getComputedStyle(scrollElement);
  const bottom = Number.parseFloat(style.scrollPaddingBottom ?? '');
  return { top: readTopInset(scrollElement), bottom: Number.isFinite(bottom) ? bottom : 0 };
};

/** The vertical range in which timeline rows are readable, excluding the header and footer. */
export const readableScrollBounds = (scroller: HTMLElement): { top: number; bottom: number } => {
  const rect = scroller.getBoundingClientRect();
  const padding = readScrollPadding(scroller);
  return { top: rect.top + padding.top, bottom: rect.bottom - padding.bottom };
};
