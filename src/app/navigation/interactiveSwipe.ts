import { registerNavigationMotion } from './motionState';
import './interactiveSwipe.css';
import { type MutableRefObject, type RefObject, useEffect, useLayoutEffect, useRef } from 'react';
import { isDeepTraceRecording, recordDeepTraceEvent } from '../diagnostics/deepTrace';
import { hasOpenOverlay, OVERLAY_SELECTOR } from '../lib/openOverlay';
import { hasBlockingPortalOverlay } from '../lib/portalOverlay';
import { isIOSStandaloneWebApp } from '../native/nativeSso';
import {
  createSwipeTracker,
  EDGE_DISCRETE_MIN_PX,
  EDGE_START_MAX_X,
  MAX_VERTICAL_DRIFT,
  PANEL_DISCRETE_MIN_PX,
  type SwipeTracker,
} from './interactiveSwipeMath';

export const SWIPE_PRIORITY = {
  DRAWER_OPEN: 50,
  PAGE: 100,
  PANEL: 200,
  PANEL_INNER: 300,
  SHEET: 400,
  OVERLAY: 500,
} as const;

export type SwipeEdge = 'start' | 'end';
export type SwipeDirection = 'inward' | 'toward-edge';

export type InteractiveSwipeScene = {
  extent: number;
  update(offsetPx: number, progress: number): void;
  settle(commit: boolean, durationMs: number, currentOffsetPx: number): Promise<void>;
  commit(): void;
  cleanup(committed: boolean): void;
};

export type InteractiveSwipeBeginContext = {
  axisSign: 1 | -1;
  dirSign: 1 | -1;
};

export type InteractiveSwipeBegin = (
  ctx: InteractiveSwipeBeginContext
) => InteractiveSwipeScene | null;

export interface InteractiveSwipeOptions {
  zone: 'edge' | 'element';
  edge: SwipeEdge;
  direction: SwipeDirection;
  priority: number;
  enabled: boolean;
  elementRef?: RefObject<HTMLElement | null>;
  within?: RefObject<Element | null>;
  /** Let a start-edge back swipe also start away from the edge. */
  allowBodyStart?: boolean;
  bodyWithin?: RefObject<Element | null>;
  blockStandaloneWebApp?: boolean;
  cancelCommits?: boolean;
  /** Optional custom blocker; defaults to `hasOpenOverlay(scope)` when omitted. */
  isBlocked?: () => boolean;
  onCommit: () => void;
  begin?: InteractiveSwipeBegin;
}

const HANDLED_EVENT_FLAG = '__mindroomEdgeSwipeHandled';

type TouchEventWithFlag = TouchEvent & {
  [HANDLED_EVENT_FLAG]?: boolean;
};

type SwipeRegistration = {
  id: number;
  zone: 'edge' | 'element';
  edge: SwipeEdge;
  direction: SwipeDirection;
  priority: number;
  elementRef?: RefObject<HTMLElement | null>;
  within?: RefObject<Element | null>;
  allowBodyStart: boolean;
  bodyWithin?: RefObject<Element | null>;
  cancelCommits: boolean;
  isBlockedRef: MutableRefObject<(() => boolean) | undefined>;
  onCommitRef: MutableRefObject<() => void>;
  beginRef: MutableRefObject<InteractiveSwipeBegin | undefined>;
};

type ActiveGesture = {
  entry: SwipeRegistration;
  bodyStart: boolean;
  tracker: SwipeTracker;
  startEvent: Event;
  /** The touched node: out of the document, its touchmove and touchend reach no listener. */
  startTarget: EventTarget | null;
  touchIdentifier: number | undefined;
  axisSign: 1 | -1;
  dirSign: 1 | -1;
  overlayScope: Element | null | undefined;
  scene: InteractiveSwipeScene | null;
  sceneBegun: boolean;
  lockedOnce: boolean;
  cleanedUp: boolean;
};

type ActiveSettle = {
  token: number;
  gesture: ActiveGesture;
  watchdogId: ReturnType<typeof setTimeout>;
  abortHandlers: Set<() => void>;
  aborted: boolean;
  committing: boolean;
};

const SETTLE_WATCHDOG_GRACE_MS = 500;

const edgeEntries = new Set<SwipeRegistration>();
const elementEntries = new Set<SwipeRegistration>();
const claimedTouchStartEvents = new WeakSet<Event>();
const abortedTouchStartEvents = new WeakSet<Event>();

let nextRegistrationId = 1;
let settleCounter = 0;
let activeGesture: ActiveGesture | null = null;
let activeSettle: ActiveSettle | null = null;
let activeBlockerObserver: MutationObserver | null = null;
let clearPendingClickSuppressor: (() => void) | null = null;
let interactivePhoneSlideClaimed = false;

/** Marks whether an interactive phone slide handoff is awaiting async route commit. */
export const setInteractivePhoneSlideClaimed = (claimed: boolean): void => {
  interactivePhoneSlideClaimed = claimed;
};

/** Whether a finger is tracking a swipe (or, optionally, its scene is still settling). */
export const isInteractiveSwipeActive = (includeSettle = false): boolean =>
  activeGesture !== null || (includeSettle && activeSettle !== null);

registerNavigationMotion(() => isInteractiveSwipeActive(true));

