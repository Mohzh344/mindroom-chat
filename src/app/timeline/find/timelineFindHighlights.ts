import { readableScrollBounds } from '../../ui/styles/threadHeaderInset';
import { timelineFindPattern, type TimelineFindOccurrence } from './timelineFindIndex';
import { createFindText, isFindBlock, isFindPreformatted } from './timelineFindText';

const ALL = 'mindroom-find';
const ACTIVE = 'mindroom-find-active';
const ACTIVE_ROW = 'data-find-active-row';
const ROW = '[data-message-id]';
const SEARCHABLE = '[data-find-searchable]';
const OVERVIEW_TITLE = '[data-find-overview-searchable="true"]';
const IGNORE_TEXT = '[data-find-ignore], [role="toolbar"], [aria-hidden="true"]';
const IGNORE = `${IGNORE_TEXT}, button:not([data-find-searchable="sender"])`;

const panes = new Map<string, { all: Range[]; active: Range | null }>();
const highlightRegistry = (): HighlightRegistry | undefined =>
  typeof CSS !== 'undefined' && 'highlights' in CSS && typeof Highlight !== 'undefined'
    ? CSS.highlights
    : undefined;

const rebuildHighlights = (): void => {
  const registry = highlightRegistry();
  if (!registry) return;
  const all = new Highlight();
  const active = new Highlight();
  active.priority = 1;
  for (const pane of panes.values()) {
    for (const range of pane.all) all.add(range);
    if (pane.active) active.add(pane.active);
  }
  if (all.size) registry.set(ALL, all);
  else registry.delete(ALL);
  if (active.size) registry.set(ACTIVE, active);
  else registry.delete(ACTIVE);
};

export function setPaneFindHighlights(paneId: string, all: Range[], active: Range | null): void {
  if (all.length || active) panes.set(paneId, { all, active });
  else panes.delete(paneId);
  rebuildHighlights();
}

export function clearPaneFindHighlights(paneId: string): void {
  if (panes.delete(paneId)) rebuildHighlights();
}

type Segment = { node: Text; start: number; end: number; offset: number; length: number };
const preservesWhitespace = (whiteSpace: string) =>
  /^(pre|pre-wrap|break-spaces)$/.test(whiteSpace);

const subtreeRanges = (root: HTMLElement, pattern: RegExp): Range[] => {
  const segments: Segment[] = [];
  const projection = createFindText<Text>((node, start, end, offset, length) => {
    segments.push({ node, start, end, offset, length });
  });
  const read = (element: Element, preserve: boolean) => {
    for (const node of element.childNodes) {
      if (node instanceof Text) projection.add(node.data, preserve, node);
      if (!(node instanceof Element) || node.matches(`${IGNORE}, ${SEARCHABLE}, ${ROW}`)) continue;
      const tag = node.localName;
      const block = isFindBlock(tag);
      if (block) projection.blockBreak();
      const whiteSpace = node instanceof HTMLElement ? node.style.whiteSpace : '';
      read(
        node,
        whiteSpace ? preservesWhitespace(whiteSpace) : preserve || isFindPreformatted(tag)
      );
      if (block) projection.blockBreak();
    }
  };
  read(root, preservesWhitespace(root.style.whiteSpace || getComputedStyle(root).whiteSpace));

  const ranges: Range[] = [];
  let segmentIndex = 0;
  for (const match of projection.text().matchAll(pattern)) {
    const start = match.index;
    const end = start + match[0].length;
    // Synthetic spaces between blocks do not have their own DOM text node.
    while ((segments[segmentIndex]?.end ?? Infinity) <= start) segmentIndex += 1;
    const first = segments[segmentIndex];
    if (!first || first.start >= end) continue;
    while ((segments[segmentIndex + 1]?.start ?? Infinity) < end) segmentIndex += 1;
    const last = segments[segmentIndex] ?? first;
    const range = root.ownerDocument.createRange();
    range.setStart(first.node, first.offset + Math.max(0, start - first.start));
    range.setEnd(last.node, last.offset + (end >= last.end ? last.length : end - last.start));
    ranges.push(range);
  }
  return ranges;
};

