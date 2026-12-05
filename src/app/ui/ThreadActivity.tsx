import {
  createContext,
  use,
  useId,
  useLayoutEffect,
  useRef,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
  type Ref,
} from 'react';
import classNames from 'classnames';
import { Icon, Icons, IconSrc, Spinner } from 'folds';
import * as css from './ThreadActivity.css';
import { IsolatedText, ownDirectionLine } from './directional';
import {
  DISCLOSURE_REVEAL_TOP_MARGIN_PX,
  STICKY_ACTIVITY_HEADER_ATTRIBUTE,
  findScrollContainer,
  useRevealOnOpen,
} from './disclosureReveal';
import { usePersistedDisclosure } from './manualExpansionState';
import {
  glassDenseOverBackdrop,
  glassFloating,
  glassOutline,
  glassSurface,
} from './styles/Glass.css';

// Room rows use the measured filter slot; open threads and rooms without filters need no override.
export const ThreadActivityFilterBarHeightContext = createContext<number | null>(null);

export type ActivityTone = keyof typeof css.Icon;

/** Small rounded tile for an activity line or a panel row. */
export function ActivityIcon({
  src,
  tone = 'neutral',
  pending = false,
}: {
  src: IconSrc;
  tone?: ActivityTone;
  pending?: boolean;
}) {
  return (
    <span className={css.Icon[tone]} aria-hidden>
      {pending ? <Spinner size="50" variant="Secondary" /> : <Icon size="50" src={src} />}
    </span>
  );
}

/**
 * What an agent did, as one quiet line in the message: icon, bold title, muted detail.
 * The line toggles a panel with the details.
 */
export function ThreadActivity({
  rootRef,
  icon,
  title,
  detail,
  aside,
  preview,
  disclosureKey,
  children,
}: {
  rootRef?: Ref<HTMLDivElement>;
  icon: ReactNode;
  title: string;
  detail?: string;
  // Shown at the end of the line, after the detail, which gives way first.
  aside?: ReactNode;
  // Shown under the line whether or not the panel is open.
  preview?: ReactNode;
  disclosureKey?: string | readonly string[];
  children?: ReactNode;
}) {
  const [expanded, setExpanded] = usePersistedDisclosure(disclosureKey, false);
  // Only expanded buttons subscribe, so changes don't reach styles on the other rows.
  const filterBarHeight = expanded ? use(ThreadActivityFilterBarHeightContext) : null;
  const panelId = useId();
  const toggleRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const pendingAnchor = useRef<{ scroller: HTMLElement; targetTop: number } | null>(null);
  const armReveal = useRevealOnOpen(expanded, toggleRef, panelRef);

  useLayoutEffect(() => {
    if (expanded) return;
    const anchor = pendingAnchor.current;
    pendingAnchor.current = null;
    const toggle = toggleRef.current;
    if (!anchor || !toggle) return;
    // Resolve collapsed layout (and its possible scroll clamp) before reading scrollTop.
    const delta = toggle.getBoundingClientRect().top - anchor.targetTop;
    anchor.scroller.scrollTop = Math.max(0, anchor.scroller.scrollTop + delta);
  }, [expanded]);

  return (
    // Keeps the interface's direction in a message that reads the other way (index.css).
    <div
      ref={rootRef}
      className={css.Activity}
      data-message-disclosure=""
      data-find-ignore="true"
      onFocus={({ currentTarget, target }) => {
        const toggle = toggleRef.current;
        if (
          !expanded ||
          !toggle ||
          toggle.contains(target) ||
          !currentTarget.contains(target) ||
          !target.matches(':focus-visible')
        )
          return;
        // Native focus scrolling clears the timeline chrome, not this local sticky header.
        const header = toggle.getBoundingClientRect();
        const focused = target.getBoundingClientRect();
        const overlap = header.bottom - focused.top;
        if (
          overlap <= 0 ||
          focused.bottom <= header.top ||
          focused.right <= header.left ||
          focused.left >= header.right
        )
          return;
        const scroller = findScrollContainer(toggle);
        if (scroller) {
          scroller.scrollTop = Math.max(
            0,
            scroller.scrollTop - overlap - DISCLOSURE_REVEAL_TOP_MARGIN_PX
          );
        }
      }}
    >
      <button
        ref={toggleRef}
        type="button"
        className={classNames(
          css.Line,
          expanded && [
            glassSurface({ level: 'control', variant: 'SurfaceVariant' }),
            glassFloating,
            glassOutline,
            glassDenseOverBackdrop,
          ]
        )}
        style={
          expanded
            ? ({
                // Glass hover and press scaling would move the icon and title.
                scale: 'none',
                '--thread-activity-filter-bar-height':
                  filterBarHeight === null ? undefined : `${filterBarHeight}px`,
              } as CSSProperties)
            : undefined
        }
        aria-expanded={expanded}
        aria-controls={panelId}
        {...{ [STICKY_ACTIVITY_HEADER_ATTRIBUTE]: expanded ? '' : undefined }}
        onClick={(event?: MouseEvent<HTMLButtonElement>) => {
          if (!expanded) {
            armReveal();
          } else if (event) {
            const toggle = event.currentTarget;
            const targetTop = toggle.getBoundingClientRect().top;
            const groupTop = toggle.parentElement?.getBoundingClientRect().top;
            if (groupTop !== undefined && targetTop - groupTop > 1) {
              const scroller = findScrollContainer(toggle);
              if (scroller) pendingAnchor.current = { scroller, targetTop };
            }
          }
          setExpanded((value) => !value);
        }}
      >
        {icon}
        <span className={css.Title}>
          <IsolatedText text={title} />
        </span>
        {detail && (
          <span className={css.Detail} {...ownDirectionLine}>
            {detail}
          </span>
        )}
        {aside}
        <Icon size="50" className={css.Chevron} src={Icons.ChevronRight} aria-hidden />
      </button>
      {preview}
      {expanded && (
        <div ref={panelRef} id={panelId} className={css.Panel}>
          {children}
        </div>
      )}
    </div>
  );
}

/**
 * A tool result shown on one line; selecting it shows the whole text. It reads in its own
 * direction, so `8 results` keeps its order in a right-to-left interface.
 */
export function ActivityResult({ text, disclosureKey }: { text: string; disclosureKey?: string }) {
  const [full, setFull] = usePersistedDisclosure(disclosureKey, false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const armReveal = useRevealOnOpen(full, buttonRef, buttonRef);
  return (
    <button
      ref={buttonRef}
      type="button"
      className={css.Result}
      aria-expanded={full}
      onClick={() => {
        if (!full) armReveal();
        setFull((value) => !value);
      }}
      {...ownDirectionLine}
    >
      {text}
    </button>
  );
}