/** Runs the highest-priority active start-edge back handler at or above `minPriority`. */
export const runTopEdgeBackAction = (minPriority: number): boolean => {
  let best: SwipeRegistration | undefined;
  for (const entry of edgeEntries) {
    if (entry.edge !== 'start' || entry.direction !== 'inward' || entry.priority < minPriority) {
      continue;
    }
    if (!best || entry.priority > best.priority) best = entry;
  }
  if (!best) return false;
  best.onCommitRef.current();
  return true;
};

/** Whether a multi-touch touchstart event just aborted an active interactive swipe. */
export const wasInteractiveSwipeAbortedEvent = (event: Event): boolean =>
  abortedTouchStartEvents.has(event);

let attachedEdgeWindow: Window | null = null;
let attachedInterruptWindow: Window | null = null;
let attachedInterruptDocument: Document | null = null;

export const resolveLogicalDirectionSign = (element?: Element | null): 1 | -1 => {
  if (typeof document === 'undefined') return 1;
  if (element) {
    const inlineDir = (element as HTMLElement).style?.direction;
    if (inlineDir === 'rtl') return -1;
    if (inlineDir === 'ltr') return 1;

    const closestDir = element.closest?.('[dir]')?.getAttribute('dir');
    if (closestDir === 'rtl') return -1;
    if (closestDir === 'ltr') return 1;

    const computed =
      typeof getComputedStyle === 'function' ? getComputedStyle(element).direction : '';
    if (computed === 'rtl') return -1;
  }

  if (document.documentElement?.dir === 'rtl') return -1;
  if (
    document.documentElement &&
    typeof getComputedStyle === 'function' &&
    getComputedStyle(document.documentElement).direction === 'rtl'
  ) {
    return -1;
  }
  return 1;
};

export const SWIPE_SETTLE_EASING = 'cubic-bezier(0.2, 0, 0, 1)';

export const isReducedMotion = (): boolean => {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches === true;
};

const TRANSITION_FALLBACK_GRACE_MS = 200;

type SavedStyleProp = { prop: string; value: string; priority: string };

const toCssPropertyName = (key: string): string =>
  key.startsWith('--') ? key : key.replace(/[A-Z]/g, (match) => `-${match.toLowerCase()}`);

const getKeyframeEntries = (frame: Keyframe | undefined): Array<[string, string]> =>
  frame
    ? Object.entries(frame).flatMap(([key, value]) =>
        key === 'offset' || key === 'easing' || key === 'composite' || value == null
          ? []
          : [[toCssPropertyName(key), String(value)] as [string, string]]
      )
    : [];

const saveStyleProp = (element: HTMLElement, prop: string): SavedStyleProp => ({
  prop,
  value: element.style.getPropertyValue(prop),
  priority: element.style.getPropertyPriority(prop),
});

const restoreStyleProp = (element: HTMLElement, { prop, value, priority }: SavedStyleProp) => {
  if (value) element.style.setProperty(prop, value, priority);
  else element.style.removeProperty(prop);
};

