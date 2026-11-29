import {
  PureComponent,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
} from 'react';
import { onCssTransitionDone } from './cssMotion';
import { motion } from './styles/Motion.css';
import { transition } from './styles/transition';
import './listMotion.css';

// A row is a stacking context at rest (listMotion.css.ts): one that became one only while it
// played would have the browser lay out the whole list at the start and the end of every play.
const ROW = 'data-motion-row';

const GLIDE_PROPERTIES = ['translate'];
const GLIDE_TRANSITION = transition(GLIDE_PROPERTIES, motion.duration.Slower);
const ENTER_PROPERTIES = ['opacity', 'translate', 'scale'];
const ENTER_TRANSITION = transition(
  ENTER_PROPERTIES,
  motion.duration.Slow,
  motion.easing.Decelerate
);
const LEAVE_PROPERTIES = ['opacity', 'scale'];
const LEAVE_TRANSITION = transition(
  LEAVE_PROPERTIES,
  motion.duration.Normal,
  motion.easing.Accelerate
);

type RowPlay = {
  row: HTMLElement;
  kind: 'glide' | 'enter' | 'leave';
  detach?: () => void;
  finish: () => void;
};

type Start = Pick<RowPlay, 'row' | 'kind'> & { style: Partial<CSSStyleDeclaration> };

/**
 * A list of more rows than this plays nothing and is not read. Starting a play makes the browser
 * work through the page around the rows that move, which grows with the list: in a Compact room
 * of 600 cards a filter change showed its first frame 30 to 85 ms later than without motion
 * (production build), in one of 300 no later.
 */
export const MOST_ROWS_IN_MOTION = 300;

/**
 * A play the browser has not ended after this long is ended: its rows show at their places, and
 * the rows that left are gone. Well past the longest play, also where a busy page starts it
 * late. A browser that never ran an animation would leave every row as the play's first frame
 * shows it: on a phone, cards that had left stayed where they stood.
 */
export const LONGEST_PLAY_MS = 1000;

/** A row and where it showed on the page. */
type Place = { row: HTMLElement; rect: DOMRect };

/** The rows in view before a change, and where the list stood then. */
type Before = { rows: Map<string, Place>; list: DOMRect; scrollTop: number; scrollLeft: number };

/**
 * Whether motion may play at all: the page is seen and the reader did not ask for less. Read
 * through `globalThis`, so a component that asks while rendering outside a page (a unit test in
 * node) does not throw.
 */
export const motionAllowed = (): boolean =>
  // A page nobody sees plays nothing, so a row that left would never finish leaving.
  globalThis.document?.visibilityState !== 'hidden' &&
  !(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false);

const rowsOf = (list: HTMLElement): HTMLElement[] => [
  ...list.querySelectorAll<HTMLElement>(`[${ROW}]`),
];

const nearView = ({ top, bottom }: DOMRect): boolean =>
  bottom > -window.innerHeight / 2 && top < window.innerHeight * 1.5;

const readRows = (all: HTMLElement[]): Map<string, Place> => {
  const rows = new Map<string, Place>();
  all.forEach((row) => {
    const key = row.getAttribute(ROW);
    if (!key) return;
    const rect = row.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) return;
    rows.set(key, { row, rect });
  });
  return rows;
};

const readBefore = (list: HTMLElement): Before | undefined => {
  if (!motionAllowed() || typeof list.querySelectorAll !== 'function') return undefined;
  const all = rowsOf(list);
  if (all.length > MOST_ROWS_IN_MOTION) return undefined;
  const rows = readRows(all);
  rows.forEach(({ rect }, key) => {
    if (!nearView(rect)) rows.delete(key);
  });
  if (rows.size === 0) return undefined;
  const { scrollTop, scrollLeft } = list;
  return { rows, list: list.getBoundingClientRect(), scrollTop, scrollLeft };
};

