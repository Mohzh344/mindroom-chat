import React, { CSSProperties, ReactNode, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import {
  atomWithLocalStorage,
  getLocalStorageItem,
  setLocalStorageItem,
} from '../../lib/state/atomWithLocalStorage';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { blockSelection } from '../dragSelection';
import {
  animatePanel,
  currentPanelSize,
  layoutParentOf,
  measureFullRowWidth,
  panelGap,
  type PanelMotion,
  type PanelPhase,
  type PanelRegistration,
  useJustFilled,
  usePanelPresence,
} from './panelPresence';
import { PanelFrameStrip } from './PanelFrame';
import { usePanelFrame } from './panelFrameContext';
import { STRIP_WIDTH } from './PanelFrame.css';
import * as css from './ResizablePanel.css';

/** The narrowest a resizable panel settles at, unless its row is narrower still. */
export const MIN_WIDTH = 200;
const MAX_WIDTH = 600;
/** How far past its narrowest a drag goes before its release collapses the panel. */
const COLLAPSE_PAST = 40;
/** How far past its widest a drag goes before its release fills the content's place. */
const EXPAND_PAST = 40;
/** The conversation column keeps at least this much room beside a resizable side panel. */
export const CONVERSATION_MIN_WIDTH = 360;
/**
 * A room's side panel has no ceiling of its own: it grows until the conversation beside it keeps
 * CONVERSATION_MIN_WIDTH, however wide the row, and a release further than EXPAND_PAST past that
 * edge fills the room.
 */
export const SIDE_PANEL_MAX_WIDTH = Number.POSITIVE_INFINITY;
const clamp = (width: number, max: number, min = MIN_WIDTH) =>
  Math.min(Math.max(Math.min(min, max), width), max);
const readWidth = (key: string, max: number): number | undefined => {
  const value = getLocalStorageItem<unknown>(key, undefined);
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? clamp(value, max)
    : undefined;
};

type Drag = {
  pointerId: number;
  startX: number;
  startWidth: number;
  width: number;
  direction: number;
  unblock: () => void;
};

/** Ends the drag a panel holds, if any, without committing it. */
const dropDrag = (ref: React.MutableRefObject<Drag | undefined>) => {
  const drag = ref.current;
  ref.current = undefined;
  drag?.unblock();
};

export function ResizablePanel({
  children,
  onCollapse,
  onExpand,
  expandLabel,
  storageKey,
  defaultWidth = 256,
  fullWidth = false,
  passthrough = false,
  openStrip = false,
  side = 'start',
  minContentWidth = 320,
  maxPanelWidth = MAX_WIDTH,
  resizeLabel,
  collapseLabel,
  testId,
  overlay,
  onKeyDown,
  onFocus,
  onBlur,
}: {
  children: ReactNode;
  onCollapse?: () => void;
  /**
   * Released this far past its widest (`EXPAND_PAST`), a drag that went over the content beside
   * the panel calls this instead of keeping a width, for the panel to take the content's place.
   * In a frame (PanelFrame) it fills the room by default, as the frame's Fill does.
   */
  onExpand?: () => void;
  /** What the splitter says while a release would call `onExpand`. */
  expandLabel?: string;
  storageKey: string;
  defaultWidth?: number;
  fullWidth?: boolean;
  /** Render no box of its own, for a child that positions itself (such as a full-screen phone panel). */
  passthrough?: boolean;
  /** Keep the 40 px Fill/Fold strip while open (for legacy `title: 'own'` plugins). */
  openStrip?: boolean;
  side?: 'start' | 'end';
  minContentWidth?: number;
  /** The widest the panel may be dragged; the content beside it keeps minContentWidth. */
  maxPanelWidth?: number;
  resizeLabel: string;
  collapseLabel?: string;
  testId: string;
  /**
   * Rendered over the panel after its content, for a child placed against the panel's box; the
   * content's width is `--mr-panel-content-width` there too. Above the splitter in z-index, it
   * keeps clear of the splitter's reach into the panel (`--mr-panel-handle-inset`).
   */
  overlay?: ReactNode;
  /** Sees the keys pressed in the panel, on its splitter, and in what its content opens elsewhere. */
  onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>;
  /** See the focus come into and leave the panel, its splitter and what its content opens. */
  onFocus?: React.FocusEventHandler<HTMLDivElement>;
  onBlur?: React.FocusEventHandler<HTMLDivElement>;
}) {
  const widthAtom = useMemo(
    () =>
      atomWithLocalStorage(storageKey, (key) => readWidth(key, maxPanelWidth), setLocalStorageItem),
    [storageKey, maxPanelWidth]
  );
  const [preferredWidth, setPreferredWidth] = useAtom(widthAtom);
  const [previewWidth, setPreviewWidth] = useState<number>();
  // Until the row is measured, as much room as the panel can use (one with no ceiling, its own width,
  // so it stays finite): its first layout is the width it settles on, which what lies beside it
  // (PanelRow) measures.
  const [availableWidth, setAvailableWidth] = useState(
    () =>
      (Number.isFinite(maxPanelWidth) ? maxPanelWidth : (preferredWidth ?? defaultWidth)) +
      minContentWidth
  );
  const panelRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<Drag>(undefined);
  const presence = usePanelPresence();
  const phase = presence?.phase ?? 'shown';
  const mobile = useScreenSizeContext() === ScreenSize.Mobile;
  // A room's side panel in its frame (PanelFrame) fills the room or folds to its tab as the frame
  // says.
  const frame = usePanelFrame();
  const { t } = useTranslation();
  // In a frame, a drag released past the panel's widest fills the room with it, as Fill does.
  const expand = onExpand ?? (frame ? () => frame.setLayout('filled') : undefined);
  const expandText = onExpand
    ? expandLabel
    : frame && t('mindroomUi.sidePanel.fill', { label: frame.label });
  const full = fullWidth || frame?.layout === 'filled';
  const folded = frame?.layout === 'folded';
  /** Beside the content, at a width of its own: the splitter resizes it. */
  const resizable = !full && !folded && !passthrough;
  // Folded, only the frame's edge tab shows; open, only legacy `openStrip` panels reserve a strip.
  const strip = folded || (openStrip && frame) ? STRIP_WIDTH : 0;
  const smallest = MIN_WIDTH + strip;
  // Beside the content a panel opens and closes by moving its width; phones, full-width and
  // folded panels switch at once.
  const moves = resizable && !mobile;
  const motionRef = useRef<PanelMotion>(undefined);
  const registration = useRef<PanelRegistration>(undefined);
  const phaseSeen = useRef<PanelPhase>('shown');
  /** The width a released drag left on screen, which the next commit moves from. */
  const releasedAt = useRef<number>(undefined);
  const movesRef = useRef(moves);
  const [fullRowWidth, setFullRowWidth] = useState(0);
  const maxWidth = Math.max(
    Math.min(smallest, availableWidth),
    Math.min(maxPanelWidth, availableWidth - minContentWidth)
  );
  const minWidth = Math.min(smallest, maxWidth);
  const settledWidth = clamp(preferredWidth ?? defaultWidth, maxWidth, smallest);
  // A drag past the panel's narrowest or widest holds the box at that edge while pointer travel
  // beyond it charges collapse or expand.
  const width =
    previewWidth === undefined || full ? settledWidth : clamp(previewWidth, maxWidth, minWidth);
  const contentWidth = Math.max(width, minWidth);
  const canCollapseDrag =
    !full && !folded && !!onCollapse && phase !== 'exit' && previewWidth !== undefined;
  const under = canCollapseDrag ? Math.max(0, minWidth - previewWidth) : 0;
  const collapseCharging = under > 0;
  const collapseProgress = collapseCharging ? Math.min(1, under / COLLAPSE_PAST) : 0;
  const collapseOnRelease = canCollapseDrag && under >= COLLAPSE_PAST;
  const collapsePull = collapseCharging ? Math.round(3 * Math.tanh(under / 28)) : 0;
  const canExpandDrag = !full && !!expand && phase !== 'exit' && previewWidth !== undefined;
  const over = canExpandDrag ? Math.max(0, previewWidth - maxWidth) : 0;
  const expandCharging = over > 0;
  const expandProgress = expandCharging ? Math.min(1, over / EXPAND_PAST) : 0;
  const expandHighlight = over >= EXPAND_PAST * 0.4;
  const expandOnRelease = canExpandDrag && over > EXPAND_PAST;
  const expandPull = expandCharging && !expandOnRelease ? Math.round(3 * Math.tanh(over / 28)) : 0;
  const dragging = !full && !folded && phase !== 'exit' && previewWidth !== undefined;
  const resizeDirection = () => {
    const inlineDirection =
      panelRef.current && getComputedStyle(panelRef.current).direction === 'rtl' ? -1 : 1;
    return side === 'end' ? -inlineDirection : inlineDirection;
  };

  // Open, close or swap places in motion when the slot's phase changes.
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (phase === phaseSeen.current) return;
    phaseSeen.current = phase;
    if (!moves || !panel) {
      if (phase === 'exit') presence?.done();
      return;
    }
    // Turned around mid-motion, a panel moves on from where it is.
    const now = motionRef.current?.playState === 'running' ? currentPanelSize(panel) : undefined;
    motionRef.current?.cancel();
    const gap = panelGap(panel, side);
    if (phase === 'exit') {
      // A drag released past the threshold left the panel at its width; it closes from there.
      const motion = animatePanel(panel, now ?? { width, gap: 0 }, { width: 0, gap }, true);
      motionRef.current = motion;
      // Its own `done`, which ends nothing once this panel has gone.
      if (motion) void motion.finished.then(registration.current?.done, () => undefined);
      else presence?.done();
      return;
    }
    if (previewWidth !== undefined) setPreviewWidth(undefined);
    let from = now ?? { width: 0, gap };
    if (phase === 'swap') from = { width: presence?.lastWidth.current ?? settledWidth, gap: 0 };
    motionRef.current = animatePanel(panel, from, { width: settledWidth, gap: 0 }, false);
  }, [moves, phase, presence, previewWidth, settledWidth, side, width]);

  // A drag released above the threshold moves on from where it let go to the width it settled on.
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const released = releasedAt.current;
    releasedAt.current = undefined;
    movesRef.current = moves;
    if (panel && released !== undefined && moves && released !== width) {
      motionRef.current?.cancel();
      const from = { width: released, gap: 0 };
      motionRef.current = animatePanel(panel, from, { width, gap: 0 }, false);
    }
  });

  const justFilled = useJustFilled(full, folded, passthrough, phase);

  // The slot waits for this panel to close; a panel that takes another's place starts from the
  // width that one had when it left.
  const register = presence?.register;
  const lastWidth = presence?.lastWidth;
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const own = register?.();
    registration.current = own;
    return () => {
      own?.();
      if (lastWidth && panel) {
        lastWidth.current = movesRef.current ? panel.getBoundingClientRect().width : undefined;
      }
    };
  }, [lastWidth, register]);
  useLayoutEffect(
    () => () => {
      motionRef.current?.cancel();
      motionRef.current = undefined;
      phaseSeen.current = 'shown';
    },
    []
  );

  // Without the splitter (full width, folded, or no box of its own) a drag on it ends.
  useLayoutEffect(() => {
    if (!resizable) {
      dropDrag(dragRef);
      setPreviewWidth(undefined);
      return undefined;
    }
    const parent = layoutParentOf(panelRef.current);
    if (!parent) return undefined;
    const measure = () => {
      const style = getComputedStyle(parent);
      const padding =
        (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0);
      // Room beyond the widest panel and the content beside it changes nothing, so a row that
      // grows or shrinks around a wide-enough panel (another panel moving) does not render it.
      const usable = Math.max(0, parent.clientWidth - padding);
      setAvailableWidth(Math.min(usable, maxPanelWidth + minContentWidth));
      if (dragRef.current) setFullRowWidth(measureFullRowWidth(parent));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    return () => observer.disconnect();
  }, [resizable, maxPanelWidth, minContentWidth]);
  useLayoutEffect(() => () => dropDrag(dragRef), []);

  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary || dragRef.current || phase === 'exit') return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    // Caught mid-motion, the drag starts from where the panel is on screen.
    const panel = panelRef.current;
    const parent = layoutParentOf(panel);
    if (expand && parent) setFullRowWidth(measureFullRowWidth(parent));
    // Never past its widest, as a swap from a wider panel can be, or a release with no move fills.
    const startWidth =
      panel && motionRef.current?.playState === 'running'
        ? Math.min(panel.getBoundingClientRect().width, maxWidth)
        : width;
    motionRef.current?.cancel();
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth,
      width: startWidth,
      direction: resizeDirection(),
      unblock: blockSelection(() => {
        dragRef.current = undefined;
        setPreviewWidth(undefined);
      }),
    };
  };
  const moveResize = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const requestedWidth = drag.startWidth + (event.clientX - drag.startX) * drag.direction;
    // A panel that can close or expand keeps how far past its narrowest or widest the pointer
    // went; others stop at their smallest and widest.
    if (onCollapse || expand) {
      const widest = expand ? requestedWidth : Math.min(requestedWidth, maxWidth);
      const narrowest = onCollapse ? Math.min(0, minWidth - COLLAPSE_PAST) : minWidth;
      drag.width = Math.max(narrowest, widest);
    } else drag.width = clamp(requestedWidth, maxWidth, minWidth);
    setPreviewWidth(drag.width);
  };
  const finishResize = (event: React.PointerEvent<HTMLDivElement>, commit: boolean) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = undefined;
    drag.unblock();
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (commit && onCollapse && collapseOnRelease && minWidth - drag.width >= COLLAPSE_PAST) {
      // Hold at minWidth while the owner closes the panel so animatePanel glides smoothly to 0.
      onCollapse();
      return;
    }
    setPreviewWidth(undefined);
    // Only a release the panel showed it would fill does, and only from past the threshold still.
    if (commit && expand && expandOnRelease && drag.width > maxWidth + EXPAND_PAST) {
      // The stored width stays, for the panel to come back to it beside the content.
      expand();
      return;
    }
    releasedAt.current = clamp(drag.width, maxWidth, minWidth);
    if (commit) setPreferredWidth(Math.round(clamp(drag.width, maxWidth, minWidth)));
  };
  const resizeWithKeyboard = (event: React.KeyboardEvent<HTMLDivElement>) => {
    let next: number;
    switch (event.key) {
      case 'ArrowLeft':
        next = width - 20 * resizeDirection();
        break;
      case 'ArrowRight':
        next = width + 20 * resizeDirection();
        break;
      case 'Home':
        next = MIN_WIDTH;
        break;
      case 'End':
        next = maxWidth;
        break;
      case 'Enter':
        next = defaultWidth;
        break;
      default:
        return;
    }
    event.preventDefault();
    setPreferredWidth(Math.round(clamp(next, maxWidth)));
  };

  let contentStyle: CSSProperties = { display: 'contents' };
  if (!passthrough) {
    const own = full ? (strip ? `calc(100% - ${strip}px)` : '100%') : `${contentWidth - strip}px`;
    contentStyle = { ['--mr-panel-content-width' as string]: own };
  }
  let panelStyle: CSSProperties | undefined;
  if (passthrough) panelStyle = { display: 'contents' };
  else if (full) panelStyle = { width: '100%' };
  else if (!folded) {
    if (expandCharging) {
      panelStyle = {
        width,
        '--mr-expand-progress': String(expandProgress),
        '--mr-expand-pull': `${expandPull}px`,
        ...(fullRowWidth > 0 ? { '--mr-expand-target-width': `${fullRowWidth}px` } : {}),
      } as CSSProperties;
    } else if (collapseCharging) {
      panelStyle = {
        width,
        '--mr-collapse-progress': String(collapseProgress),
        '--mr-collapse-pull': `${collapsePull}px`,
      } as CSSProperties;
    } else {
      panelStyle = { width };
    }
  }

  return (
    <div
      ref={panelRef}
      className={css.Panel}
      style={panelStyle}
      data-testid={testId}
      data-side={side}
      data-folded={folded || undefined}
      data-filled={full || undefined}
      data-dragging={dragging || undefined}
      data-collapse-charging={collapseCharging || undefined}
      data-collapse-preview={collapseOnRelease || undefined}
      data-expand-charging={expandCharging || undefined}
      data-expand-highlight={expandHighlight || undefined}
      data-expand-preview={expandOnRelease || undefined}
      data-just-filled={justFilled || undefined}
      onKeyDown={onKeyDown}
      onFocus={onFocus}
      onBlur={onBlur}
    >
      {/* Folded, the edge tab shows and the content stays mounted out of sight beside it (a call
          or a computer keeps its connection). */}
      <div style={contentStyle}>
        {frame && <PanelFrameStrip frame={frame} openStrip={openStrip} />}
        {children}
      </div>
      {/* After the content, before the splitter. */}
      {overlay && <div style={{ ...contentStyle, display: 'contents' }}>{overlay}</div>}
      {/* A focusable separator implements the adjustable splitter pattern. */}
      {/* eslint-disable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex */}
      {resizable && (
        <div
          className={css.Handle}
          role="separator"
          aria-label={resizeLabel}
          aria-orientation="vertical"
          aria-valuemin={minWidth}
          aria-valuemax={maxWidth}
          aria-valuenow={Math.round(width)}
          aria-valuetext={
            (collapseOnRelease && collapseLabel) || (expandOnRelease && expandText) || undefined
          }
          tabIndex={0}
          onPointerDown={startResize}
          onPointerMove={moveResize}
          onPointerUp={(event) => finishResize(event, true)}
          onPointerCancel={(event) => finishResize(event, false)}
          onLostPointerCapture={(event) => finishResize(event, false)}
          onKeyDown={resizeWithKeyboard}
        >
          <span data-panel-handle-pill="" aria-hidden="true" />
        </div>
      )}
      {/* eslint-enable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex */}
      {collapseOnRelease && (
        <div data-panel-collapse-overlay="" aria-hidden="true">
          {collapseLabel && <span data-panel-collapse-badge="">{collapseLabel}</span>}
        </div>
      )}
      {expandOnRelease && (
        <div data-panel-expand-ghost="" aria-hidden="true">
          {expandText && <span data-panel-expand-ghost-badge="">{expandText}</span>}
        </div>
      )}
    </div>
  );
}