// Uses CSS transitions instead of WAAPI `element.animate(..., { fill: 'forwards' })` because
// iOS WebKit permanently pins WAAPI targets and their detached subtrees after React unmount.
export const animateSwipeElements = async (
  animations: ReadonlyArray<{ element: HTMLElement; keyframes: Keyframe[] }>,
  durationMs: number,
  signal?: AbortSignal
): Promise<void> => {
  if (animations.length === 0) return;

  const ownerSettle = activeSettle;
  if (signal?.aborted || ownerSettle?.aborted) return;

  const immediate = !Number.isFinite(durationMs) || durationMs <= 0 || isReducedMotion();
  const prepared: Array<{
    element: HTMLElement;
    finalEntries: Array<[string, string]>;
    prevTransition: SavedStyleProp;
    prevProps: SavedStyleProp[];
    startValues: Map<string, string>;
  }> = [];

  for (const { element, keyframes } of animations) {
    const startEntries = getKeyframeEntries(keyframes[0]);
    const finalEntries = getKeyframeEntries(keyframes[keyframes.length - 1]);
    const startByProp = new Map(startEntries);
    const sameFrame =
      finalEntries.length === 0 ||
      finalEntries.every(([prop, value]) => startByProp.get(prop) === value);
    if (immediate || keyframes.length < 2 || !element.isConnected || sameFrame) {
      for (const [prop, value] of finalEntries) element.style.setProperty(prop, value);
      continue;
    }

    const prevTransition = saveStyleProp(element, 'transition');
    const propNames = new Set([...startEntries, ...finalEntries].map(([prop]) => prop));
    const prevProps = Array.from(propNames, (prop) => saveStyleProp(element, prop));

    element.style.setProperty('transition', 'none', 'important');
    for (const [prop, value] of startEntries) element.style.setProperty(prop, value);
    const startValues = new Map(
      finalEntries.map(([prop]) => [prop, element.style.getPropertyValue(prop)])
    );
    prepared.push({ element, finalEntries, prevTransition, prevProps, startValues });
  }

  if (prepared.length === 0) return;

  // Commit start frames as the before-change style in a single batched style flush.
  for (const { element, finalEntries } of prepared) {
    const firstProp = finalEntries[0]?.[0];
    if (firstProp) void getComputedStyle(element).getPropertyValue(firstProp);
  }

  const active: Array<
    (typeof prepared)[number] & { pendingProps: Set<string>; onEnd: (event: Event) => void }
  > = [];
  for (const item of prepared) {
    // `!important` overrides `[data-swiping] { transition: none !important }` only for the
    // settled properties; cleanup restores the prior inline transition.
    const transitionValue = item.finalEntries
      .map(([prop]) => `${prop} ${durationMs}ms ${SWIPE_SETTLE_EASING}`)
      .join(', ');
    item.element.style.setProperty('transition', transitionValue, 'important');
    for (const [prop, value] of item.finalEntries) item.element.style.setProperty(prop, value);

    const pendingProps = new Set(
      item.finalEntries
        .map(([prop]) => prop)
        .filter((prop) => item.element.style.getPropertyValue(prop) !== item.startValues.get(prop))
    );
    if (pendingProps.size === 0) {
      restoreStyleProp(item.element, item.prevTransition);
      continue;
    }
    active.push({ ...item, pendingProps, onEnd: () => undefined });
  }

  if (active.length === 0) return;

  await new Promise<void>((resolve) => {
    let settled = false;
    let remaining = active.length;

    const detachItem = (item: (typeof active)[number], restoreAnimatedProps: boolean) => {
      item.element.removeEventListener('transitionend', item.onEnd);
      item.element.removeEventListener('transitioncancel', item.onEnd);
      restoreStyleProp(item.element, item.prevTransition);
      if (restoreAnimatedProps) {
        for (const saved of item.prevProps) restoreStyleProp(item.element, saved);
      }
    };

    const finish = (wasAborted: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      ownerSettle?.abortHandlers.delete(onAbort);
      signal?.removeEventListener('abort', onAbort);
      for (const item of active) {
        if (item.pendingProps.size > 0 || wasAborted) {
          item.pendingProps.clear();
          detachItem(item, wasAborted);
        }
      }
      resolve();
    };

    const onAbort = () => finish(true);

    for (const item of active) {
      item.onEnd = (event: Event) => {
        if (settled || event.target !== item.element || item.pendingProps.size === 0) return;
        const { propertyName } = event as TransitionEvent;
        if (propertyName) {
          if (!item.pendingProps.has(propertyName)) return;
          item.pendingProps.delete(propertyName);
        } else {
          // Synthetic jsdom `new Event('transitionend')` omits `propertyName`.
          item.pendingProps.clear();
        }
        if (item.pendingProps.size === 0) {
          detachItem(item, false);
          remaining -= 1;
          if (remaining === 0) finish(false);
        }
      };
      item.element.addEventListener('transitionend', item.onEnd);
      item.element.addEventListener('transitioncancel', item.onEnd);
    }

    ownerSettle?.abortHandlers.add(onAbort);
    signal?.addEventListener('abort', onAbort, { once: true });
    const timeoutId = setTimeout(
      () => finish(false),
      Math.ceil(durationMs) + TRANSITION_FALLBACK_GRACE_MS
    );
  });
};

const getEventTimeMs = (event: Event): number => {
  if (typeof event.timeStamp === 'number' && event.timeStamp > 0) {
    return event.timeStamp;
  }
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
};

const resolveAxisGeometry = (
  edge: SwipeEdge,
  direction: SwipeDirection,
  dirSign: 1 | -1
): { isPhysicalLeftEdge: boolean; axisSign: 1 | -1 } => {
  const isPhysicalLeftEdge = (edge === 'start') === (dirSign === 1);
  const inwardSign: 1 | -1 = isPhysicalLeftEdge ? 1 : -1;
  const axisSign: 1 | -1 = direction === 'inward' ? inwardSign : (-inwardSign as 1 | -1);
  return { isPhysicalLeftEdge, axisSign };
};

const isInEdgeBand = (x: number, isPhysicalLeftEdge: boolean): boolean => {
  if (isPhysicalLeftEdge) return x <= EDGE_START_MAX_X;
  const viewportWidth =
    typeof window !== 'undefined' && typeof window.innerWidth === 'number' ? window.innerWidth : 0;
  return x >= viewportWidth - EDGE_START_MAX_X;
};

const BODY_SWIPE_EXCLUSIONS =
  'input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="slider"], canvas, iframe, [data-keeps-typing], [data-no-body-swipe]';

const canStartBodySwipe = (target: Element, boundary?: Element | null): boolean => {
  if (window.getSelection()?.isCollapsed === false) return false;

  for (let element: Element | null = target; element; element = element.parentElement) {
    if (element.matches(BODY_SWIPE_EXCLUSIONS)) return false;
    const { overflowX, touchAction } = getComputedStyle(element);
    // A surface can opt in when its touch restrictions are for a swipe in the other direction.
    if (
      touchAction &&
      touchAction !== 'auto' &&
      touchAction !== 'manipulation' &&
      !element.hasAttribute('data-allow-body-swipe')
    ) {
      return false;
    }
    if (
      (overflowX === 'auto' || overflowX === 'scroll' || overflowX === 'overlay') &&
      element.scrollWidth > element.clientWidth + 1
    ) {
      return false;
    }
    if (element === boundary || element === document.body) break;
  }
  return true;
};

