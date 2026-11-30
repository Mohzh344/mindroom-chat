import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
  type RefObject,
  type TouchEvent,
} from 'react';

/** The topmost anchor rows, their tops on screen, the scroll offset and the order then. */
type RowsInView = {
  anchors: { id: string; top: number }[];
  scrollTop: number;
  viewTop: number;
  order: readonly string[];
  low: number;
  prevBottom: number;
  firstBottom: number;
};

const readAnchorLayout = (
  view: HTMLElement,
  elements = Array.from(view.querySelectorAll<HTMLElement>(ANCHOR_ROWS))
) => ({
  elements,
  sections: elements.filter((element) => element.hasAttribute('data-compact-section')),
  scrollPaddingTop: elements.length
    ? Number.parseFloat(getComputedStyle(view).scrollPaddingTop) || 0
    : 0,
  scrollHeight: view.scrollHeight,
});
type AnchorLayout = ReturnType<typeof readAnchorLayout>;

type SectionRowKey = (section: string) => string;

/** How many rows in view are tried, from the top, for one that kept its place. */
const ANCHOR_CANDIDATES = 8;
// Prepended leave rows do not follow the list's layout order.
const ANCHOR_ROWS = '[data-scroll-anchor]:not([inert]), [data-compact-section]:not([inert])';

const anchorKey = (
  element: HTMLElement,
  sectionRowKey?: SectionRowKey,
  getRowId?: (row: Element) => string | undefined
) => {
  const { scrollAnchor, compactSection } = element.dataset;
  if (scrollAnchor) return getRowId ? getRowId(element) : scrollAnchor;
  return compactSection ? (sectionRowKey?.(compactSection) ?? compactSection) : undefined;
};

const rowsInView = (
  view: HTMLElement,
  { elements, scrollPaddingTop }: AnchorLayout,
  viewTop: number,
  order: readonly string[],
  sectionRowKey?: SectionRowKey,
  getRowId?: (row: Element) => string | undefined,
  hint?: number
) => {
  const anchorLine = viewTop + scrollPaddingTop;
  const bottom = (index: number) =>
    elements[index]?.getBoundingClientRect().bottom ?? (index < 0 ? -Infinity : Infinity);
  // Search the neighbors of the previous first row, or the whole list after a jump.
  const nearby =
    hint !== undefined && bottom(hint - 2) <= anchorLine && bottom(hint + 1) > anchorLine;
  let low = nearby ? Math.max(0, hint - 1) : 0;
  let high = nearby ? Math.min(elements.length, hint + 1) : elements.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (bottom(middle) > anchorLine) high = middle;
    else low = middle + 1;
  }
  const anchors: RowsInView['anchors'] = [];
  const prevBottom = bottom(low - 1);
  let firstBottom = Infinity;
  for (let index = low; index < elements.length && anchors.length < ANCHOR_CANDIDATES; index += 1) {
    const element = elements[index]!;
    const id = anchorKey(element, sectionRowKey, getRowId);
    if (!id && index !== low) continue;
    const rect = element.getBoundingClientRect();
    if (index === low) firstBottom = rect.bottom;
    if (id) anchors.push({ id, top: rect.top });
  }
  return anchors.length > 0
    ? { anchors, scrollTop: view.scrollTop, viewTop, order, low, prevBottom, firstBottom }
    : undefined;
};

type OrderLink = { id: string; index: number; previous: OrderLink | undefined };

type SectionOfRow = (key: string) => string | undefined;

/** Find a longest increasing subsequence, excluding cards that switched between sections. */
const stationaryRows = (
  before: readonly string[],
  after: readonly string[],
  sectionOfRow?: SectionOfRow
) => {
  let section: string | undefined;
  const oldRows = new Map(
    before.map((id, index) => {
      section = sectionOfRow?.(id) ?? section;
      return [id, { index, section }] as const;
    })
  );
  section = undefined;
  const tails: OrderLink[] = [];
  for (const id of after) {
    section = sectionOfRow?.(id) ?? section;
    const old = oldRows.get(id);
    // With grouping turned on or off, there is no section on one side to compare.
    if (!old || (old.section && section && old.section !== section)) continue;
    const { index } = old;
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (tails[mid]!.index < index) low = mid + 1;
      else high = mid;
    }
    tails[low] = { id, index, previous: tails[low - 1] };
  }
  const stationary = new Set<string>();
  for (let row = tails.at(-1); row; row = row.previous) stationary.add(row.id);
  return stationary;
};

