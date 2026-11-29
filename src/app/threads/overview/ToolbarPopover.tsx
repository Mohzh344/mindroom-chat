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
  buttonData,
  active,
  className,
  open: controlledOpen,
  onOpenChange,
  focusSeq,
  children,
}: {
  name: string;
  label: string;
  /** Pass null to name the button from its contents instead of the dialog label. */
  buttonLabel?: string | null;
  trigger: ReactNode;
  buttonData?: Record<`data-${string}`, string>;
  active?: boolean;
  className?: string;
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  focusSeq?: number | undefined;
  children: (close: () => void) => ReactNode;
}) {
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setInternalOpen(next);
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
      className={css.FilterContainer}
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
        className={classNames(css.FilterButton, active && TriggerActive)}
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
          {...{ [`data-${name}-popover`]: 'true' }}
        >
          {children(close)}
        </Surface>
      )}
    </div>
  );
}