const sortByPriorityDesc = (entries: Iterable<SwipeRegistration>): SwipeRegistration[] =>
  Array.from(entries).sort((a, b) => b.priority - a.priority || b.id - a.id);

const armClickSuppressor = () => {
  clearPendingClickSuppressor?.();
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;

  const targetWindow = window;
  let cleaned = false;

  const suppressClick = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation?.();
    cleanup();
  };

  const timerId = setTimeout(() => cleanup(), 0);

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearTimeout(timerId);
    targetWindow.removeEventListener('click', suppressClick, true);
    if (clearPendingClickSuppressor === cleanup) {
      clearPendingClickSuppressor = null;
    }
  };

  targetWindow.addEventListener('click', suppressClick, true);
  clearPendingClickSuppressor = cleanup;
};

const recordSwipeTrace = (
  phase: 'lock' | 'settle' | 'commit' | 'abort',
  data: Record<string, boolean | number>
) => {
  try {
    if (isDeepTraceRecording()) {
      recordDeepTraceEvent(`navigation.interactive_swipe.${phase}`, data, { flush: true });
    }
  } catch {
    // Diagnostics must not break gestures.
  }
};

const recordSwipeAbort = (gesture: ActiveGesture, duringSettle: boolean) => {
  if (!duringSettle && !gesture.lockedOnce) return;
  recordSwipeTrace('abort', {
    body_start: gesture.bodyStart,
    during_settle: duringSettle,
    had_scene: Boolean(gesture.scene),
  });
};

const cleanupGestureImmediate = (gesture: ActiveGesture) => {
  if (gesture.scene && !gesture.cleanedUp) {
    gesture.cleanedUp = true;
    gesture.scene.cleanup(false);
  }
};

const disconnectBlockerObserver = () => {
  activeBlockerObserver?.disconnect();
  activeBlockerObserver = null;
};

const connectBlockerObserver = () => {
  disconnectBlockerObserver();
  if (
    typeof MutationObserver === 'undefined' ||
    typeof document === 'undefined' ||
    !document.body
  ) {
    return;
  }
  activeBlockerObserver = new MutationObserver((records) => {
    if (activeGesture) {
      const { startTarget } = activeGesture;
      if (
        (startTarget instanceof Node && !startTarget.isConnected) ||
        isEntryBlockedByMutations(activeGesture.entry, activeGesture.overlayScope, records)
      ) {
        abortActiveGesture();
      }
      return;
    }
    // Through the settle too: a dialog that opens and closes again before it ends still cancels it.
    if (
      activeSettle &&
      isEntryBlockedByMutations(
        activeSettle.gesture.entry,
        activeSettle.gesture.overlayScope,
        records
      )
    ) {
      abortActiveSettle();
    }
  });
  activeBlockerObserver.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['role', 'aria-modal', 'data-quick-account-menu', 'data-overlay-dismissed'],
  });
};

const abortActiveGesture = () => {
  disconnectBlockerObserver();
  if (!activeGesture) return;
  const gesture = activeGesture;
  activeGesture = null;
  recordSwipeAbort(gesture, false);
  cleanupGestureImmediate(gesture);
};

const abortActiveSettle = () => {
  if (!activeSettle) return;
  const settle = activeSettle;
  activeSettle = null;
  if (!activeGesture) disconnectBlockerObserver();
  settle.aborted = true;
  // A synchronous commit can unmount the registration, but the settle already succeeded.
  if (!settle.committing) recordSwipeAbort(settle.gesture, true);
  clearTimeout(settle.watchdogId);
  for (const abort of settle.abortHandlers) {
    abort();
  }
  settle.abortHandlers.clear();
  cleanupGestureImmediate(settle.gesture);
};

const abortAll = () => {
  abortActiveGesture();
  abortActiveSettle();
};

export const abortActiveInteractiveSwipe = (): void => abortAll();

const abortEntry = (entry: SwipeRegistration) => {
  if (activeGesture?.entry === entry) {
    abortActiveGesture();
  }
  if (activeSettle?.gesture.entry === entry) {
    abortActiveSettle();
  }
};

const startGesture = (
  entry: SwipeRegistration,
  startEvent: Event,
  touch: Touch,
  timeMs: number,
  axisSign: 1 | -1,
  dirSign: 1 | -1,
  bodyStart = false
) => {
  const discreteMinPx = entry.zone === 'edge' ? EDGE_DISCRETE_MIN_PX : PANEL_DISCRETE_MIN_PX;
  const overlayScope = entry.zone === 'element' ? entry.elementRef?.current : entry.within?.current;

  activeGesture = {
    entry,
    bodyStart,
    tracker: createSwipeTracker({
      startX: touch.clientX,
      startY: touch.clientY,
      startTimeMs: timeMs,
      axisSign,
      discreteMinPx,
      bodyStart,
    }),
    startEvent,
    startTarget: startEvent.target,
    touchIdentifier: typeof touch.identifier === 'number' ? touch.identifier : undefined,
    axisSign,
    dirSign,
    overlayScope,
    scene: null,
    sceneBegun: false,
    lockedOnce: false,
    cleanedUp: false,
  };
  connectBlockerObserver();
};

