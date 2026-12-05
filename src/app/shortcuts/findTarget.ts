import { useEffect, useRef, type RefObject } from 'react';

import type { DesktopShellEvent } from '../lib/desktopBridge';

type FindAction = Extract<DesktopShellEvent, { type: 'find' }>['action'];
export type FindTargetHandlers = {
  open: () => boolean;
  next?: () => boolean;
  previous?: () => boolean;
  /** Whether this target currently has an active find UI. */
  isOpen?: () => boolean;
};
export type FindTargetOptions = {
  containerRef: RefObject<HTMLElement | null>;
  handlers: FindTargetHandlers;
  /** Higher priority wins when no pane holds focus or was last used. Default 0. */
  priority?: number;
  enabled?: boolean;
};

type Target = RefObject<FindTargetOptions>;
const targets = new Set<Target>();
let lastActiveTarget: Target | undefined;

const byPriority = (a: Target, b: Target): number =>
  (b.current.priority ?? 0) - (a.current.priority ?? 0);

// Containers that hold the same node are either identical or ancestors of one another.
const bySpecificity = (a: Target, b: Target): number => {
  const outer = a.current.containerRef.current;
  const inner = b.current.containerRef.current;
  if (outer !== inner && outer && inner) return outer.contains(inner) ? 1 : -1;
  return byPriority(a, b);
};

const availableContainer = (target: Target): HTMLElement | undefined => {
  const container = target.current.containerRef.current;
  return container?.isConnected && !container.closest('[inert]') ? container : undefined;
};

const orderedTargets = (node: Node | null): Target[] => {
  const focused: Target[] = [];
  const others: Target[] = [];
  // The stable sorts below keep the latest registration first when priority ties.
  for (const target of [...targets].reverse()) {
    const container = availableContainer(target);
    if (!container) continue;
    if (node && container.contains(node)) focused.push(target);
    else others.push(target);
  }
  focused.sort(bySpecificity);
  others.sort((a, b) => {
    if (a === lastActiveTarget) return -1;
    if (b === lastActiveTarget) return 1;
    return byPriority(a, b);
  });
  return [...focused, ...others];
};

const rememberTarget = ({ target }: Event): void => {
  if (!(target instanceof Node)) return;
  let pane: Target | undefined;
  for (const candidate of targets) {
    if (!availableContainer(candidate)?.contains(target)) continue;
    if (!pane || bySpecificity(candidate, pane) <= 0) pane = candidate;
  }
  if (pane) lastActiveTarget = pane;
};

export const hasFindTarget = (): boolean => targets.size > 0;

export function useFindTarget(options: FindTargetOptions): void {
  const ref = useRef(options);
  ref.current = options;
  const { enabled = true } = options;
  useEffect(() => {
    if (
      !enabled ||
      typeof document === 'undefined' ||
      typeof document.addEventListener !== 'function'
    )
      return undefined;
    if (!hasFindTarget()) {
      document.addEventListener('focusin', rememberTarget, true);
      document.addEventListener('pointerdown', rememberTarget, true);
    }
    targets.add(ref);
    return () => {
      targets.delete(ref);
      if (lastActiveTarget === ref) lastActiveTarget = undefined;
      if (!hasFindTarget()) {
        document.removeEventListener('focusin', rememberTarget, true);
        document.removeEventListener('pointerdown', rememberTarget, true);
      }
    };
  }, [enabled]);
}

export function runFindTarget(action: FindAction): boolean {
  if (!hasFindTarget()) return false;
  const ordered = orderedTargets(document.activeElement);
  const run = (target: Target) =>
    targets.has(target) &&
    target.current.enabled !== false &&
    !!availableContainer(target) &&
    target.current.handlers[action]?.() === true;
  if (action === 'open') return ordered.some(run);
  const open: Target[] = [];
  const rest: Target[] = [];
  for (const target of ordered) {
    (target.current.handlers.isOpen?.() ? open : rest).push(target);
  }
  return open.some(run) || rest.some(run);
}