/**
 * A reader at the top of the list sees new cards arrive there. Further down, changes above a
 * card or section header can push it down unless scroll anchoring compensates. If the offset has
 * not changed, keep the topmost row that kept its relative order in place. If native anchoring,
 * the reader, or another script already scrolled, just record the rows again.
 */
export const useCompactScrollFallback = (
  rows: readonly string[],
  viewRef: RefObject<HTMLElement | null>,
  sectionOfRow?: SectionOfRow,
  sectionRowKey?: SectionRowKey,
  getRowId?: (row: Element) => string | undefined
): void => {
  // The scroll listener needs the latest committed rows. This ref does not decide their order.
  const latestRowsRef = useRef(rows);
  const rowsInViewRef = useRef<RowsInView>(undefined);
  const layoutRef = useRef<AnchorLayout>(undefined);
  // Every commit: a card's thread that loads above the view changes its height without an order
  // change.
  useLayoutEffect(() => {
    latestRowsRef.current = rows;
    const view = viewRef.current;
    if (!view) {
      layoutRef.current = rowsInViewRef.current = undefined;
      return;
    }
    const elements = Array.from(view.querySelectorAll<HTMLElement>(ANCHOR_ROWS));
    const before = rowsInViewRef.current;
    if (before && view.scrollTop === before.scrollTop) {
      const stationary =
        before.order === rows ? undefined : stationaryRows(before.order, rows, sectionOfRow);
      const anchor = before.anchors
        .filter(({ id }) => stationary?.has(id) ?? true)
        .map(({ id, top }) => ({
          top,
          element: elements.find((element) => anchorKey(element, sectionRowKey, getRowId) === id),
        }))
        .find(({ element }) => element);
      // WebKit can parse overflow-anchor without keeping these rows in place. Read the anchor's
      // geometry before checking the offset again so native anchoring can finish first.
      const moved = anchor?.element ? anchor.element.getBoundingClientRect().top - anchor.top : 0;
      if (Math.abs(moved) >= 0.5 && view.scrollTop === before.scrollTop) view.scrollTop += moved;
    }
    layoutRef.current = readAnchorLayout(view, elements);
    rowsInViewRef.current =
      view.scrollTop > 0 && elements.length > 0
        ? rowsInView(
            view,
            layoutRef.current,
            view.getBoundingClientRect().top,
            rows,
            sectionRowKey,
            getRowId
          )
        : undefined;
  });
  // The reader's own scrolling moves the rows; the next commit compares from there.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return undefined;
    const record = () => {
      const { scrollTop } = view;
      if (scrollTop <= 0) {
        rowsInViewRef.current = undefined;
        return;
      }
      const cached = layoutRef.current;
      const usable =
        cached && view.scrollHeight === cached.scrollHeight && cached.elements[0]?.isConnected;
      const layout = usable ? cached : readAnchorLayout(view);
      const viewTop = view.getBoundingClientRect().top;
      // Unlike the card shells, section headers can themselves glide between commits.
      const moving = layout.sections.some(({ style }) => style.translate || style.scale);
      const before = usable && !moving ? rowsInViewRef.current : undefined;
      if (before) {
        const anchorLine = viewTop + layout.scrollPaddingTop;
        // A sibling can move the view without a list commit; the rows move with it.
        const shift = viewTop - before.viewTop - (scrollTop - before.scrollTop);
        if (before.prevBottom + shift <= anchorLine && before.firstBottom + shift > anchorLine) {
          for (const anchor of before.anchors) anchor.top += shift;
          before.scrollTop = scrollTop;
          before.viewTop = viewTop;
          before.prevBottom += shift;
          before.firstBottom += shift;
          return;
        }
      }
      layoutRef.current = moving ? undefined : layout;
      rowsInViewRef.current = rowsInView(
        view,
        layout,
        viewTop,
        latestRowsRef.current,
        sectionRowKey,
        getRowId,
        before?.low
      );
    };
    view.addEventListener('scroll', record, { passive: true });
    return () => view.removeEventListener('scroll', record);
  }, [getRowId, sectionRowKey, viewRef]);
};