const isTrackedTouchEnded = (
  event: TouchEvent | undefined,
  touchIdentifier: number | undefined
): boolean => {
  if (touchIdentifier === undefined || !event) return true;
  const changed = event.changedTouches;
  if (!changed || changed.length === 0) return true;
  for (let i = 0; i < changed.length; i += 1) {
    if (changed[i]?.identifier === touchIdentifier) return true;
  }
  return false;
};

const getTrackedChangedTouch = (
  event: TouchEvent | undefined,
  touchIdentifier: number | undefined
): Touch | null => {
  const changed = event?.changedTouches;
  if (!changed || changed.length === 0) return null;
  if (touchIdentifier === undefined) return changed[0] ?? null;
  for (let i = 0; i < changed.length; i += 1) {
    const touch = changed[i];
    if (touch?.identifier === touchIdentifier) return touch;
  }
  return null;
};

const isEntryBlocked = (
  entry: SwipeRegistration,
  overlayScope: Element | null | undefined
): boolean => {
  const customBlocked = entry.isBlockedRef.current;
  if (customBlocked) return customBlocked();
  return hasOpenOverlay(overlayScope);
};

const isEntryFastBlocked = (entry: SwipeRegistration): boolean => {
  const customBlocked = entry.isBlockedRef.current;
  if (customBlocked) return customBlocked();
  return hasBlockingPortalOverlay();
};

const recordsMayAddOverlay = (records: readonly MutationRecord[]): boolean => {
  for (const record of records) {
    if (record.type === 'attributes') return true;
    if (record.type === 'childList') {
      for (const node of record.addedNodes) {
        if (
          node instanceof Element &&
          (node.matches(OVERLAY_SELECTOR) || node.querySelector(OVERLAY_SELECTOR) !== null)
        ) {
          return true;
        }
      }
    }
  }
  return false;
};

const isEntryBlockedByMutations = (
  entry: SwipeRegistration,
  overlayScope: Element | null | undefined,
  records: readonly MutationRecord[]
): boolean => {
  if (isEntryFastBlocked(entry)) return true;
  if (entry.isBlockedRef.current) return false;
  return recordsMayAddOverlay(records) && hasOpenOverlay(overlayScope);
};

const handleActiveMove = (event: TouchEventWithFlag, gesture: ActiveGesture) => {
  if (gesture.entry.zone === 'edge' && event[HANDLED_EVENT_FLAG]) return;

  if (event.touches.length !== 1 || isEntryFastBlocked(gesture.entry)) {
    abortActiveGesture();
    return;
  }

  const touch = event.touches[0];
  if (!touch) {
    abortActiveGesture();
    return;
  }

  if (
    gesture.touchIdentifier !== undefined &&
    typeof touch.identifier === 'number' &&
    touch.identifier !== gesture.touchIdentifier
  ) {
    abortActiveGesture();
    return;
  }

  const x = touch.clientX;
  const y = touch.clientY;
  const timeMs = getEventTimeMs(event);
  const prevState = gesture.tracker.state;
  const nextState = gesture.tracker.move(x, y, timeMs, gesture.scene ? gesture.scene.extent : 0);

  if (nextState === 'yielded') {
    abortActiveGesture();
    return;
  }

  let prevented = false;
  if (prevState === 'pending' && nextState === 'locked' && !gesture.sceneBegun) {
    const sel = window.getSelection?.();
    // Native scrolling or long-press selection can claim a body touch after touchstart.
    if (gesture.bodyStart && (!event.cancelable || sel?.isCollapsed === false)) {
      abortActiveGesture();
      return;
    }
    gesture.sceneBegun = true;
    if (event.cancelable !== false) {
      event.preventDefault?.();
      prevented = true;
    }
    if (sel && !sel.isCollapsed) {
      sel.removeAllRanges();
    }
    if (activeGesture !== gesture) return;
    gesture.lockedOnce = true;
    recordSwipeTrace('lock', {
      body_start: gesture.bodyStart,
      has_begin: Boolean(gesture.entry.beginRef.current),
      priority: gesture.entry.priority,
    });
    if (!isReducedMotion() && gesture.entry.beginRef.current) {
      const created = gesture.entry.beginRef.current({
        axisSign: gesture.axisSign,
        dirSign: gesture.dirSign,
      });
      if (created && activeGesture === gesture && created.extent > 0) {
        gesture.scene = created;
        // Recompute clamped offset/progress with the scene's real extent.
        gesture.tracker.move(x, y, timeMs, created.extent);
      } else if (created) {
        created.cleanup(false);
      }
    }
  }

  if (nextState !== 'locked' || activeGesture !== gesture) return;

  if (!prevented && (gesture.scene || gesture.tracker.maxDriftY <= MAX_VERTICAL_DRIFT)) {
    if (event.cancelable !== false) {
      event.preventDefault?.();
    }
  }

  if (gesture.entry.zone === 'edge') {
    event[HANDLED_EVENT_FLAG] = true;
  }

  if (gesture.scene) {
    gesture.scene.update(gesture.tracker.offset, gesture.tracker.progress);
  }
};

