import {
  createContext,
  type MutableRefObject,
  type ReactElement,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { panelEnter, panelExit, panelMotionMs } from './panelPresence.css';

/**
 * Where a panel is in its life: `shown` (there from the first render, so it does not move in),
 * `enter` (just opened), `swap` (took the place of another panel) or `exit` (closing; it stays
 * mounted until it calls `done`).
 */
export type PanelPhase = 'shown' | 'enter' | 'swap' | 'exit';

/**
 * What `register()` gives a moving panel: called, it unregisters; its `done` is the place's `done`
 * while registered, and ends nothing after. A motion that ends after its panel has gone (another
 * panel took the place, which may close in turn) so leaves the next panel's exit alone. Call it
 * only for the exit you are animating; a kept `done` from an earlier exit is not supported.
 */
export type PanelRegistration = (() => void) & { done: () => void };

export type PanelPresence = {
  phase: PanelPhase;
  /** The closing panel has finished moving out (or does not move), so it may go. */
  done: () => void;
  /**
   * A moving panel announces itself while mounted; it then calls the registration's `done` when it
   * has closed. One that goes first while it closes (a failure took its place) lets the place end
   * its exit.
   */
  register: () => PanelRegistration;
  /**
   * The width the last panel in this place had when it left, which a swapped-in panel starts from:
   * the room's own panels set it as they go, and a moving panel may too.
   */
  lastWidth: MutableRefObject<number | undefined>;
};

const PanelPresenceContext = createContext<PanelPresence | undefined>(undefined);

/** The phase of the panel slot around this component; none outside a slot. */
export const usePanelPresence = (): PanelPresence | undefined => useContext(PanelPresenceContext);

type Slot = {
  /** The key of the panel asked for, or undefined while none is. */
  key?: string;
  /** The key of the panel on screen, which stays while it closes. */
  shownKey?: string;
  phase: PanelPhase;
};

/** Whether the panel on screen is closing: none is asked for, and it has not yet gone. */
const isClosing = (slot: Slot) => slot.key === undefined && slot.shownKey !== undefined;

/**
 * One place for a panel beside the content that opens and closes in motion. Pass the panel to
 * show (with a key naming which one) or undefined; the slot keeps a closing panel mounted until it
 * has moved out, and tells a new panel whether it opens, replaces another, or was there from the
 * start. With `opening`, a panel there from the start opens all the same: the place came with the
 * panel that was just opened (a new page with the navigation the same click opened). Returns what
 * to render in that place, or undefined when nothing is there.
 */
export function usePanelSlot(
  panel: ReactElement | undefined,
  opening = false
): ReactElement | undefined {
  const key = panel ? String(panel.key) : undefined;
  const [slot, setSlot] = useState<Slot>({
    key,
    shownKey: key,
    phase: opening && panel ? 'enter' : 'shown',
  });
  if (slot.key !== key) {
    let phase: PanelPhase = 'exit';
    if (key !== undefined) {
      phase = slot.shownKey === undefined || slot.shownKey === key ? 'enter' : 'swap';
    }
    setSlot({ key, shownKey: key ?? slot.shownKey, phase });
  }
  const lastPanel = useRef(panel);
  useLayoutEffect(() => {
    if (panel) lastPanel.current = panel;
  });
  const lastWidth = useRef<number>(undefined);
  /** Whether the panel was closing at the last commit, until `done`. */
  const closingRef = useRef(false);
  const done = useCallback(() => {
    closingRef.current = false;
    // Once the panel has gone, a later `done` (from its last mover as it goes) changes nothing.
    setSlot((current) => (isClosing(current) ? { phase: 'shown' } : current));
  }, []);
  const movers = useRef(0);
  const register = useCallback(() => {
    movers.current += 1;
    let registered = true;
    const unregister = () => {
      registered = false;
      movers.current -= 1;
      // The last moving panel went while it closed without calling `done` (a failure took its
      // place), so nothing would end the exit.
      if (movers.current === 0 && closingRef.current) done();
    };
    return Object.assign(unregister, {
      done: () => {
        if (registered) done();
      },
    });
  }, [done]);
  // Runs after the panel's own effects: with no moving panel inside (a canvas without its
  // content, or other content), what closes leaves at once.
  const closing = isClosing(slot);
  useLayoutEffect(() => {
    closingRef.current = closing;
    if (closing && movers.current === 0) done();
  }, [closing, done]);
  const value = useMemo(
    () => ({ phase: slot.phase, done, register, lastWidth }),
    [slot.phase, done, register]
  );
  const shown = panel ?? (slot.shownKey === undefined ? undefined : lastPanel.current);
  return shown && <PanelPresenceContext value={value}>{shown}</PanelPresenceContext>;
}

/**
 * The form a panel shows in, such as beside the content or over it, given the form the layout
 * asks for now. A closing panel keeps the form it had while it was open: when the layout changes
 * as it closes (a window narrowed to a phone, where the panel would lie over the content), it does
 * not move out in the new form, which would open over the content (and take the focus) only to
 * close, but goes at once.
 */
export function usePanelForm<Form>(form: Form): Form {
  const presence = usePanelPresence();
  const closing = presence?.phase === 'exit';
  const [openForm, setOpenForm] = useState(form);
  if (!closing && !Object.is(openForm, form)) setOpenForm(form);
  const changed = closing && !Object.is(openForm, form);
  const done = presence?.done;
  useLayoutEffect(() => {
    if (changed) done?.();
  }, [changed, done]);
  return closing ? openForm : form;
}

/** A panel's width and the gap it adds beside itself, both in pixels. */
export type PanelSize = { width: number; gap: number };

/** Observe or cancel panel motion without exposing a native animation object. */
export type PanelMotion = Pick<Animation, 'playState' | 'cancel'> & {
  readonly finished: Promise<PanelMotion>;
};

const prefersReducedMotion = (): boolean =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Measures the full target card width of the row for snap-to-fill previews. */
export const measureFullRowWidth = (parent: HTMLElement): number => {
  const style = getComputedStyle(parent);
  const endPad = Number.parseFloat(style.paddingInlineEnd) || 0;
  if (endPad > 0) return Math.max(0, parent.clientWidth - 2 * endPad);
  const padding =
    (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0);
  return Math.max(0, parent.clientWidth - padding);
};

/**
 * Finds the nearest ancestor box that participates in layout (skipping `display: contents`
 * wrappers), for measuring row width, observing resizes, and reading the row's end gap.
 */
export const layoutParentOf = (element: HTMLElement | null | undefined): HTMLElement | null => {
  let parent = element?.parentElement ?? null;
  while (
    parent &&
    (parent.style?.display === 'contents' ||
      (typeof getComputedStyle === 'function' &&
        typeof Element !== 'undefined' &&
        parent instanceof Element &&
        getComputedStyle(parent).display === 'contents'))
  ) {
    parent = parent.parentElement;
  }
  return parent;
};

/**
 * The gap a panel at the end of a row brings: the room leaves room for it at its end only while
 * the panel is there, so a panel moving in or out carries that gap as a negative start margin.
 */
export const panelGap = (panel: HTMLElement, side: 'start' | 'end'): number => {
  if (side !== 'end') return 0;
  const parent = layoutParentOf(panel);
  if (!parent) return 0;
  return Number.parseFloat(getComputedStyle(parent).paddingInlineEnd) || 0;
};

/** Where a moving panel is now. */
export const currentPanelSize = (panel: HTMLElement): PanelSize => ({
  width: panel.getBoundingClientRect().width,
  gap: -(Number.parseFloat(getComputedStyle(panel).marginInlineStart) || 0),
});

const panelMotions = new WeakMap<HTMLElement, () => void>();
const clearPanelMotion = (panel: HTMLElement) => {
  panel.removeAttribute('data-panel-motion');
  (['from-width', 'from-margin', 'to-width', 'to-margin'] as const).forEach((suffix) =>
    panel.style.removeProperty(`--mr-panel-${suffix}`)
  );
};

/**
 * Moves a panel from one size to another: the browser animates its width (and the gap, as a start
 * margin), so React renders nothing per frame. `hold` keeps the end size after the motion, for a
 * panel about to leave. A panel that stays moves toward its own width on every frame rather than
 * to `to`, so it arrives where it settles also when that changes on the way: a panel that just
 * mounted measures the room beside it only after its motion has started. Returns undefined, and
 * moves nothing, under reduced motion or if no matching CSS animation starts.
 */
export const animatePanel = (
  panel: HTMLElement,
  from: PanelSize,
  to: PanelSize,
  hold: boolean
): PanelMotion | undefined => {
  panelMotions.get(panel)?.();
  if (
    prefersReducedMotion() ||
    typeof panel.setAttribute !== 'function' ||
    typeof getComputedStyle !== 'function' ||
    !panel.isConnected
  )
    return undefined;
  void getComputedStyle(panel).animationName;
  panel.style.setProperty('--mr-panel-from-width', `${from.width}px`);
  panel.style.setProperty('--mr-panel-from-margin', `${-from.gap}px`);
  if (hold) {
    panel.style.setProperty('--mr-panel-to-width', `${to.width}px`);
    panel.style.setProperty('--mr-panel-to-margin', `${-to.gap}px`);
  }
  panel.setAttribute('data-panel-motion', hold ? 'exit' : 'enter');
  const { animationName: activeName, display } = getComputedStyle(panel);
  const expectedName = hold ? panelExit : panelEnter;
  if (
    display === 'none' ||
    !activeName ||
    !activeName.split(',').some((name) => name.trim() === expectedName)
  ) {
    clearPanelMotion(panel);
    return undefined;
  }

  let playState: PanelMotion['playState'] = 'running';
  let resolve!: (motion: PanelMotion) => void;
  let reject!: (reason: DOMException) => void;
  const finished = new Promise<PanelMotion>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  // Consumers need not observe an enter's promise just to be able to cancel it.
  void finished.catch(() => undefined);
  const motion: PanelMotion = {
    get playState() {
      return playState;
    },
    cancel,
    finished,
  };
  const { ownerDocument } = panel;
  const clear = () => {
    if (panelMotions.get(panel) !== cancel) return;
    panelMotions.delete(panel);
    clearPanelMotion(panel);
  };
  const stopWatching = () => {
    window.clearTimeout(startup);
    panel.removeEventListener('animationstart', onStart);
    panel.removeEventListener('animationend', onEnd);
    panel.removeEventListener('animationcancel', onCancel);
    ownerDocument.removeEventListener('visibilitychange', onVisibility);
  };
  function cancel() {
    if (playState === 'idle') return;
    playState = 'idle';
    stopWatching();
    clear();
    reject(new DOMException('The animation was cancelled.', 'AbortError'));
  }
  const complete = () => {
    if (playState !== 'running') return;
    playState = 'finished';
    stopWatching();
    if (!hold) clear();
    resolve(motion);
  };
  const matches = (event: AnimationEvent) =>
    event.target === panel && event.animationName === expectedName && !event.pseudoElement;
  let started = false;
  const onStart = (event: AnimationEvent) => {
    if (!matches(event)) return;
    started = true;
    window.clearTimeout(startup);
  };
  // A previous CSS run's cancellation can be delivered after its replacement installs listeners.
  const isCurrent = (event: AnimationEvent) => matches(event) && (started || !event.isTrusted);
  const onEnd = (event: AnimationEvent) => {
    if (isCurrent(event)) complete();
  };
  const onCancel = (event: AnimationEvent) => {
    if (isCurrent(event)) cancel();
  };
  const onVisibility = () => {
    if (ownerDocument.visibilityState === 'hidden') complete();
  };
  const startup = window.setTimeout(complete, panelMotionMs + 150);
  panelMotions.set(panel, cancel);
  panel.addEventListener('animationstart', onStart);
  panel.addEventListener('animationend', onEnd);
  panel.addEventListener('animationcancel', onCancel);
  ownerDocument.addEventListener('visibilitychange', onVisibility);
  return motion;
};

/** How long `data-just-filled` stays on after filling to drive the Fill button landing pulse. */
const FILL_PULSE_MS = 750;

/**
 * Briefly sets `data-just-filled` when a panel transitions from beside to full width (skipped under
 * reduced motion, on initial mount, while exiting, or when unfolding straight from folded).
 */
export function useJustFilled(
  full: boolean,
  folded: boolean,
  passthrough: boolean,
  phase: PanelPhase
): boolean {
  const prevFullRef = useRef(full);
  const prevFoldedRef = useRef(folded);
  const [justFilled, setJustFilled] = useState(false);

  useEffect(() => {
    const wasFull = prevFullRef.current;
    const wasFolded = prevFoldedRef.current;
    prevFullRef.current = full;
    prevFoldedRef.current = folded;

    if (!full || folded || passthrough || phase === 'exit' || wasFull || wasFolded) {
      setJustFilled(false);
      return undefined;
    }
    if (prefersReducedMotion()) return undefined;
    setJustFilled(true);
    const timer = setTimeout(() => setJustFilled(false), FILL_PULSE_MS);
    return () => clearTimeout(timer);
  }, [folded, full, passthrough, phase]);

  return justFilled;
}
