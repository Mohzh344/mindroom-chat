import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { measureDeepTracePhase } from '../../diagnostics/deepTrace';
import { usePanePaused } from '../../lib/hooks/usePaneCollapsed';
import type { ScrollAnchorMemory } from '../../ui/scrollAnchorMemory';

const BLOCK_CARDS = 12;
const BUFFER_BLOCKS = 1;
const WIDTH_SETTLE_MS = 80;
const SHELL = '[data-scroll-anchor]';
const HEARD = 'pointerdown pointerup pointercancel dragstart dragend blur wheel keydown'.split(' ');
const defaultRowId = (row: Element) => row.getAttribute('data-scroll-anchor') ?? undefined;
const cardId = (element: Element | null | undefined, getRowId = defaultRowId) => {
  const shell = element?.closest(SHELL);
  return shell ? getRowId(shell) : undefined;
};
export type CompactBlockRow = string | { key: string; height: number; ids: string[] };
type StyleCache = {
  key: string;
  gap: number;
  fontFamily: string;
  fontSize: string;
};
type LayoutSnapshot = {
  inputs: string;
  styleKey: string;
  gap: number;
  rows: { id?: string; spacerKeys?: string[]; top: number; bottom: number }[];
};
type Geometry = {
  heights: Map<string, number>;
  fresh: Set<string>;
  visible: string[];
  gap: number;
  metrics?: string;
  styleCache?: StyleCache;
};
const rooms = new WeakMap<ScrollAnchorMemory, Map<string, Geometry>>();
const fontRevisions = new WeakMap<FontFaceSet, { value: number }>();

const readFontRevision = () => {
  const { fonts } = document as Partial<Document>;
  if (!fonts) return 0;
  const current = fontRevisions.get(fonts);
  if (current) return current.value;
  // One listener per document font set keeps counting even when Activity disconnects every pane.
  const revision = { value: 0 };
  fontRevisions.set(fonts, revision);
  fonts.addEventListener('loadingdone', () => {
    revision.value += 1;
  });
  return revision.value;
};

type Options = {
  groups: Record<string, string[]>;
  scrollRef: RefObject<HTMLElement | null>;
  contentRef: RefObject<HTMLElement | null>;
  memory: ScrollAnchorMemory;
  roomId: string;
  target?: string;
  protectedId?: string;
  records?: ReadonlyMap<string, unknown>;
  indexPending?: boolean;
  peekTarget?: string;
  getRowId?: (row: Element) => string | undefined;
};