const handleActiveEnd = (
  gesture: ActiveGesture,
  isCancel: boolean,
  endTimeMs: number,
  liftTouch: Touch | null = null
) => {
  if (activeGesture !== gesture) return;

  if (isCancel && !gesture.entry.cancelCommits) {
    abortActiveGesture();
    return;
  }

  activeGesture = null;
  disconnectBlockerObserver();

  if (gesture.lockedOnce) {
    armClickSuppressor();
  }

  if (isEntryBlocked(gesture.entry, gesture.overlayScope)) {
    recordSwipeAbort(gesture, false);
    cleanupGestureImmediate(gesture);
    return;
  }

  if (!gesture.scene) {
    if (gesture.tracker.shouldCommit(0, endTimeMs)) {
      recordSwipeTrace('commit', { body_start: gesture.bodyStart, has_scene: false });
      gesture.entry.onCommitRef.current();
    }
    return;
  }

  if (
    !isCancel &&
    liftTouch &&
    Number.isFinite(liftTouch.clientX) &&
    Number.isFinite(liftTouch.clientY)
  ) {
    gesture.tracker.move(liftTouch.clientX, liftTouch.clientY, endTimeMs, gesture.scene.extent);
    gesture.scene.update(gesture.tracker.offset, gesture.tracker.progress);
  }

  const extent = gesture.scene.extent;
  const commit = gesture.tracker.shouldCommit(extent, endTimeMs);
  const durationMs = gesture.tracker.settleDurationMs(commit, extent, endTimeMs);
  const currentOffset = gesture.tracker.offset;
  const settleToken = ++settleCounter;
  const watchdogId = setTimeout(
    () => {
      if (activeSettle?.token === settleToken) {
        abortActiveSettle();
      }
    },
    Math.max(0, durationMs) + SETTLE_WATCHDOG_GRACE_MS
  );

  activeSettle = {
    token: settleToken,
    gesture,
    watchdogId,
    abortHandlers: new Set(),
    aborted: false,
    committing: false,
  };
  // Watches on through the settle (see `connectBlockerObserver`), until it ends or is aborted.
  connectBlockerObserver();

  void (async () => {
    let committed = false;
    try {
      recordSwipeTrace('settle', {
        body_start: gesture.bodyStart,
        commit,
        duration_ms: Math.round(durationMs),
        progress: Math.round(gesture.tracker.progress * 1000) / 1000,
      });
      await gesture.scene!.settle(commit, durationMs, currentOffset);
      if (activeSettle?.token !== settleToken || gesture.cleanedUp || !commit) return;
      if (isEntryBlocked(gesture.entry, gesture.overlayScope)) {
        recordSwipeAbort(gesture, true);
        return;
      }
      committed = true;
      activeSettle.committing = true;
      recordSwipeTrace('commit', { body_start: gesture.bodyStart, has_scene: true });
      gesture.scene!.commit();
    } catch {
      if (!committed && activeSettle?.token === settleToken) recordSwipeAbort(gesture, true);
      // Swallow settle/commit rejections so they never surface as unhandled rejections;
      // the finally block always releases activeSettle and runs cleanup.
    } finally {
      clearTimeout(watchdogId);
      if (activeSettle?.token === settleToken) {
        activeSettle = null;
        disconnectBlockerObserver();
      }
      if (!gesture.cleanedUp) {
        gesture.cleanedUp = true;
        gesture.scene!.cleanup(committed);
      }
    }
  })();
};

// Runs in window capture phase so multi-touch aborts clear inline translate before
// document capture listeners (e.g. FocusTrap) and element listeners (e.g. useZoom) observe the touch.
const handleWindowTouchStartCapture = (event: TouchEvent) => {
  // Two fingers down while a released swipe settles: it must not commit under them.
  if (activeSettle && event.touches.length !== 1) {
    abortedTouchStartEvents.add(event);
    abortActiveSettle();
  }
  if (!activeGesture || activeGesture.startEvent === event) return;
  if (event.touches.length !== 1) {
    abortedTouchStartEvents.add(event);
  }
  abortActiveGesture();
};

const handleWindowTouchStart = (event: TouchEventWithFlag) => {
  if (claimedTouchStartEvents.has(event)) return;
  if (activeGesture) {
    if (event.touches.length !== 1) {
      abortedTouchStartEvents.add(event);
      abortActiveGesture();
      return;
    }
    // A fresh 1-finger touchstart means any previous gesture's touchend/touchcancel never
    // arrived (e.g. its touched DOM node was removed mid-drag); clean up and arbitrate normally.
    abortActiveGesture();
  }
  if (activeSettle || interactivePhoneSlideClaimed) return;
  if (event[HANDLED_EVENT_FLAG] || event.touches.length !== 1) return;

  const touch = event.touches[0];
  if (!touch) return;

  const target = event.target as Node | null;
  const dirSign = resolveLogicalDirectionSign();
  const sorted = sortByPriorityDesc(edgeEntries);
  let minAllowedPriority = -Infinity;

  for (const entry of sorted) {
    if (entry.priority < minAllowedPriority) break;

    if (entry.priority >= SWIPE_PRIORITY.OVERLAY) {
      minAllowedPriority = Math.max(minAllowedPriority, entry.priority);
    }

    const { isPhysicalLeftEdge, axisSign } = resolveAxisGeometry(
      entry.edge,
      entry.direction,
      dirSign
    );
    const within = entry.within?.current;
    const bodyStart = !isInEdgeBand(touch.clientX, isPhysicalLeftEdge);
    if (bodyStart) {
      const boundary = entry.bodyWithin?.current;
      if (
        !entry.allowBodyStart ||
        entry.edge !== 'start' ||
        entry.direction !== 'inward' ||
        !(target instanceof Element) ||
        (entry.bodyWithin && !boundary?.contains(target)) ||
        !canStartBodySwipe(target, boundary ?? within)
      ) {
        continue;
      }
    }

    if (isEntryBlocked(entry, within)) {
      break;
    }

    if (entry.within && !within?.contains(target)) {
      if (entry.priority >= SWIPE_PRIORITY.SHEET) {
        minAllowedPriority = Math.max(minAllowedPriority, entry.priority);
      }
      continue;
    }

    startGesture(entry, event, touch, getEventTimeMs(event), axisSign, dirSign, bodyStart);
    break;
  }
};

