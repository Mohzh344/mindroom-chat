import { badgePop } from './cssMotion.css';

const activeAnimations = new WeakMap<HTMLElement, Map<string, () => void>>();

type AnimationOptions = {
  animationName?: string;
  pseudoElement?: string;
  onCleanup?: () => void;
};

/** Replays an attribute-triggered keyframe animation without a layout read. */
export const restartCssAnimation = (
  element: HTMLElement,
  dataAttr: string,
  fallbackMs: number,
  { animationName, pseudoElement, onCleanup }: AnimationOptions = {}
): (() => void) => {
  const hadAttr = element.hasAttribute(dataAttr);
  activeAnimations.get(element)?.get(dataAttr)?.();
  const active = activeAnimations.get(element) ?? new Map<string, () => void>();
  activeAnimations.set(element, active);
  if (hadAttr) {
    element.removeAttribute(dataAttr);
    void getComputedStyle(element, pseudoElement).animationName;
  }
  element.setAttribute(dataAttr, 'true');

  const matches = (event: AnimationEvent) =>
    event.target === element &&
    (!animationName || event.animationName === animationName) &&
    (pseudoElement
      ? !event.pseudoElement || event.pseudoElement === pseudoElement
      : !event.pseudoElement);
  let started = false;
  const start = (event: AnimationEvent) => {
    if (matches(event)) started = true;
  };
  const finish = (event: AnimationEvent) => {
    // A restart may have queued the previous run's cancellation on this very element.
    if (matches(event) && (started || !event.isTrusted)) cleanup();
  };
  const cleanup = () => {
    if (active.get(dataAttr) !== cleanup) return;
    active.delete(dataAttr);
    if (active.size === 0) activeAnimations.delete(element);
    element.removeAttribute(dataAttr);
    element.removeEventListener('animationstart', start);
    element.removeEventListener('animationend', finish);
    element.removeEventListener('animationcancel', finish);
    window.clearTimeout(timer);
    onCleanup?.();
  };
  active.set(dataAttr, cleanup);
  element.addEventListener('animationstart', start);
  element.addEventListener('animationend', finish);
  element.addEventListener('animationcancel', finish);
  const timer = window.setTimeout(cleanup, fallbackMs);
  return cleanup;
};

export const popBadge = (element: HTMLElement, onCleanup?: () => void): (() => void) =>
  restartCssAnimation(element, 'data-motion-pop', 360, { animationName: badgePop, onCleanup });

/** Listen only to this run's properties, not a child or a superseded transition. */
export const onCssTransitionDone = (
  row: HTMLElement,
  properties: readonly string[],
  done: () => void
): (() => void) => {
  const pending = new Set(properties);
  const running = new Set<string>();
  const own = (event: TransitionEvent) => event.target === row && !event.pseudoElement;
  const run = (event: TransitionEvent) => {
    if (own(event)) running.add(event.propertyName);
  };
  const finish = (event: TransitionEvent) => {
    if (!own(event) || (event.isTrusted && !running.has(event.propertyName))) return;
    if (
      pending.delete(event.propertyName) &&
      (event.type === 'transitioncancel' || pending.size === 0)
    )
      done();
  };
  row.addEventListener('transitionrun', run);
  row.addEventListener('transitionend', finish);
  row.addEventListener('transitioncancel', finish);
  return () => {
    row.removeEventListener('transitionrun', run);
    row.removeEventListener('transitionend', finish);
    row.removeEventListener('transitioncancel', finish);
  };
};