/**
 * How long a mouse resting on the cards still holds them: a click comes within moments of the move
 * that aimed it, and a longer hold only delays the move the reader then sees anyway.
 */
export const MOUSE_REST_HOLD_MS = 700;

/**
 * Whether a pointer is over the cards, which holds their order, and the handlers of the card list
 * that follow it. A mouse is over them from its enter, or a move for a list drawn under a resting
 * pointer, until it leaves or rests for `MOUSE_REST_HOLD_MS`: a mouse parked over a list that fills
 * the view would otherwise keep it stale for as long as it rests, and its next move holds again.
 * A finger's pointer leaves as it lifts, before the tap's
 * mousedown, mouseup and click, and that mousedown moves focus off a card: let go there, a new
 * order would swap the cards between the mousedown and the mouseup, and the click would miss what
 * was tapped. A finger holds until its tap's click, or lets go at once after a pointercancel, when
 * it scrolled instead. A press holds as well, with no time limit until its release: React runs the
 * updates of a pointer's enter and moves at its continuous priority, and the press's focus change
 * renders at the discrete one, which can leave them out; the pointerdown is discrete too.
 */
export const usePointerOverCards = () => {
  // A mouse at rest lets go by time; a pen, a finger or a press never does, so they hold apart.
  const [mouseInside, setMouseInside] = useState(false);
  const [otherInside, setOtherInside] = useState(false);
  const cancelledRef = useRef(false);
  const releaseOnClickRef = useRef<() => void>(undefined);
  const restTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const stopResting = useCallback(() => {
    clearTimeout(restTimerRef.current);
    restTimerRef.current = undefined;
  }, []);
  const stopWaiting = useCallback(() => {
    const release = releaseOnClickRef.current;
    if (release) document.removeEventListener('click', release, true);
    releaseOnClickRef.current = undefined;
  }, []);
  useEffect(
    () => () => {
      stopWaiting();
      stopResting();
    },
    [stopResting, stopWaiting]
  );
  const letGo = useCallback(() => {
    setMouseInside(false);
    setOtherInside(false);
  }, []);
  const onPointerEnter = useCallback(
    (event?: PointerEvent<HTMLElement>) => {
      if (event?.pointerType !== 'mouse') {
        setOtherInside(true);
        return;
      }
      setMouseInside(true);
      stopResting();
      // A press holds until it is released; only a mouse at rest lets go.
      if (event.buttons) return;
      restTimerRef.current = setTimeout(() => setMouseInside(false), MOUSE_REST_HOLD_MS);
    },
    [stopResting]
  );
  const onPointerDown = useCallback(
    (event?: PointerEvent<HTMLElement>) => {
      if (event?.pointerType !== 'mouse') {
        setOtherInside(true);
        return;
      }
      stopResting();
      setMouseInside(true);
    },
    [stopResting]
  );
  const onPointerCancel = useCallback(() => {
    cancelledRef.current = true;
  }, []);
  const onPointerLeave = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      const cancelled = cancelledRef.current;
      cancelledRef.current = false;
      stopWaiting();
      if (event.pointerType === 'mouse' || cancelled) {
        stopResting();
        letGo();
        return;
      }
      // The click is already aimed when this runs, in the capture phase.
      const release = () => {
        stopWaiting();
        letGo();
      };
      releaseOnClickRef.current = release;
      document.addEventListener('click', release, true);
    },
    [letGo, stopResting, stopWaiting]
  );
  return {
    pointerInside: mouseInside || otherInside,
    onPointerEnter,
    onPointerMove: onPointerEnter,
    onPointerDown,
    onPointerUp: (event: PointerEvent<HTMLElement>) => {
      if (event.pointerType === 'mouse') onPointerEnter(event);
    },
    onPointerLeave,
    onPointerCancel,
    onTouchEnd: (event: TouchEvent<HTMLElement>) => {
      // A long press consumes the release click, so there is no click left to wait for.
      if (!event.defaultPrevented) return;
      stopWaiting();
      letGo();
    },
  };
};
