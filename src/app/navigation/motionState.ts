// Shared with background jobs without pulling in navigation UI or styles.
const motionReaders = new Set<() => boolean>();

export const registerNavigationMotion = (isActive: () => boolean): (() => void) => {
  motionReaders.add(isActive);
  return () => {
    motionReaders.delete(isActive);
  };
};

export const isNavigationMotionActive = (): boolean => {
  for (const isActive of motionReaders) {
    if (isActive()) return true;
  }
  return false;
};

export const INTERACTION_COOLDOWN_MS = 400;
export const POINTER_INTERACTION_MAX_MS = 2_000;

let lastScrollAt = Number.NEGATIVE_INFINITY;
let pointerDownAt = Number.NEGATIVE_INFINITY;
const interactionEvents = [
  'scroll',
  'wheel',
  'pointerdown',
  'touchstart',
  'pointerup',
  'pointercancel',
  'touchend',
  'touchcancel',
];
const noteInteraction = ({ type }: Event): void => {
  const now = Date.now();
  if (type === 'pointerdown' || type === 'touchstart') {
    pointerDownAt = now;
    return;
  }
  if (type !== 'scroll' && type !== 'wheel') pointerDownAt = Number.NEGATIVE_INFINITY;
  lastScrollAt = now;
};
const listenerOptions = { capture: true, passive: true };
type InteractionTarget = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
const observers = new Map<InteractionTarget, { count: number }>();

export const observeUserInteraction = (
  target: InteractionTarget | undefined = typeof window !== 'undefined' ? window : undefined
): (() => void) => {
  if (!target?.addEventListener) return () => {};
  const observer = observers.get(target) ?? { count: 0 };
  if (observer.count++ === 0) {
    observers.set(target, observer);
    interactionEvents.forEach((type) =>
      target.addEventListener(type, noteInteraction, listenerOptions)
    );
  }
  let subscribed = true;
  return () => {
    if (!subscribed) return;
    subscribed = false;
    if (--observer.count) return;
    observers.delete(target);
    interactionEvents.forEach((type) =>
      target.removeEventListener(type, noteInteraction, listenerOptions)
    );
    if (!observers.size) {
      lastScrollAt = Number.NEGATIVE_INFINITY;
      pointerDownAt = Number.NEGATIVE_INFINITY;
    }
  };
};

export const isUserInteractionActive = (): boolean => {
  const now = Date.now();
  const sinceScroll = now - lastScrollAt;
  const sincePointer = now - pointerDownAt;
  return (
    (sinceScroll >= 0 && sinceScroll < INTERACTION_COOLDOWN_MS) ||
    (sincePointer >= 0 && sincePointer < POINTER_INTERACTION_MAX_MS)
  );
};

export const isInteractionActive = (): boolean =>
  isNavigationMotionActive() || isUserInteractionActive();
