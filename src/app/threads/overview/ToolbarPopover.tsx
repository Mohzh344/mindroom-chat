import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import classNames from 'classnames';
import { Surface } from '../../ui/glass/GlassPrimitives';
import * as css from './RoomThreadOverview.css';
import { TriggerActive } from './ThreadFilterDropdown.css';
import { useKeepInsideToolbar } from './useKeepInsideToolbar';

/** A non-modal toolbar panel owns focus while open, without trapping Tab. */
export function ToolbarPopover({
  name,
  label,
  buttonLabel,
  trigger,
  trailingAction,
  shrinkSplit,
  buttonData,
  active,
  className,
  onOpenChange,
  focusSeq,
  children,
}: {
  name: string;
  label: string;
  /** Pass null to name the button from its contents instead of the dialog label. */
  buttonLabel?: string | null;
  trigger: ReactNode;
  /** The split action can close the panel and restore focus before it unmounts. */
  trailingAction?: ((close: () => void) => ReactNode) | undefined;
  shrinkSplit?: boolean;
  buttonData?: Record<`data-${string}`, string>;
  active?: boolean;
  className?: string;
  onOpenChange?: ((open: boolean) => void) | undefined;
  focusSeq?: number | undefined;
  children: (close: () => void, getTrigger: () => HTMLButtonElement | null) => ReactNode;
}) {
  const [open, setLocalOpen] = useState(false);
  const setOpen = (next: boolean) => {
    setLocalOpen(next);
    onOpenChange?.(next);
  };
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  useKeepInsideToolbar(panel, open);
  useLayoutEffect(() => {
    if (open)
      (panel.current?.querySelector<HTMLElement>('[data-initial-focus]') ?? panel.current)?.focus({
        preventScroll: true,
      });
  }, [open, focusSeq]);
  const close = () => {
    button.current?.focus({ preventScroll: true });
    setOpen(false);
  };

  return (
    <div
      className={classNames(
        css.FilterContainer,
        trailingAction && css.SplitFilterContainer,
        trailingAction && shrinkSplit && css.SplitFilterShrink
      )}
      onBlur={(event) => {
        if (open && !event.currentTarget.contains(event.relatedTarget)) {
          // Preserve normal Tab/click-out navigation; Safari may drop focus to nothing.
          if (!event.relatedTarget) close();
          else setOpen(false);
        }
      }}
      onKeyDown={(event) => {
        if (!open || event.key !== 'Escape') return;
        if (document.activeElement !== button.current) event.preventDefault();
        event.stopPropagation();
        close();
      }}
    >
      <button
        ref={button}
        type="button"
        className={
          trailingAction
            ? css.SplitFilterButton
            : classNames(css.FilterButton, active && TriggerActive)
        }
        {...buttonData}
        {...{ [`data-${name}-button`]: 'true' }}
        aria-label={buttonLabel === undefined ? label : (buttonLabel ?? undefined)}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-haspopup="dialog"
        onMouseDown={(event) => {
          if (open) event.preventDefault();
        }}
        onClick={open ? close : () => setOpen(true)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' && !open) {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        {trigger}
      </button>
      {trailingAction?.(close)}
      {open && (
        <Surface
          ref={panel}
          id={id}
          tabIndex={-1}
          level="overlay"
          variant="SurfaceVariant"
          className={classNames(css.FilterDropdown, css.BoundedPopover, className)}
          role="dialog"
          aria-label={label}
          data-owns-focus=""
          data-toolbar-popover=""
          {...{ [`data-${name}-popover`]: 'true' }}
        >
          {children(close, () => button.current)}
        </Surface>
      )}
    </div>
  );
}
