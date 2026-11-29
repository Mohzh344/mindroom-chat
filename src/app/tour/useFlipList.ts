import { type RefObject, useLayoutEffect, useRef } from 'react';
import { onCssTransitionDone } from '../ui/cssMotion';
import { transition } from '../ui/styles/transition';
import { GLIDE_EASING, GLIDE_MS, prefersReducedMotion } from './tourMotion';

/**
 * Glides a list's rows to their new places when its order changes. A row that joins the rows
 * already there comes up a little as it fades in. Each row is measured by its layout offset
 * (`data-flip-key` identifies it across renders); transforms do not change that offset.
 */
export const useFlipList = (listRef: RefObject<HTMLElement | null>, order: string): void => {
  const tops = useRef(new Map<string, number>());
  const shownOrder = useRef(order);
  const stopRef = useRef<() => void>(undefined);
  useLayoutEffect(() => () => stopRef.current?.(), []);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const moved = shownOrder.current !== order && !prefersReducedMotion();
    shownOrder.current = order;
    if (moved) stopRef.current?.();
    const before = tops.current;
    const now = new Map<string, number>();
    const moves: { row: HTMLElement; dy: number; arrival: boolean }[] = [];
    list.querySelectorAll<HTMLElement>('[data-flip-key]').forEach((row) => {
      const key = row.dataset.flipKey;
      if (key === undefined) return;
      const top = row.offsetTop;
      now.set(key, top);
      if (!moved) return;
      const from = before.get(key);
      if (from === undefined ? before.size > 0 : from !== top) {
        moves.push({ row, dy: from === undefined ? 6 : from - top, arrival: from === undefined });
      }
    });
    tops.current = now;
    if (moves.length === 0) return;

    moves.forEach(({ row: { style }, dy, arrival }) => {
      style.transition = 'none';
      style.translate = `0px ${dy}px`;
      if (arrival) style.opacity = '0';
    });
    moves.forEach(({ row }) => void getComputedStyle(row).translate);
    const active = new Set<() => void>();
    const stop = () => active.forEach((cleanup) => cleanup());
    stopRef.current = stop;
    const timer = window.setTimeout(stop, GLIDE_MS + 120);
    moves.forEach(({ row, arrival }) => {
      const properties = arrival ? ['translate', 'opacity'] : ['translate'];
      const { style } = row;
      const cleanup = () => {
        if (!active.delete(cleanup)) return;
        detach();
        style.transition = '';
        style.translate = '';
        if (arrival) style.opacity = '';
        if (active.size === 0) window.clearTimeout(timer);
      };
      const detach = onCssTransitionDone(row, properties, cleanup);
      active.add(cleanup);
      style.transition = transition(properties, `${GLIDE_MS}ms`, GLIDE_EASING);
      style.translate = 'none';
      if (arrival) style.opacity = '1';
    });
  });
};