/** A copy out of the flow and out of reach of the pointer, keyboard and screen reader. */
const leavingRow = ({ row, rect }: Place, top: number, left: number): Start => {
  const copy = row.cloneNode(true) as HTMLElement;
  copy.removeAttribute(ROW);
  copy.setAttribute('aria-hidden', 'true');
  copy.setAttribute('inert', '');
  return {
    row: copy,
    kind: 'leave',
    style: {
      position: 'absolute',
      top: `${rect.top + top}px`,
      // eslint-disable-next-line no-restricted-syntax -- getBoundingClientRect measures from the left in all languages
      left: `${rect.left + left}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
      margin: '0',
      pointerEvents: 'none',
      opacity: '1',
      scale: '1',
    },
  };
};

/** Whether a row shows within half a pixel of where it showed. */
const samePlace = (now: DOMRect, was: DOMRect): boolean =>
  Math.abs(now.left - was.left) < 0.5 && Math.abs(now.top - was.top) < 0.5;

const startGlide = (play: RowPlay) => {
  const { row } = play;
  play.detach = onCssTransitionDone(row, GLIDE_PROPERTIES, play.finish);
  row.style.transition = GLIDE_TRANSITION;
  row.style.translate = 'none';
};

/** Plays the change from `before` to the list as it is now. */
const play = (
  list: HTMLElement,
  before: Before,
  active: Set<RowPlay>,
  holdOnStart: boolean,
  offWindow?: ReadonlySet<string>
): boolean => {
  const all = rowsOf(list);
  if (all.length > MOST_ROWS_IN_MOTION) return false;
  // First read every destination, including where a visible row moved out of view.
  const destinations = readRows(all);
  const keys = new Set(all.map((row) => row.getAttribute(ROW)));
  const moves: { row: HTMLElement; dx: number; dy: number }[] = [];
  const left: Place[] = [];
  let stayed = false;
  before.rows.forEach((was, key) => {
    const now = destinations.get(key);
    if (!now) {
      if (!was.row.isConnected && !keys.has(key) && !offWindow?.has(key)) left.push(was);
      return;
    }
    stayed = true;
    if (!samePlace(now.rect, was.rect)) {
      moves.push({
        row: now.row,
        dx: was.rect.left - now.rect.left,
        dy: was.rect.top - now.rect.top,
      });
    }
  });
  if (!stayed) return false; // A different room/search: there is nothing to follow.

  // The row that travels furthest passes over the others; of rows that swap, the one going up.
  const far = Math.max(0, ...moves.map(({ dy }) => Math.abs(dy)));
  let over = moves.filter(({ dy }) => Math.abs(dy) > far - 1);
  if (over.some(({ dy }) => dy > 0)) over = over.filter(({ dy }) => dy > 0);
  const raised = new Set(over.length < moves.length ? over : []);
  const starts = moves.map<Start>((move) => ({
    row: move.row,
    kind: 'glide',
    style: { translate: `${move.dx}px ${move.dy}px`, zIndex: raised.has(move) ? '1' : '' },
  }));
  destinations.forEach(({ row, rect }, key) => {
    if (!before.rows.has(key) && nearView(rect)) {
      starts.push({
        row,
        kind: 'enter',
        style: { opacity: '0', translate: '0px -8px', scale: '0.98' },
      });
    }
  });
  if (left.length > 0) {
    const top = before.scrollTop - before.list.top - list.clientTop;
    const x = before.scrollLeft - before.list.left - list.clientLeft;
    left.forEach((place) => starts.push(leavingRow(place, top, x)));
  }
  if (starts.length === 0) return false;

  starts.forEach(({ row, kind, style }) => {
    Object.assign(row.style, style, { transition: 'none' });
    // First in the list, so the rows that close the gap pass over it.
    if (kind === 'leave') list.prepend(row);
  });
  // Commit all first frames in one style-only pass, before setting any destinations.
  starts.forEach(({ row }) => void getComputedStyle(row).opacity);

  const batch = new Set<RowPlay>();
  const timer = window.setTimeout(() => batch.forEach(({ finish }) => finish()), LONGEST_PLAY_MS);
  starts.forEach(({ row, kind }) => {
    const run: RowPlay = {
      row,
      kind,
      finish: () => {
        if (!active.delete(run)) return;
        run.detach?.();
        if (kind === 'leave') row.remove();
        else
          Object.assign(row.style, {
            transition: '',
            translate: '',
            scale: '',
            opacity: '',
            zIndex: '',
          });
        batch.delete(run);
        if (batch.size === 0) window.clearTimeout(timer);
      },
    };
    active.add(run);
    batch.add(run);
    if (kind === 'glide') {
      if (!holdOnStart) startGlide(run);
    } else if (kind === 'enter') {
      run.detach = onCssTransitionDone(row, ENTER_PROPERTIES, run.finish);
      Object.assign(row.style, {
        transition: ENTER_TRANSITION,
        translate: 'none',
        opacity: '1',
        scale: '1',
      });
    } else {
      run.detach = onCssTransitionDone(row, LEAVE_PROPERTIES, run.finish);
      Object.assign(row.style, { transition: LEAVE_TRANSITION, opacity: '0', scale: '0.96' });
    }
  });
  return true;
};

const holdNow = (play: RowPlay): void => {
  const { row } = play;
  const shown = getComputedStyle(row).translate;
  if (!shown || shown === 'none') {
    play.finish();
    return;
  }
  play.detach?.();
  play.detach = undefined;
  row.style.transition = 'none';
  row.style.translate = shown;
};

type BeforeChangeProps = {
  order: string;
  read: () => Before | undefined;
  keep: (before: Before | undefined) => void;
};

/**
 * Reads the rows right before React changes them. Only a class is told when that is: an effect
 * runs after the change, when the rows that left are gone and the others have moved.
 */
class BeforeChange extends PureComponent<BeforeChangeProps> {
  override getSnapshotBeforeUpdate(): Before | null {
    const { read } = this.props;
    return read() ?? null;
  }

  override componentDidUpdate(
    _props: BeforeChangeProps,
    _state: unknown,
    before: Before | null
  ): void {
    const { keep } = this.props;
    keep(before ?? undefined);
  }

  override render(): null {
    return null;
  }
}

/**
 * Shows what a change does to a list's rows: a row that moved glides from where it was, a new
 * row fades in, and a row that left fades where it stood while the rows after it close the gap.
 *
 * A row is any element inside the list with `data-motion-row`, whose value names it across
 * renders. `order` is a text that changes whenever rows may have moved, come or gone. Render
 * what the hook returns inside the list's component, and give the list a `position`, which a
 * leaving row is placed against.
 *
 * Only rows in view or within half a page of it play. The rows are read once before and once
 * after a change of `order`, and a render that keeps the order costs nothing. A list of more than
 * `MOST_ROWS_IN_MOTION` rows, before or after the change, plays nothing and changes as it would
 * without the hook. The read after the change makes the browser work out the changed
 * page's style and layout inside the commit, work its next frame would have done. Rows play by
 * `translate`, `scale` and `opacity`, which no layout follows; a row is read while it plays, so
 * keep code that measures rows off the row element itself. A change of `order` while rows play
 * starts the glides of rows that moved again from where they show, lets the plays of rows that
 * show where they did run on, and ends the fades of rows that left at once; a play the browser
 * has not ended after `LONGEST_PLAY_MS` is ended. Nothing plays
 * when no row in view stays, with reduced motion or in a page nobody sees.
 * Call it after a hook that scrolls the list in a layout effect: the rows are read
 * where that leaves them.
 *
 * A press in the list holds the plays of its rows where they show until its click or cancel, so
 * the pressed row stays under the pointer and gets the click. A row that glided on took the
 * release to the row beside it, and a click whose press and release hit different elements goes
 * to the element that holds both, here the list (a Compact card pressed while the list sorted
 * itself anew opened nothing). A finger's click is aimed after its pointerup, so the release
 * alone does not let go; a change of `order` after it plays at once (a swipe resolves a card at
 * its release, also one that comes as a touchend alone, and no click follows), and what the
 * press held plays on with it. Before it, and less than `LONGEST_PLAY_MS` into the press, a
 * change starts its plays held at their first frame. A held glide starts again from where its
 * row stood. A press that ends in neither click nor cancel (a drag, a long press) leaves the
 * plays held until `LONGEST_PLAY_MS` ends them. A row that comes in, and the copy of one that
 * left, always fade on.
 */
export const useListMotion = (
  listRef: RefObject<HTMLElement | null>,
  order?: string,
  offWindow?: ReadonlySet<string>
) => {
  const beforeRef = useRef<Before>(undefined);
  const runningRef = useRef(new Set<RowPlay>());
  const offWindowRef = useRef(offWindow);
  offWindowRef.current = offWindow;
  const pressRef = useRef<{ id: number; at: number; up?: boolean }>(undefined);
  const read = useCallback(
    () => (listRef.current ? readBefore(listRef.current) : undefined),
    [listRef]
  );
  const letGo = useCallback(() => {
    const held = [...runningRef.current].filter(
      ({ kind, detach, row }) => kind === 'glide' && !detach && row.isConnected
    );
    held.forEach(({ row }) => void getComputedStyle(row).translate);
    held.forEach(startGlide);
    pressRef.current = undefined;
  }, []);
  const keep = useCallback((before: Before | undefined) => {
    beforeRef.current = before;
  }, []);

  useLayoutEffect(() => {
    const active = runningRef.current;
    return () => active.forEach(({ finish }) => finish());
  }, []);

  useLayoutEffect(() => {
    const before = beforeRef.current;
    beforeRef.current = undefined;
    const list = listRef.current;
    const active = runningRef.current;
    if (!before || !list || order === undefined || !motionAllowed()) {
      active.forEach(({ finish }) => finish());
      return;
    }
    // Let a play run on if its row still shows at the same place. Clear superseded plays and
    // leaving copies before measuring so redirected glides start from the old visual position.
    const stayed = new Set<HTMLElement>();
    if (active.size > 0) {
      before.rows.forEach(({ row, rect }) => {
        if (row.isConnected && samePlace(row.getBoundingClientRect(), rect)) stayed.add(row);
      });
      active.forEach(({ row, finish }) => {
        if (!stayed.has(row)) finish();
      });
    }
    const press = pressRef.current;
    const holdOnStart = !!press && !press.up && performance.now() - press.at < LONGEST_PLAY_MS;
    const started = play(list, before, active, holdOnStart, offWindowRef.current);
    // A change brought by a release (e.g. a swipe) plays without waiting for a click.
    if (press?.up && started) letGo();
  }, [letGo, listRef, order]);

  useEffect(() => {
    // Rendered outside a page (a unit test in node), there is no press to listen for.
    if (typeof window === 'undefined') return undefined;
    // Only the pointer that pressed ends its press: by its cancel, or by its click after its
    // release (a click names its pointer in some browsers only, and one that does must name
    // this one). The last finger's lift is a release too: a touch can end with no pointerup,
    // and a swipe resolves its card then (CompactCardSwipe).
    const end = (event: Event) => {
      const press = pressRef.current;
      const id = (event as PointerEvent).pointerId;
      const mine = press?.id === id;
      const touch = event.type.startsWith('touch');
      if (touch || event.type === 'pointerup') {
        if (press && (touch ? !(event as TouchEvent).touches.length : mine)) press.up = true;
      } else if (event.type === 'click' ? press?.up && (mine || !(id >= 0)) : mine) letGo();
    };
    const hold = (event: PointerEvent) => {
      const { target, pointerId: id } = event;
      if (event.button !== 0 || !(target instanceof Node)) return;
      if (!listRef.current?.contains(target)) return;
      // Another pointer's press while one is under way holds nothing more: the first holds it all.
      const last = pressRef.current;
      const underWay = last && !last.up && performance.now() - last.at < LONGEST_PLAY_MS;
      if (underWay && last.id !== id) return;
      const pressed = ({ row }: RowPlay) => Number(row.contains(target));
      // Hold the pressed row before it can glide further away from the pointer.
      [...runningRef.current]
        .filter(({ kind, detach }) => kind === 'glide' && !!detach)
        .sort((a, b) => pressed(b) - pressed(a))
        .forEach(holdNow);
      pressRef.current = { id, at: performance.now() };
    };
    // On the window, capturing: before the row's handlers act, and for a list that mounts later.
    const ends = ['pointerup', 'pointercancel', 'click', 'touchend', 'touchcancel'];
    window.addEventListener('pointerdown', hold, true);
    ends.forEach((type) => window.addEventListener(type, end, true));
    return () => {
      window.removeEventListener('pointerdown', hold, true);
      ends.forEach((type) => window.removeEventListener(type, end, true));
      pressRef.current = undefined;
    };
  }, [letGo, listRef]);

  return order === undefined ? null : <BeforeChange order={order} read={read} keep={keep} />;
};