export function useCompactBlocks(options: Options) {
  const { groups, scrollRef, contentRef, memory, roomId } = options;
  const { peekTarget, protectedId, records, indexPending, getRowId = defaultRowId } = options;
  const paused = usePanePaused();
  const target = peekTarget ?? options.target;
  const state = useMemo(() => {
    const empty: Geometry = { heights: new Map(), fresh: new Set(), visible: [], gap: 0 };
    return {
      geometry: rooms.get(memory)?.get(roomId) ?? empty,
      saved: memory.get(roomId),
      order: undefined as string | undefined,
      blank: new Map<string, boolean>(),
      reachable: undefined as string | undefined,
      placed: false,
      left: false,
      allowProbe: true,
      end: false,
      input: 0,
      onWrite: undefined as (() => void) | undefined,
      measure: undefined as ((reason?: 'scroll' | 'advance' | 'check') => boolean) | undefined,
      wake: undefined as (() => void) | undefined,
      clearResizeTimer: undefined as (() => void) | undefined,
      gesture: undefined as { id: string; pointer?: number } | undefined,
    };
  }, [memory, roomId]);
  if (!state.placed) {
    const latestSaved = memory.get(roomId);
    if (latestSaved) state.saved = latestSaved;
  }
  const { geometry, saved } = state;
  const savedScrollTopRef = useRef<{ roomId: string; scrollTop: number } | undefined>(undefined);
  const restoredScrollTopRef = useRef<number | undefined>(undefined);
  const { heights, fresh, gap } = geometry;
  const [, render] = useReducer((revision: number) => revision + 1, 0);
  const { blocks, grouped, index } = useMemo(() => {
    const nextBlocks: string[][] = [];
    const nextIndex = new Map<string, number>();
    const nextGrouped = Object.entries(groups).map(([key, ids]) => {
      const start = nextBlocks.length;
      for (let i = 0; i < ids.length; i += BLOCK_CARDS) {
        const block = ids.slice(i, i + BLOCK_CARDS);
        block.forEach((id) => nextIndex.set(id, nextBlocks.length));
        nextBlocks.push(block);
      }
      return { key, start, end: nextBlocks.length };
    });
    return { blocks: nextBlocks, grouped: nextGrouped, index: nextIndex };
  }, [groups]);
  // A card that drew nothing (no view model) has no height to wait for until its record comes or
  // goes: then it is measured like a new card, so it takes its space wherever the reader is.
  const drawn = (id: string) => state.blank.get(id) !== !!records?.has(id);
  const missing = blocks.findIndex((block) => block.some((id) => !heights.has(id) && drawn(id)));
  const order = useMemo(() => JSON.stringify(groups), [groups]);
  const small = index.size <= 2 * BLOCK_CARDS;
  // A dirty height still occupies space. Only undiscovered space delays placement.
  const extentComplete = missing < 0 || small;
  // The blocks of `ids`, each buffered alone: with unmeasured blocks between, they can be far.
  const slots = (ids: string[]) =>
    [...new Set(ids.flatMap((id) => index.get(id) ?? []))].sort((a, b) => a - b);
  // Offsets through a block are real once it and its buffer are measured.
  const known = (slot: number | undefined) =>
    slot !== undefined && (extentComplete || slot + BUFFER_BLOCKS < missing);
  // One destination places the list: `target` (its caller places it once it is ready), else the
  // saved place, for as long as the anchor memory follows it (`back` until its first write): its
  // cards that are shown stay mounted, also one that joins the order later. Warm ones were in
  // view when the list was left and place at once on their cached heights; cold ones wait for
  // their prefix, and an address's one card, while the index loads, for a native range that
  // reaches it. With none shown, Back waits for cards the index may still bring, then until the
  // layout finds every card down to the saved screen measured (`reachable`, like the range).
  const follows = !!saved?.scrollTop && !state.left;
  const back = follows && !state.placed;
  const savedKeys = saved?.anchors.map(({ key }) => key) ?? [];
  const survivors = savedKeys.filter((id) => index.has(id));
  const backSlot = slots(survivors).at(-1);
  const warm = survivors.some((id) => geometry.visible.includes(id));
  const arriving = indexPending && savedKeys.some((id) => !index.has(id) && !records?.has(id));
  const reached = state.reachable === order;
  const first = blocks[missing]?.find((id) => !heights.has(id) && drawn(id));
  const placeReady =
    !follows ||
    warm ||
    (backSlot === undefined
      ? !back || (!arriving && (extentComplete || reached))
      : known(backSlot) && (!indexPending || savedKeys.length > 1 || reached));
  const targetSlot = target === undefined ? undefined : index.get(target);
  const targetReady = known(targetSlot);
  // A room Back peek with an explicit target needs its prefix and a placeable window, not the
  // rest of the extent. A warm peek or forward push can use the geometry it already has.
  const indexedPreview = peekTarget !== undefined && targetSlot !== undefined;
  const previewNeedsLayout = indexedPreview && (!targetReady || !placeReady);
  const awaitingPeekWrite = paused && indexedPreview && back && !warm;
  const freezeDiscovery = paused && !previewNeedsLayout && !awaitingPeekWrite;
  // A new order, and a new mount, is drawn where the list is, or where Back puts it: the block
  // `here`, by the heights there are. The cards that were in view stay mounted wherever they
  // went, so what places the list (the anchor memory, the browser) chooses as among all cards.
  const moved = state.order !== order;
  const seen = moved && !freezeDiscovery ? [] : slots(geometry.visible);
  const savedTop = savedScrollTopRef.current;
  const liveScrollTop =
    (savedTop?.roomId === roomId ? savedTop.scrollTop : undefined) ??
    (freezeDiscovery ? undefined : scrollRef.current?.scrollTop);
  const offset = (back && placeReady ? saved?.scrollTop : liveScrollTop) ?? 0;
  let here = 0;
  for (let end = 0; offset > 0 && here < blocks.length - 1; here += 1) {
    for (const id of blocks[here]!) end += (heights.get(id) ?? 0) + gap;
    if (end > offset) break;
  }
  let reader = seen.length ? seen : [here];
  if (freezeDiscovery && moved && !reader.includes(here))
    reader = [here, ...reader].sort((a, b) => a - b);
  const held = [...(follows ? survivors : []), ...(moved && state.order ? geometry.visible : [])];
  // Beside them stay the target's block and, for End, the blocks that fill the last screen.
  const wanted = targetReady ? [...reader, targetSlot!] : [...reader];
  const screen = state.end && !freezeDiscovery ? (scrollRef.current?.clientHeight ?? 0) : 0;
  for (let slot = blocks.length - 1, room = screen; slot >= 0 && room > 0; slot -= 1) {
    wanted.push(slot);
    for (const id of blocks[slot]!) room -= (heights.get(id) ?? 0) + gap;
  }
  const near = (slot: number) => wanted.some((at) => Math.abs(slot - at) <= BUFFER_BLOCKS);
  // A stale offscreen probe can split a gap and clamp a deep scroll offset in WebKit.
  // Refresh occupied heights at the top, or measure the shells as they enter the window.
  let probe = -1;
  if (!paused || previewNeedsLayout) {
    probe =
      missing >= 0 || reader[0]! > 0
        ? missing
        : blocks.findIndex((block) => block.some((id) => !fresh.has(id)));
  }
  const active = contentRef.current?.ownerDocument?.activeElement;
  const focused =
    active && contentRef.current?.contains(active) ? cardId(active, getRowId) : undefined;
  const retained = new Set([focused, protectedId, state.gesture?.id, ...held]);
  const projectedIds: string[] = [];
  const spacers = new Map<string, string[]>();
  const rows = grouped.map(({ key: groupKey, start, end }) => {
    const group: CompactBlockRow[] = [];
    for (let slot = start; slot < end; slot += 1) {
      // A band's cards mount with or without a height: only cards outside wait for the probe.
      const inBand = small || near(slot) || (state.allowProbe && slot === probe);
      for (const id of blocks[slot]!) {
        const height = heights.get(id);
        if (inBand || retained.has(id)) {
          projectedIds.push(id);
          group.push(id);
        } else if (height) {
          const tail = group.at(-1);
          if (tail && typeof tail !== 'string') {
            tail.ids.push(id);
            tail.height += height + gap;
          } else {
            // Keyed by the card before it: React then moves no mounted card around a spacer,
            // which would drop the card's focus and, with it, the place in the list.
            const spacer = { key: `${groupKey}:${tail ?? ''}`, height, ids: [id] };
            spacers.set(spacer.key, spacer.ids);
            group.push(spacer);
          }
        }
      }
    }
    return group;
  });
  const mounted = useRef<string[]>([]);
  const liveIds =
    projectedIds.length === mounted.current.length &&
    projectedIds.every((id, i) => id === mounted.current[i])
      ? mounted.current
      : projectedIds;
  const liveIdSet = useMemo(() => new Set(liveIds), [liveIds]);
  useEffect(() => {
    if (freezeDiscovery) return undefined;
    const [view, content] = [scrollRef.current, contentRef.current];
    if (!view || !content || typeof window === 'undefined') return undefined;
    // Heights last with the place to go back to; else for the last eight rooms that mounted.
    const cache = rooms.get(memory) ?? new Map<string, Geometry>();
    cache.delete(roomId);
    rooms.set(memory, cache.set(roomId, geometry));
    const idle = [...cache.keys()].filter((id) => id !== roomId && !memory.get(id)?.scrollTop);
    if (idle.length > 7) cache.delete(idle[0]!);
    let frame = 0;
    let checkLayout = false;
    let observedWidth = content.getBoundingClientRect().width;
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const clearResizeTimer = () => {
      clearTimeout(resizeTimer);
      resizeTimer = undefined;
    };
    const schedule = () => {
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0;
          const reason = checkLayout ? 'check' : 'advance';
          checkLayout = false;
          if (state.measure?.(reason)) {
            state.allowProbe = true;
            render();
          }
        });
    };
    const scroll = () => {
      if (!state.measure) return;
      clearResizeTimer();
      const isRestoredScroll =
        restoredScrollTopRef.current !== undefined &&
        view.scrollTop === restoredScrollTopRef.current;
      if (isRestoredScroll) {
        restoredScrollTopRef.current = undefined;
      }
      const takeover =
        !isRestoredScroll && !state.placed && !!state.saved?.scrollTop && view.scrollTop !== 0;
      if (takeover) state.placed = state.left = true;
      const wake = takeover || state.end;
      state.end = false;
      if (state.measure() || wake) flushSync(render);
    };
    const onResize = () => {
      if (!state.measure) return;
      checkLayout = true;
      const nextWidth = content.getBoundingClientRect().width;
      if (
        observedWidth > 0 &&
        nextWidth > 0 &&
        (nextWidth !== observedWidth || resizeTimer !== undefined)
      ) {
        observedWidth = nextWidth;
        cancelAnimationFrame(frame);
        frame = 0;
        clearResizeTimer();
        resizeTimer = setTimeout(() => {
          resizeTimer = undefined;
          schedule();
        }, WIDTH_SETTLE_MS);
        return;
      }
      clearResizeTimer();
      observedWidth = nextWidth;
      schedule();
    };
    const observer =
      typeof ResizeObserver === 'function' ? new ResizeObserver(onResize) : undefined;
    // A card that resizes resizes the content.
    for (const node of [view, content]) observer?.observe(node);
    state.wake = schedule;
    state.clearResizeTimer = clearResizeTimer;
    schedule();
    const { fonts } = document;
    const fontsChanged = () => {
      clearResizeTimer();
      checkLayout = true;
      schedule();
    };
    fonts?.addEventListener('loadingdone', fontsChanged);
    const track = (event: Event) => {
      const { type, target } = event;
      if (/down|wheel/.test(type)) state.input += 1; // What the reader scrolls with.
      const pointer = (event as Partial<PointerEvent>).pointerId;
      if (type === 'pointerdown' || type === 'dragstart') {
        const id =
          target instanceof Element && content.contains(target) && cardId(target, getRowId);
        if (id) state.gesture = { id, pointer };
      } else if (
        type === 'dragend' ||
        target === window ||
        (pointer !== undefined && pointer === state.gesture?.pointer)
      )
        state.gesture = undefined;
    };
    HEARD.forEach((event) => window.addEventListener(event, track, true));
    view.addEventListener('scroll', scroll, { passive: true });
    return () => {
      state.wake = undefined;
      state.clearResizeTimer = undefined;
      clearResizeTimer();
      observer?.disconnect();
      HEARD.forEach((event) => window.removeEventListener(event, track, true));
      fonts?.removeEventListener('loadingdone', fontsChanged);
      cancelAnimationFrame(frame);
      view.removeEventListener('scroll', scroll);
    };
  }, [contentRef, freezeDiscovery, geometry, getRowId, memory, roomId, scrollRef, state]);
  useLayoutEffect(() => {
    const view = scrollRef.current;
    const pending = savedScrollTopRef.current;
    if (view && pending?.roomId === roomId && view.clientHeight > 0) {
      if (view.scrollTop !== pending.scrollTop) {
        view.scrollTop = pending.scrollTop;
        restoredScrollTopRef.current = view.scrollTop;
      }
      savedScrollTopRef.current = undefined;
    }
    return () => {
      geometry.styleCache = undefined;
      // Capture scrollTop before `<Activity mode="hidden">` sets `display: none` (which resets
      // scrollTop to 0 in WebKit); never overwrite from a zero-sized hidden element.
      if (view && view.clientHeight > 0) {
        savedScrollTopRef.current = { roomId, scrollTop: view.scrollTop };
      }
      restoredScrollTopRef.current = undefined;
      state.placed = false;
      state.left = false;
      state.reachable = undefined;
      state.allowProbe = true;
    };
  }, [geometry, roomId, scrollRef, state]);
  useLayoutEffect(() => {
    mounted.current = liveIds;
    if (freezeDiscovery) {
      state.end = false;
      // Check computed styles on return, but keep offscreen heights fresh if metrics match.
      geometry.styleCache = undefined;
      return undefined;
    }
    const [view, content] = [scrollRef.current, contentRef.current];
    if (!view || !content || typeof window === 'undefined') return undefined;
    // Mounting a probe can trigger another commit before the next frame.
    state.allowProbe = false;
    if (records && !indexPending)
      for (const kept of [heights, fresh])
        for (const id of kept.keys()) if (!records.has(id) && !index.has(id)) kept.delete(id);
    // The view shows a spacer, or the saved place came into reach: the next render is before
    // the paint, not on a frame.
    let hole = false;
    let measuredTop: number | undefined;
    let snapshot: LayoutSnapshot | undefined;
    let savedAnchorTop: number | undefined;
    let firstUnknownTop: number | undefined;
    const scanLayout = (inputs: string, styleKey: string, width: number, fontRevision: number) => {
      let styleCache = geometry.styleCache;
      if (!styleCache || styleCache.key !== styleKey) {
        const style = getComputedStyle(content);
        styleCache = {
          key: styleKey,
          gap: Number.parseFloat(style.rowGap) || 0,
          fontFamily: style.fontFamily,
          fontSize: style.fontSize,
        };
        geometry.styleCache = styleCache;
      }
      const measuredGap = styleCache.gap;
      const metrics = `${width}|${styleCache.fontFamily}|${styleCache.fontSize}|${measuredGap}|${fontRevision}`;
      let changed = metrics !== geometry.metrics;
      if (changed) fresh.clear();
      const { top } = view.getBoundingClientRect();
      const scrollTop = view.scrollTop;
      measuredTop = scrollTop;
      Object.assign(geometry, { metrics, gap: measuredGap });
      for (const id of liveIds) fresh.add(id);
      savedAnchorTop = undefined;
      firstUnknownTop = undefined;
      // An inert copy animates a card's leave: it is not the card.
      const rowsNow = `${SHELL}:not([inert]), [data-compact-spacer]`;
      const measuredRows: LayoutSnapshot['rows'] = [];
      for (const row of content.querySelectorAll<HTMLElement>(rowsNow)) {
        const rect = row.getBoundingClientRect();
        const at = scrollTop + rect.top - top;
        const bottom = scrollTop + rect.bottom - top;
        const id = row.hasAttribute('data-scroll-anchor') ? getRowId(row) : undefined;
        if (id !== undefined) {
          // A mounted card's height is in no spacer: only a discovered one changes the rows.
          if (!heights.has(id)) changed = true;
          heights.set(id, rect.height);
          if (id === savedKeys[0]) savedAnchorTop = at;
          if (id === first && backSlot === undefined) firstUnknownTop = at;
          measuredRows.push({ id, top: at, bottom });
        } else {
          const spacerKeys = spacers.get(row.dataset.compactSpacer ?? '');
          if (spacerKeys) measuredRows.push({ spacerKeys, top: at, bottom });
        }
      }
      for (const id of liveIds) if (!heights.has(id)) state.blank.set(id, !!records?.has(id));
      snapshot = { inputs, styleKey, gap: measuredGap, rows: measuredRows };
      return changed;
    };
    const layout = (clientHeight: number, changed: boolean) => {
      const { rows: measuredRows, gap: measuredGap } = snapshot!;
      const top = measuredTop!;
      const bottom = top + clientHeight;
      const visible: string[] = [];
      let low = 0;
      let high = measuredRows.length;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (measuredRows[middle]!.bottom > top) high = middle;
        else low = middle + 1;
      }
      for (let i = low; i < measuredRows.length; i += 1) {
        const row = measuredRows[i]!;
        if (row.top >= bottom) break;
        if (row.bottom <= top) continue;
        if (row.id !== undefined) {
          if (row.top + (heights.get(row.id) ?? 0) > top) visible.push(row.id);
          continue;
        }
        let edge = row.top;
        for (const key of row.spacerKeys!) {
          if (edge >= bottom) break;
          const next = edge + (heights.get(key) ?? 0);
          if (next > top) visible.push(key);
          edge = next + measuredGap;
        }
      }
      // The saved place and how far the list reaches, in scroll pixels.
      const goal =
        savedAnchorTop === undefined
          ? (saved?.scrollTop ?? 0)
          : savedAnchorTop - (saved?.anchors[0]?.offset ?? 0);
      const reach =
        firstUnknownTop === undefined
          ? known(backSlot)
            ? view.scrollHeight - clientHeight + 1
            : -Infinity
          : firstUnknownTop - clientHeight;
      hole = follows && !placeReady && state.reachable !== order && goal <= reach;
      if (hole) state.reachable = order;
      if (back && !state.placed) return changed || hole;
      if (visible.length) geometry.visible = visible;
      state.order = order;
      hole = hole || visible.some((id) => !liveIdSet.has(id));
      // A Back placed or retired since this render is dropped by the next one.
      return changed || hole || back || (!!visible.length && `${slots(visible)}` !== `${reader}`);
    };
    let canMeasure = false;
    let pending = !small && probe >= 0;
    const runLayout = (reason?: 'scroll' | 'check') =>
      measureDeepTracePhase('compactBlocks.layout', () => {
        const { width, height } = content.getBoundingClientRect();
        const clientHeight = view.clientHeight;
        const fontRevision = readFontRevision();
        const inputs = `${width}|${height}|${clientHeight}|${fontRevision}`;
        const root = document.documentElement;
        const styleKey = `${fontRevision}|${root.style.fontSize}|${root.className}|${content.className}|${content.style.fontSize}|${content.style.fontFamily}|${content.style.rowGap}`;
        const valid = snapshot?.inputs === inputs && snapshot.styleKey === styleKey;
        // ResizeObserver also reports size changes the commit just measured, including probes.
        if (reason === 'check' && valid) return false;
        canMeasure = width > 0 && clientHeight > 0;
        if (!canMeasure) {
          snapshot = undefined;
          return false;
        }
        let discovered = false;
        if (reason === 'scroll' && valid) measuredTop = view.scrollTop;
        else discovered = scanLayout(inputs, styleKey, width, fontRevision);
        const changed = layout(clientHeight, discovered);
        pending ||= changed;
        return changed;
      });
    runLayout();
    const hasWork = () => canMeasure && (pending || (back && state.placed));
    state.onWrite = () => {
      // Measure the first cold peek write even if clamping kept scrollTop unchanged, then freeze
      // with the band that is actually visible.
      const firstColdPeekWrite = awaitingPeekWrite && state.placed;
      if (
        (firstColdPeekWrite || view.scrollTop !== measuredTop) &&
        runLayout() &&
        (firstColdPeekWrite || hole)
      )
        render();
      else if (hasWork()) state.wake?.();
    };
    state.measure = (reason = 'scroll') => {
      if (reason === 'scroll') return runLayout(reason);
      state.end = false;
      // Advance from the last pass; only an external invalidation needs fresh geometry.
      if (reason === 'check') runLayout(reason);
      return hasWork();
    };
    if (hole) render();
    else if (hasWork() || (back && placeReady)) state.wake?.();
    return () => {
      state.onWrite = undefined;
      state.measure = undefined;
    };
  });
  // The scrollbar's End reads the extent once the last screen is mounted and measured: cached
  // heights that a width or font change left stale are not the list's end. The second render
  // counts with the first's heights. Not while the extent is still discovered (a render grows
  // it), nor for a small list, all mounted. An End that scrolls nothing ends with the next frame.
  const prepareEnd = () => {
    if (small || paused) return;
    state.clearResizeTimer?.();
    state.end = true;
    flushSync(render);
    flushSync(render);
    state.wake?.();
  };
  // Retires a waiting Back with a real state update so React commits `placeReady` before any
  // bailed-out render can observe the mutated progress flags without running layout effects.
  const retireBack = () => {
    const waiting = back;
    state.placed = state.left = true;
    if (waiting) render();
  };
  return {
    rows,
    liveIds,
    extentComplete,
    placeReady,
    targetReady,
    prepareEnd,
    retireBack,
    progress: state,
  };
}