const handleWindowTouchMove = (event: TouchEventWithFlag) => {
  if (!activeGesture || activeGesture.entry.zone !== 'edge') return;
  handleActiveMove(event, activeGesture);
};

const handleWindowTouchEnd = (event: TouchEvent) => {
  if (!activeGesture || activeGesture.entry.zone !== 'edge') return;
  if (!isTrackedTouchEnded(event, activeGesture.touchIdentifier)) return;
  const liftTouch = getTrackedChangedTouch(event, activeGesture.touchIdentifier);
  handleActiveEnd(activeGesture, false, getEventTimeMs(event), liftTouch);
};

const handleWindowTouchCancel = (event: TouchEvent) => {
  if (!activeGesture || activeGesture.entry.zone !== 'edge') return;
  if (!isTrackedTouchEnded(event, activeGesture.touchIdentifier)) return;
  handleActiveEnd(activeGesture, true, getEventTimeMs(event));
};

const handleWindowResize = () => {
  abortAll();
};

const handleVisibilityChange = () => {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    abortAll();
  }
};

const detachEdgeListeners = () => {
  if (!attachedEdgeWindow) return;
  attachedEdgeWindow.removeEventListener('touchstart', handleWindowTouchStart);
  attachedEdgeWindow.removeEventListener('touchmove', handleWindowTouchMove);
  attachedEdgeWindow.removeEventListener('touchend', handleWindowTouchEnd);
  attachedEdgeWindow.removeEventListener('touchcancel', handleWindowTouchCancel);
  attachedEdgeWindow = null;
};

const detachInterruptListeners = () => {
  if (attachedInterruptWindow) {
    attachedInterruptWindow.removeEventListener('touchstart', handleWindowTouchStartCapture, true);
    attachedInterruptWindow.removeEventListener('resize', handleWindowResize);
    attachedInterruptWindow = null;
  }
  if (attachedInterruptDocument) {
    attachedInterruptDocument.removeEventListener('visibilitychange', handleVisibilityChange);
    attachedInterruptDocument = null;
  }
};

const syncGlobalListeners = () => {
  const currentWindow = typeof window === 'undefined' ? null : window;
  const currentDocument = typeof document === 'undefined' ? null : document;

  const hasAny = edgeEntries.size > 0 || elementEntries.size > 0;
  if (attachedInterruptWindow && (!hasAny || attachedInterruptWindow !== currentWindow)) {
    attachedInterruptWindow.removeEventListener('touchstart', handleWindowTouchStartCapture, true);
    attachedInterruptWindow.removeEventListener('resize', handleWindowResize);
    attachedInterruptWindow = null;
  }
  if (hasAny && currentWindow && attachedInterruptWindow !== currentWindow) {
    currentWindow.addEventListener('touchstart', handleWindowTouchStartCapture, {
      capture: true,
      passive: true,
    });
    currentWindow.addEventListener('resize', handleWindowResize, { passive: true });
    attachedInterruptWindow = currentWindow;
  }

  if (attachedEdgeWindow && (edgeEntries.size === 0 || attachedEdgeWindow !== currentWindow)) {
    detachEdgeListeners();
  }
  if (edgeEntries.size > 0 && currentWindow && attachedEdgeWindow !== currentWindow) {
    currentWindow.addEventListener('touchstart', handleWindowTouchStart, { passive: true });
    currentWindow.addEventListener('touchmove', handleWindowTouchMove, { passive: false });
    currentWindow.addEventListener('touchend', handleWindowTouchEnd, { passive: true });
    currentWindow.addEventListener('touchcancel', handleWindowTouchCancel, { passive: true });
    attachedEdgeWindow = currentWindow;
  }

  if (attachedInterruptDocument && (!hasAny || attachedInterruptDocument !== currentDocument)) {
    attachedInterruptDocument.removeEventListener('visibilitychange', handleVisibilityChange);
    attachedInterruptDocument = null;
  }
  if (hasAny && currentDocument && attachedInterruptDocument !== currentDocument) {
    currentDocument.addEventListener('visibilitychange', handleVisibilityChange);
    attachedInterruptDocument = currentDocument;
  }
};

const hasHigherPriorityCoveringEdge = (priority: number, target: Node | null): boolean => {
  for (const entry of edgeEntries) {
    if (entry.priority > priority && (!entry.within || entry.within.current?.contains(target))) {
      return true;
    }
  }
  return false;
};

