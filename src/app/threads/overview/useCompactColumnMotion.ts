import {
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
} from 'react';
import { arrayMove } from '@dnd-kit/sortable';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { restartCssAnimation } from '../../ui/cssMotion';
import { motionAllowed } from '../../ui/listMotion';
import { mergeVisibleSectionOrder } from './compactColumnsLayout';
import type { CompactThreadSectionId } from './compactThreadSections';

import { columnFlip, COLUMN_FLIP_DURATION_MS } from './CompactThreadColumns.css';

export type UseCompactColumnMotionOptions = {
  boardRef: RefObject<HTMLDivElement | null>;
  readRtl: () => boolean;
  sectionIds: readonly CompactThreadSectionId[];
  fullOrder?: readonly CompactThreadSectionId[];
  foldedSignature: string;
  onToggleFold: (id: CompactThreadSectionId) => void;
  onReorder: (order: CompactThreadSectionId[]) => void;
};

/**
 * Owns smooth collapse/expand FLIP glides (capturing fresh rects right before toggling so layout
 * resizes never leave stale measurements) and `Alt+ArrowLeft/Right` keyboard column reordering
 * with focus retention and `ShortcutRoot` isolation. Pointer drag-and-drop is handled by `@dnd-kit`.
 */
export const useCompactColumnMotion = ({
  boardRef,
  readRtl,
  sectionIds,
  fullOrder,
  foldedSignature,
  onToggleFold,
  onReorder,
}: UseCompactColumnMotionOptions) => {
  const columnElsRef = useRef(new Map<CompactThreadSectionId, HTMLElement>());
  const pendingFlipRef = useRef<Map<CompactThreadSectionId, DOMRect> | null>(null);
  const pendingFocusRef = useRef<{ id: CompactThreadSectionId; reveal?: true } | null>(null);
  const running = useRef(new Set<() => void>());
  const cancelColumnMotion = useCallback(() => running.current.forEach((cancel) => cancel()), []);
  useLayoutEffect(() => cancelColumnMotion, [cancelColumnMotion]);
  const latestRef = useLatestRef({ sectionIds, fullOrder, onToggleFold, onReorder });

  const captureRects = useCallback((): Map<CompactThreadSectionId, DOMRect> => {
    const rects = new Map<CompactThreadSectionId, DOMRect>();
    columnElsRef.current.forEach((el, id) => rects.set(id, el.getBoundingClientRect()));
    return rects;
  }, []);

  const setColumnRef = useCallback(
    (id: CompactThreadSectionId) => (node: HTMLElement | null) => {
      if (node) columnElsRef.current.set(id, node);
      else columnElsRef.current.delete(id);
    },
    []
  );

  const layoutSignature = `${sectionIds.join(',')}|${foldedSignature}`;

  useLayoutEffect(() => {
    const prevRects = pendingFlipRef.current;
    pendingFlipRef.current = null;

    cancelColumnMotion();

    const scrollLeft = boardRef.current?.scrollLeft;
    const focus = pendingFocusRef.current;
    pendingFocusRef.current = null;
    if (focus) {
      const trigger = columnElsRef.current
        .get(focus.id)
        ?.querySelector<HTMLElement>('[data-compact-column-header], [data-compact-column-rail]');
      if (trigger && trigger.ownerDocument.activeElement !== trigger) {
        trigger.focus({ preventScroll: true });
      }
      if (focus.reveal) trigger?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }

    // Measure the destination after revealing it. Don't animate from the old viewport if it panned.
    if (!prevRects || scrollLeft !== boardRef.current?.scrollLeft || !motionAllowed()) return;
    const moves: { el: HTMLElement; dx: number }[] = [];
    columnElsRef.current.forEach((el, id) => {
      const from = prevRects.get(id);
      if (!from) return;
      const dx = from.left - el.getBoundingClientRect().left;
      if (Math.abs(dx) >= 0.5) moves.push({ el, dx });
    });
    moves.forEach(({ el, dx }) => {
      el.style.setProperty('--mr-column-flip-x', `${dx}px`);
      const cancel = restartCssAnimation(el, 'data-column-flip', COLUMN_FLIP_DURATION_MS + 120, {
        animationName: columnFlip,
        onCleanup: () => {
          el.style.removeProperty('--mr-column-flip-x');
          running.current.delete(cancel);
        },
      });
      running.current.add(cancel);
    });
  }, [boardRef, cancelColumnMotion, layoutSignature]);

  const handleHeaderClick = useCallback(
    (id: CompactThreadSectionId) => () => {
      pendingFlipRef.current = captureRects();
      const body = columnElsRef.current.get(id)?.querySelector('[data-compact-column-body]');
      if (body?.contains(body.ownerDocument.activeElement)) pendingFocusRef.current = { id };
      latestRef.current.onToggleFold(id);
    },
    [captureRects, latestRef]
  );

  const handleHeaderKeyDown = useCallback(
    (id: CompactThreadSectionId) => (event: ReactKeyboardEvent<HTMLElement>) => {
      if (
        !event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')
      ) {
        return;
      }
      // Stop bubbling to window so ShortcutRoot (leaveThread/openThread) never sees column reorder chords.
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent.stopPropagation();
      const { sectionIds: order, fullOrder: baseOrder, onReorder: reorder } = latestRef.current;
      const index = order.indexOf(id);
      if (index < 0) return;
      const step = (event.key === 'ArrowRight' ? 1 : -1) * (readRtl() ? -1 : 1);
      const nextIndex = index + step;
      if (nextIndex < 0 || nextIndex >= order.length) return;
      pendingFlipRef.current = captureRects();
      pendingFocusRef.current = { id, reveal: true };
      const nextVisible = arrayMove([...order], index, nextIndex);
      reorder(baseOrder ? mergeVisibleSectionOrder(baseOrder, nextVisible) : nextVisible);
    },
    [captureRects, latestRef, readRtl]
  );

  return {
    cancelColumnMotion,
    setColumnRef,
    handleHeaderClick,
    handleHeaderKeyDown,
  };
};