/** Collects the ranges of this pane's mounted rows without rewriting or wrapping message text. */
export function collectPaneFindRanges(
  root: HTMLElement,
  patternOrQuery: RegExp | string,
  activeOccurrence: TimelineFindOccurrence | undefined,
  includeOverviewTitle = false
): { all: Range[]; activeRange: Range | null } {
  root.querySelectorAll(`[${ACTIVE_ROW}]`).forEach((row) => row.removeAttribute(ACTIVE_ROW));
  const pattern =
    typeof patternOrQuery === 'string' ? timelineFindPattern(patternOrQuery) : patternOrQuery;
  const selector = includeOverviewTitle ? `${SEARCHABLE}, ${OVERVIEW_TITLE}` : SEARCHABLE;
  const all: Range[] = [];
  let activeRange: Range | null = null;
  if (!pattern) return { all, activeRange };

  const fallback = !highlightRegistry();
  for (const row of root.querySelectorAll<HTMLElement>(ROW)) {
    const active =
      activeOccurrence?.eventId === row.dataset.messageId ? activeOccurrence : undefined;
    if (fallback && active) row.setAttribute(ACTIVE_ROW, 'true');
    const counts = new Map<string, number>();
    let eventIndex = 0;
    let closest = Infinity;
    let sameField = false;
    for (const subtree of row.querySelectorAll<HTMLElement>(selector)) {
      if (subtree.closest(ROW) !== row) continue;
      if (includeOverviewTitle && subtree.matches(OVERVIEW_TITLE)) {
        if (!subtree.closest(IGNORE_TEXT)) all.push(...subtreeRanges(subtree, pattern));
        continue;
      }
      if (subtree.closest(IGNORE)) continue;
      const field = subtree.dataset.findSearchable;
      if (field !== 'sender' && field !== 'body' && field !== 'caption' && field !== 'transcript')
        continue;
      let index = counts.get(field) ?? 0;
      for (const range of subtreeRanges(subtree, pattern)) {
        all.push(range);
        if (active) {
          const inField = field === active.field;
          const distance = Math.abs(
            inField ? active.occurrenceInField - index : active.occurrenceInEvent - eventIndex
          );
          if ((inField && !sameField) || (inField === sameField && distance < closest)) {
            activeRange = range;
            closest = distance;
            sameField = inField;
          }
        }
        index += 1;
        eventIndex += 1;
      }
      counts.set(field, index);
    }
  }
  return { all, activeRange };
}

/** Closed disclosures still contribute ranges, but only the active result opens them. */
export function revealActiveRangeDetails(range: Range | null): void {
  if (!range) return;
  for (const node of [range.startContainer, range.endContainer]) {
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      if (parent instanceof HTMLDetailsElement && !parent.open) parent.open = true;
    }
  }
}

export const readActiveRangeRect = (range: Range | null): DOMRect | undefined =>
  range?.getClientRects?.()[0] ?? range?.getBoundingClientRect?.();

const centerIfClipped = (start: number, end: number, min: number, max: number): number =>
  start < min || end > max ? (start + end - min - max) / 2 : 0;

/** Reveal the active line in its code scrollport before aligning it below Find's pill. */
export function scrollActiveRangeIntoView(
  range: Range | null,
  scrollContainer: HTMLElement | null,
  obscuredTop = 72
): boolean {
  if (!range || !scrollContainer) return false;
  revealActiveRangeDetails(range);
  let rect = readActiveRangeRect(range);
  if (!rect || (!rect.width && !rect.height)) return false;

  let scrolledCode = false;
  const code = range.startContainer.parentElement?.closest<HTMLElement>('[data-code-block-scroll]');
  if (code && scrollContainer.contains(code)) {
    const box = code.getBoundingClientRect();
    const x = box.left + code.clientLeft;
    const y = box.top + code.clientTop;
    const dx = centerIfClipped(rect.left, rect.right, x, x + code.clientWidth);
    const dy = centerIfClipped(rect.top, rect.bottom, y, y + code.clientHeight);
    const { scrollLeft, scrollTop } = code;
    if (dx) code.scrollLeft += dx;
    if (dy) code.scrollTop += dy;
    scrolledCode = code.scrollLeft !== scrollLeft || code.scrollTop !== scrollTop;
    if (scrolledCode) rect = readActiveRangeRect(range) ?? rect;
  }

  const viewport = scrollContainer.getBoundingClientRect();
  const bounds = readableScrollBounds(scrollContainer);
  const top = Math.max(bounds.top, viewport.top + obscuredTop);
  const { bottom } = bounds;
  const delta = centerIfClipped(rect.top, rect.bottom, top, bottom);
  const before = scrollContainer.scrollTop;
  if (delta) scrollContainer.scrollTop = Math.max(0, before + delta);
  return scrolledCode || scrollContainer.scrollTop !== before;
}
