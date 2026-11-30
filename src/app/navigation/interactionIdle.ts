import { abortableDelay } from '../lib/waitForScheduledWork';
import { isNavigationMotionActive } from './motionState';

export { isNavigationMotionActive };

export const INTERACTION_IDLE_POLL_MS = 50;
export const USER_SCROLL_COOLDOWN_MS = 400;
const TOUCH_STALE_MS = 10_000;

const listening = new WeakSet<Window>();
let activeTouches = 0;
let lastTouchOrScrollAt = -Infinity;
let lastTouchStartAt = -Infinity;
const now = () => performance.now();

const listenForUserScrollOrTouch = () => {
  const target = globalThis.window;
  if (typeof target?.addEventListener !== 'function' || listening.has(target)) return;
  listening.add(target);
  const options = { passive: true, capture: true };
  target.addEventListener(
    'touchstart',
    (event) => {
      activeTouches = Math.max(event.touches?.length ?? 0, 1);
      lastTouchOrScrollAt = lastTouchStartAt = now();
    },
    options
  );
  for (const type of ['touchend', 'touchcancel'] as const) {
    target.addEventListener(
      type,
      (event) => {
        activeTouches = event.touches?.length ?? 0;
        lastTouchOrScrollAt = now();
      },
      options
    );
  }
  for (const type of ['scroll', 'wheel']) {
    target.addEventListener(
      type,
      () => {
        lastTouchOrScrollAt = now();
      },
      options
    );
  }
  const resetTouches = () => {
    activeTouches = 0;
  };
  for (const type of ['visibilitychange', 'pagehide']) {
    target.addEventListener(type, resetTouches, options);
  }
  // Only window blur matters, not focus changes on elements during a touch.
  target.addEventListener('blur', resetTouches, { passive: true });
};

export const isUserScrollOrTouchActive = (): boolean => {
  listenForUserScrollOrTouch();
  const time = now();
  if (activeTouches && time - lastTouchStartAt >= TOUCH_STALE_MS) activeTouches = 0;
  return activeTouches > 0 || time - lastTouchOrScrollAt < USER_SCROLL_COOLDOWN_MS;
};

export const isBackgroundInteractionBusy = () => {
  const userActive = isUserScrollOrTouchActive();
  return isNavigationMotionActive() || userActive;
};

export const resetUserScrollOrTouchForTest = (): void => {
  activeTouches = 0;
  lastTouchOrScrollAt = lastTouchStartAt = -Infinity;
};

export const waitForInteractionIdle = async (
  signal: AbortSignal,
  shouldPause = isNavigationMotionActive
): Promise<void> => {
  while (!signal.aborted && shouldPause()) {
    // eslint-disable-next-line no-await-in-loop
    await abortableDelay(INTERACTION_IDLE_POLL_MS, signal);
  }
};
