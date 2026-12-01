import React, {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { SWIPE_LOCK_SLOP_PX } from '../../navigation/interactiveSwipeMath';
import {
  registerTrackpadSwipeClaimer,
  type TrackpadSwipeClaim,
} from '../../navigation/trackpadSwipeClaim';
import { EDGE_START_MAX_X } from '../../navigation/useEdgeSwipe';
import * as css from './CompactCardSwipe.css';
import { CompactCardSwipeStrip, type SwipePointerHandlers } from './CompactCardSwipeStrip';
import {
  focusCompactCardButton,
  isCardActionTarget,
  useCompactCardSwipeDocumentListeners,
} from './compactCardSwipeListeners';
import {
  getSwipeActions,
  getSwipeLayout,
  getSwipeSlots,
  liveActions,
  type SwipeAction,
} from './compactCardSwipeTray';

export { CompactCardSwipeStrip, type CompactCardSwipeStripProps } from './CompactCardSwipeStrip';

// Longer `settleMs` than the settle transition (`transitionend` never comes if a re-sort cancels it).
const SWIPE = {
  lock: SWIPE_LOCK_SLOP_PX,
  verticalAbort: 30,
  settleMs: 500,
  parkThreshold: 60,
  closeThreshold: 24,
} as const;

type Swipe = {
  originX: number;
  startOffset: number;
  resolved: boolean; // Captured at start so letting go acts on what the strip showed.
  towardStart: 1 | -1; // 1 in LTR, -1 in RTL.
  width: number;
  actions: readonly SwipeAction[];
  parkWidth: number;
  deepThreshold: number;
  offset: number;
  armed: boolean;
};
type ActiveGesture =
  | { kind: 'touch'; pointerId: number; startX: number; startY: number; swipe?: Swipe }
  | { kind: 'trackpad'; swipe: Swipe };
type Strip = {
  resolved: boolean;
  label: string;
  actions: readonly SwipeAction[];
  parkWidth: number;
};
type SwipeView = { strip: Strip; armed: boolean; parked: boolean; settling: boolean };
type CardHandle = {
  isTouchSwiping: () => boolean;
  claimTrackpad: (deltaX: number, blockedByDom: boolean) => TrackpadSwipeClaim | undefined;
};
type ParkedCard = { track: EventTarget; offset: number; close: () => void };

// Maps each card's track (and revealed tray while mounted) to its swipe handle.
const handleByNode = new WeakMap<EventTarget, CardHandle>();
let activeParked: ParkedCard | undefined;

const closeActiveParked = (exceptTrack?: EventTarget | null) => {
  if (activeParked && activeParked.track !== exceptTrack) activeParked.close();
};

const getTowardStart = (track: HTMLElement): 1 | -1 =>
  getComputedStyle(track).direction === 'rtl' ? -1 : 1;

const hasHorizontalScrollAncestor = (el: HTMLElement): boolean => {
  for (let node = el.parentElement; node; node = node.parentElement) {
    if (node.scrollWidth > node.clientWidth + 1) {
      const { overflowX } = getComputedStyle(node);
      if (overflowX === 'auto' || overflowX === 'scroll' || overflowX === 'overlay') return true;
    }
  }
  return false;
};

const shouldPark = (s: Swipe): boolean =>
  s.parkWidth > 0 &&
  s.offset >= Math.min(SWIPE.parkThreshold, s.parkWidth * 0.5) &&
  (s.startOffset === 0 || s.offset >= s.startOffset - SWIPE.closeThreshold);

/**
 * For the element holding swipeable cards (`SwipeList` in CompactCardSwipe.css.ts).
 * Uses one `touchmove` listener when touch swipes are enabled (one iOS WebKit touch region) and
 * registers a lightweight macOS trackpad swipe claimer with `desktopHistorySwipe`.
 */
export const useCompactCardSwipeList = (
  listRef: RefObject<HTMLElement | null>,
  { touch = true }: { touch?: boolean } = {}
): void => {
  useEffect(() => {
    const list = listRef.current;
    if (!list) return undefined;
    const onTouchMove = (e: TouchEvent) => {
      if (e.cancelable && e.composedPath().some((n) => handleByNode.get(n)?.isTouchSwiping()))
        e.preventDefault();
    };
    if (touch) list.addEventListener('touchmove', onTouchMove, { passive: false });
    else if (
      activeParked?.track instanceof Node &&
      typeof list.contains === 'function' &&
      list.contains(activeParked.track)
    ) {
      activeParked.close();
    }
    const stopTrackpad = registerTrackpadSwipeClaimer({
      claim: ({ path, deltaX, blockedByDom }) =>
        path.includes(list)
          ? path
              .map((n) => handleByNode.get(n))
              .find(Boolean)
              ?.claimTrackpad(deltaX, blockedByDom)
          : undefined,
      onVerticalScroll: (path) => {
        if (path.includes(list)) closeActiveParked();
      },
      onWindowHidden: () => closeActiveParked(),
    });
    return () => {
      stopTrackpad();
      if (touch) list.removeEventListener('touchmove', onTouchMove);
    };
  }, [listRef, touch]);
};

export type CompactCardSwipeProps = {
  enabled: boolean;
  resolved: boolean;
  label: string;
  /** Receives whether the thread was resolved when the swipe started. */
  onSwipe?: ((wasResolved: boolean) => void) | undefined;
  ignored?: boolean | undefined;
  ignoreLabel?: string | undefined;
  /** Personal ignore always requires an explicit tap on its tray button. */
  onIgnore?: (() => void) | undefined;
  snoozed?: boolean;
  snoozeLabel?: string | undefined;
  /** On open cards, enables parking the Snooze/Resolve split tray. Receives live snooze state. */
  onSnooze?: (wasSnoozed: boolean) => void;
  children: ReactNode;
};

/**
 * Lets a touch swipe (or macOS Electron two-finger trackpad swipe) slide a compact card toward
 * inline-start to park an action tray or deep-pull to Resolve/Reopen when permitted. Mouse and
 * keyboard users keep hover buttons and the actions menu. The list calls `useCompactCardSwipeList`.
 */
export function CompactCardSwipe(props: CompactCardSwipeProps) {
  const { enabled, children } = props;
  const ignoreLabel = props.onIgnore ? props.ignoreLabel : undefined;
  const snoozeLabel =
    !props.resolved && props.onSnooze ? props.snoozeLabel || undefined : undefined;
  const current = { ...props, ignoreLabel, snoozeLabel };
  const propsRef = useLatestRef(current);

  const trackRef = useRef<HTMLDivElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef<ActiveGesture>(undefined);
  const swipedRef = useRef(false);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [view, setView] = useState<SwipeView>();

  const getParked = () =>
    trackRef.current && activeParked?.track === trackRef.current ? activeParked : undefined;

  const setTransform = (offset?: number, dir: 1 | -1 = 1) => {
    if (trackRef.current)
      trackRef.current.style.transform =
        offset === undefined ? '' : `translateX(${-offset * dir}px)`;
  };

  const finishTransition = useCallback(() => {
    clearTimeout(settleTimerRef.current);
    setView((v) =>
      trackRef.current && activeParked?.track === trackRef.current
        ? v && { ...v, settling: false }
        : undefined
    );
  }, []);

  const settle = (next: (prev: SwipeView | undefined) => SwipeView | undefined, animate = true) => {
    clearTimeout(settleTimerRef.current);
    setView(next);
    if (animate) settleTimerRef.current = setTimeout(finishTransition, SWIPE.settleMs);
  };

  const closeParked = () => {
    if (!getParked()) return;
    activeParked = undefined;
    const p = propsRef.current;
    setTransform();
    settle(
      (v) =>
        v && {
          ...v,
          parked: false,
          settling: true,
          strip: {
            ...v.strip,
            actions: liveActions(v.strip.actions, p),
          },
        }
    );
  };

  const startSwipe = (originX: number, initialDelta = 0): Swipe | undefined => {
    const track = trackRef.current;
    const p = propsRef.current;
    if (!track || !p.enabled) return undefined;
    closeActiveParked(track);
    const prev = getParked();
    if (prev) activeParked = undefined;
    const width = track.getBoundingClientRect().width;
    const towardStart = getTowardStart(track);
    const actions = getSwipeActions(p);
    const { parkWidth, deepThreshold } = getSwipeLayout(width, actions);
    const startOffset = prev?.offset ?? 0;
    const offset = Math.min(width, Math.max(0, startOffset + initialDelta));
    const armed = offset >= deepThreshold;
    const strip = { resolved: p.resolved, label: p.label, actions, parkWidth };
    settle(() => ({ strip, armed, parked: false, settling: false }), false);
    setTransform(offset, towardStart);
    return {
      originX,
      startOffset,
      resolved: p.resolved,
      towardStart,
      width,
      actions,
      parkWidth,
      deepThreshold,
      offset,
      armed,
    };
  };

  const updateSwipe = (swipe: Swipe, nextOffset: number) => {
    swipe.offset = Math.min(swipe.width, Math.max(0, nextOffset));
    setTransform(swipe.offset, swipe.towardStart);
    const armed = swipe.offset >= swipe.deepThreshold;
    if (armed !== swipe.armed) {
      swipe.armed = armed;
      setView((v) => v && { ...v, armed });
    }
  };

  const completeSwipe = (swipe: Swipe, commit: boolean, fromTouch: boolean) => {
    const track = trackRef.current;
    const p = propsRef.current;
    if (fromTouch) swipedRef.current = true;
    const actions =
      track && commit && !swipe.armed && p.enabled && shouldPark(swipe)
        ? getSwipeActions(p)
        : undefined;
    if (
      track &&
      actions?.length === swipe.actions.length &&
      actions.every(({ id }, index) => id === swipe.actions[index]?.id)
    ) {
      closeActiveParked(track);
      activeParked = {
        track,
        offset: swipe.parkWidth,
        close: () => actionsRef.current.closeParked(),
      };
      setTransform(swipe.parkWidth, swipe.towardStart);
      const settling = swipe.offset !== swipe.parkWidth;
      settle((v) => v && { ...v, parked: true, armed: false, settling }, settling);
      return;
    }
    setTransform();
    const fire = commit && swipe.armed && p.enabled && !!p.onSwipe;
    if (fire) p.onSwipe?.(swipe.resolved);
    if (swipe.offset === 0) finishTransition();
    else settle((v) => v && { ...v, armed: fire ? v.armed : false, settling: true });
  };

  const endSwipe = (commit: boolean) => {
    const active = activeRef.current;
    activeRef.current = undefined;
    if (active?.swipe) completeSwipe(active.swipe, commit, active.kind === 'touch');
  };

  const abortAll = () => {
    endSwipe(false);
    closeParked();
  };

  const claimTrackpad = (deltaX: number, blockedByDom: boolean): TrackpadSwipeClaim | undefined => {
    const track = trackRef.current;
    if (!track || !propsRef.current.enabled || activeRef.current?.swipe) return undefined;
    const prev = getParked();
    if (!prev && blockedByDom) return undefined;
    const dir = getTowardStart(track);
    const delta = deltaX * dir;
    if (!prev && delta < 0) return undefined; // Closed cards yield to inline-end (Back) swipes.
    const swipe = startSwipe(0, delta);
    if (!swipe) return undefined;
    activeRef.current = { kind: 'trackpad', swipe };
    const ifCurrent = (fn: () => void) => {
      if (activeRef.current?.swipe === swipe) fn();
    };
    return {
      move: (dx) => ifCurrent(() => actionsRef.current.updateSwipe(swipe, swipe.offset + dx * dir)),
      end: () => ifCurrent(() => actionsRef.current.endSwipe(true)),
      cancel: () => ifCurrent(() => actionsRef.current.endSwipe(false)),
      isReadyToCommit: () => activeRef.current?.swipe === swipe && swipe.armed,
    };
  };

  const actionsRef = useLatestRef({ updateSwipe, endSwipe, closeParked, abortAll, claimTrackpad });

  // Register track (and mounted tray) with the list's touchmove handler and macOS trackpad claimer.
  useEffect(() => {
    const track = trackRef.current;
    if (!track) return undefined;
    handleByNode.set(track, {
      isTouchSwiping: () => activeRef.current?.kind === 'touch' && !!activeRef.current.swipe,
      claimTrackpad: (dx, blocked) => actionsRef.current.claimTrackpad(dx, blocked),
    });
    return () => void handleByNode.delete(track);
  }, [actionsRef]);

  const hasStrip = Boolean(view);
  useEffect(() => {
    const el = stripRef.current;
    const handle = trackRef.current && handleByNode.get(trackRef.current);
    if (!hasStrip || !el || !handle) return undefined;
    handleByNode.set(el, handle);
    return () => void handleByNode.delete(el);
  }, [hasStrip]);

  // A card leaving the list mid-swipe may show briefly as a copy (`ui/listMotion.tsx`): at rest.
  useLayoutEffect(() => {
    // Activity can reconnect with a retained tray that the cleanup hid. Start at rest.
    if (stripRef.current) setView(undefined);
    const track = trackRef.current;
    return () => {
      activeRef.current = undefined;
      swipedRef.current = false;
      clearTimeout(settleTimerRef.current);
      if (track && activeParked?.track === track) activeParked = undefined;
      if (track) track.style.transform = '';
      // eslint-disable-next-line react-hooks/exhaustive-deps
      if (stripRef.current) stripRef.current.style.display = 'none';
    };
  }, []);

  // A change in the available actions invalidates the parked width.
  const canIgnore = ignoreLabel !== undefined;
  const canSnooze = snoozeLabel !== undefined;
  const canResolve = !!props.onSwipe;
  useEffect(() => {
    if (!enabled) actionsRef.current.abortAll();
    else actionsRef.current.closeParked();
  }, [actionsRef, enabled, canIgnore, canSnooze, canResolve]);

  useCompactCardSwipeDocumentListeners(
    Boolean(view?.parked),
    trackRef,
    stripRef,
    activeRef,
    actionsRef
  );

  const endTouch = (id: number, commit: boolean) => {
    if (activeRef.current?.kind === 'touch' && id === activeRef.current.pointerId) endSwipe(commit);
  };

  const pointerHandlers: SwipePointerHandlers = {
    onPointerDown: (e) => {
      if (e.currentTarget === stripRef.current && !getParked()) return;
      if (e.isPrimary) endSwipe(false);
      swipedRef.current = false;
      if (!enabled || e.pointerType !== 'touch' || !e.isPrimary) return;
      if (e.clientX <= EDGE_START_MAX_X || e.clientX >= window.innerWidth - EDGE_START_MAX_X)
        return;
      if (!getParked() && trackRef.current && hasHorizontalScrollAncestor(trackRef.current)) return;
      activeRef.current = {
        kind: 'touch',
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
      };
    },
    onPointerMove: (e) => {
      const active = activeRef.current;
      if (active?.kind !== 'touch' || e.pointerId !== active.pointerId) return;
      const dx = e.clientX - active.startX;
      const dy = e.clientY - active.startY;
      if (!active.swipe) {
        if (Math.abs(dx) < SWIPE.lock && Math.abs(dy) < SWIPE.lock) return;
        const track = trackRef.current;
        if (
          Math.abs(dy) >= Math.abs(dx) ||
          !track ||
          (!getParked() && -dx * getTowardStart(track) <= 0)
        ) {
          activeRef.current = undefined;
          return closeParked();
        }
        const swipe = startSwipe(e.clientX);
        if (!swipe) {
          activeRef.current = undefined;
          return;
        }
        active.swipe = swipe;
        // Capture on the always-mounted track so hiding/unmounting the tray never drops capture.
        track.setPointerCapture?.(e.pointerId);
        // Measure a fresh three-action swipe from touch-down, but don't move on lock alone.
        if (swipe.startOffset === 0 && swipe.actions.length === 3) swipe.originX = active.startX;
        return;
      }
      if (Math.abs(dy) >= SWIPE.verticalAbort && Math.abs(dy) > Math.abs(dx) * 1.5) {
        if (trackRef.current?.hasPointerCapture?.(e.pointerId))
          trackRef.current.releasePointerCapture(e.pointerId);
        return endSwipe(false);
      }
      const { swipe } = active;
      updateSwipe(swipe, swipe.startOffset + (swipe.originX - e.clientX) * swipe.towardStart);
    },
    onPointerUp: (e) => endTouch(e.pointerId, true),
    onPointerCancel: (e) => endTouch(e.pointerId, false),
    onLostPointerCapture: (e) => {
      if (e.target === e.currentTarget) endTouch(e.pointerId, false);
    },
  };

  const handleClickCapture = (event: React.MouseEvent<HTMLDivElement>, isTray: boolean) => {
    if (event.detail === 0) {
      if (!isTray) closeParked();
      return;
    }
    if (swipedRef.current) {
      swipedRef.current = false;
    } else if (!isTray && getParked()) {
      closeParked();
      if (isCardActionTarget(event.target, trackRef.current)) return;
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  const runTrayAction = (id: SwipeAction['id']) => {
    const { enabled: live, snoozed, onIgnore, onSnooze, onSwipe } = propsRef.current;
    if (!getParked() || !live || !view) return;
    const focused = stripRef.current?.contains(
      trackRef.current?.ownerDocument.activeElement ?? null
    );
    closeParked();
    if (focused && (id !== 'snooze' || snoozed)) focusCompactCardButton(trackRef.current);
    if (id === 'ignore') onIgnore?.();
    else if (id === 'snooze') onSnooze?.(!!snoozed);
    else onSwipe?.(view.strip.resolved);
  };

  return (
    <>
      {view && (
        <CompactCardSwipeStrip
          {...view.strip}
          actions={view.parked ? liveActions(view.strip.actions, current) : view.strip.actions}
          stripRef={stripRef}
          armed={view.armed}
          parked={view.parked}
          onAction={runTrayAction}
          {...(getSwipeSlots(view.strip.actions)
            ? { ...pointerHandlers, onClickCapture: (e) => handleClickCapture(e, true) }
            : undefined)}
        />
      )}
      <div
        ref={trackRef}
        className={view?.settling ? `${css.SwipeTrack} ${css.SwipeTrackSettling}` : css.SwipeTrack}
        data-compact-card-swipe="track"
        data-no-body-swipe={view ? '' : undefined}
        {...pointerHandlers}
        onClickCapture={(e) => handleClickCapture(e, false)}
        onTransitionEnd={(e) => {
          if (e.target === e.currentTarget && e.propertyName === 'transform') finishTransition();
        }}
      >
        {children}
      </div>
    </>
  );
}