const findWinningElementEntry = (target: Node | null): SwipeRegistration | null => {
  let winner: SwipeRegistration | null = null;
  for (const entry of elementEntries) {
    const el = entry.elementRef?.current;
    if (!el || !el.contains(target)) continue;
    if (
      !winner ||
      entry.priority > winner.priority ||
      (entry.priority === winner.priority && entry.id > winner.id)
    ) {
      winner = entry;
    }
  }
  return winner;
};

export const useInteractiveSwipe = ({
  zone,
  edge,
  direction,
  priority,
  enabled,
  elementRef,
  within,
  allowBodyStart = false,
  bodyWithin,
  blockStandaloneWebApp = false,
  cancelCommits = false,
  isBlocked,
  onCommit,
  begin,
}: InteractiveSwipeOptions): void => {
  const isBlockedRef = useRef(isBlocked);
  const onCommitRef = useRef(onCommit);
  const beginRef = useRef(begin);
  const registrationIdRef = useRef<number | null>(null);
  if (registrationIdRef.current === null) {
    registrationIdRef.current = nextRegistrationId++;
  }
  const standaloneBlocked = blockStandaloneWebApp && isIOSStandaloneWebApp();

  useLayoutEffect(() => {
    isBlockedRef.current = isBlocked;
    onCommitRef.current = onCommit;
    beginRef.current = begin;
  });

  useEffect(() => {
    if (!enabled || standaloneBlocked) return undefined;
    if (typeof window === 'undefined') return undefined;

    const entry: SwipeRegistration = {
      id: registrationIdRef.current!,
      zone,
      edge,
      direction,
      priority,
      elementRef,
      within,
      allowBodyStart,
      bodyWithin,
      cancelCommits,
      isBlockedRef,
      onCommitRef,
      beginRef,
    };

    if (zone === 'edge') {
      edgeEntries.add(entry);
      syncGlobalListeners();
      return () => {
        abortEntry(entry);
        edgeEntries.delete(entry);
        syncGlobalListeners();
        if (edgeEntries.size === 0 && elementEntries.size === 0) {
          detachInterruptListeners();
        }
      };
    }

    const panel = elementRef?.current;
    if (!panel) return undefined;

    const onElementTouchStart = (event: TouchEventWithFlag) => {
      if (claimedTouchStartEvents.has(event)) return;
      if (activeGesture) {
        if (event.touches.length !== 1) {
          abortedTouchStartEvents.add(event);
          abortActiveGesture();
          return;
        }
        // A fresh 1-finger touchstart means any previous gesture's touchend/touchcancel never
        // arrived (e.g. its touched DOM node was removed mid-drag); clean up and arbitrate normally.
        abortActiveGesture();
      }
      if (activeSettle) return;
      if (event.touches.length !== 1) return;

      const touch = event.touches[0];
      if (!touch) return;

      const target = event.target as Node | null;
      const winner = findWinningElementEntry(target);
      if (winner !== entry) return;

      if (hasHigherPriorityCoveringEdge(entry.priority, target)) return;

      claimedTouchStartEvents.add(event);

      if (isEntryBlocked(entry, panel)) return;

      const dirSign = resolveLogicalDirectionSign(panel);
      const { axisSign } = resolveAxisGeometry(entry.edge, entry.direction, dirSign);
      startGesture(entry, event, touch, getEventTimeMs(event), axisSign, dirSign);
    };

    const onElementTouchMove = (event: TouchEventWithFlag) => {
      if (!activeGesture || activeGesture.entry !== entry) return;
      handleActiveMove(event, activeGesture);
    };

    const onElementTouchEnd = (event: TouchEvent) => {
      if (!activeGesture || activeGesture.entry !== entry) return;
      if (!isTrackedTouchEnded(event, activeGesture.touchIdentifier)) return;
      const liftTouch = getTrackedChangedTouch(event, activeGesture.touchIdentifier);
      handleActiveEnd(activeGesture, false, getEventTimeMs(event), liftTouch);
    };

    const onElementTouchCancel = (event: TouchEvent) => {
      if (!activeGesture || activeGesture.entry !== entry) return;
      if (!isTrackedTouchEnded(event, activeGesture.touchIdentifier)) return;
      handleActiveEnd(activeGesture, true, getEventTimeMs(event));
    };

    elementEntries.add(entry);
    syncGlobalListeners();

    panel.addEventListener('touchstart', onElementTouchStart, { capture: true, passive: true });
    panel.addEventListener('touchmove', onElementTouchMove, { capture: true, passive: false });
    panel.addEventListener('touchend', onElementTouchEnd, { capture: true, passive: true });
    panel.addEventListener('touchcancel', onElementTouchCancel, { capture: true, passive: true });

    return () => {
      abortEntry(entry);
      elementEntries.delete(entry);
      panel.removeEventListener('touchstart', onElementTouchStart, true);
      panel.removeEventListener('touchmove', onElementTouchMove, true);
      panel.removeEventListener('touchend', onElementTouchEnd, true);
      panel.removeEventListener('touchcancel', onElementTouchCancel, true);
      syncGlobalListeners();
    };
  }, [
    zone,
    edge,
    direction,
    priority,
    enabled,
    standaloneBlocked,
    elementRef,
    within,
    allowBodyStart,
    bodyWithin,
    cancelCommits,
  ]);
};
