import {
  useLayoutEffect,
  useRef,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
} from 'react';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import { Box, Chip, Icon, Icons, Spinner, Text, color, config, toRem, type IconSrc } from 'folds';
import { getEventElementById } from '../event-store/timeline/timelineScrollUtils';
import * as css from './RoomTimeline.css';
import * as overlay from '../ui/styles/RoomOverlay.css';
import { ThreadStreamingDot } from '../threads/ThreadStreamingDot';
import type { ThreadReplyAboveStatus } from './useThreadReplyAbove';

/**
 * What the room timeline lays over and around its rows: the floating pills, the slot of the
 * thread filter bar, the expand-all toggle, a thread's loading lines, and the boxes' insets.
 */

/**
 * The room timeline's rows begin below the floating header and, where it shows, the thread filter
 * bar: the overview inset is the bar's height with its margins. The inset joins the band the
 * header covers, so a row scrolled into it counts as out of sight. Without the bar (the Full
 * view) it is a gap twice the Compact cards' one, so that a short room overflows by more than a
 * small wheel turn and loads its older rows only when the reader reaches its top
 * (live/room-load-older-keeps-reader).
 */
const ROOM_GAP_BELOW_HEADER = config.space.S400;
const roomViewStyle = {
  minHeight: 0,
  position: 'relative',
  '--room-overview-height': ROOM_GAP_BELOW_HEADER,
} as CSSProperties;
export const roomViewStyleUnder = (barHeight: number | null): CSSProperties =>
  barHeight === null
    ? roomViewStyle
    : ({ ...roomViewStyle, '--room-overview-height': `${barHeight}px` } as CSSProperties);
export const threadViewStyle: CSSProperties = { minHeight: 0, position: 'relative' };

/** A pagination sentinel at the top of the virtual list, where its first row is, taking no place. */
export const listTopSentinelStyle: CSSProperties = {
  position: 'absolute',
  insetBlockStart: 0,
  insetInline: 0,
  height: 1,
  pointerEvents: 'none',
};

/** As tall as the footer inset: a growing composer moves the newest row up with it. */
export const footerProbeStyle: CSSProperties = {
  position: 'absolute',
  insetInlineStart: 0,
  bottom: 0,
  width: 0,
  height: overlay.footerInset,
  visibility: 'hidden',
  pointerEvents: 'none',
};

/** A pill over the timeline that takes the reader somewhere or settles the unread state. */
export function FloatingAction({
  icon,
  label,
  onSelect,
  primary = false,
}: {
  icon: IconSrc;
  label: string;
  onSelect: () => void;
  primary?: boolean;
}) {
  return (
    <Chip
      className={css.FloatingAction}
      onClick={onSelect}
      variant={primary ? 'Primary' : 'SurfaceVariant'}
      outlined
      radii="Pill"
      before={<Icon src={icon} size="50" />}
    >
      <Text size="L400" style={{ textWrap: 'balance' }}>
        {label}
      </Text>
    </Chip>
  );
}

/**
 * Jump to Latest, above the composer, while the reader is away from the rows' latest end; its
 * arrow points there: down, or `up` when the newest row is the first.
 */
export function JumpToLatestAction({
  onSelect,
  up = false,
  replyAbove,
  showLatest = true,
}: {
  onSelect: () => void;
  up?: boolean;
  replyAbove?: ReactNode;
  showLatest?: boolean;
}) {
  const { t } = useTranslation();
  const label = t('mindroomUi.threads.mindroomRoomTimeline.jumpToLatest');
  return (
    <div
      data-jump-to-latest={showLatest ? '' : undefined}
      className={classNames(
        css.TimelineFloat({ position: 'Bottom' }),
        replyAbove ? css.ReplyAboveFloat : css.JumpToLatestFloat
      )}
    >
      {replyAbove}
      {showLatest && (
        <Chip
          className={classNames(css.FloatingAction, css.JumpToLatestButton)}
          onClick={onSelect}
          variant="SurfaceVariant"
          outlined
          radii="Pill"
          title={label}
          before={<Icon src={up ? Icons.ArrowTop : Icons.ArrowBottom} size="50" />}
        >
          <Text as="span" size="L400" className={css.JumpToLatestLabel}>
            {label}
          </Text>
        </Chip>
      )}
    </div>
  );
}

/** Transfer focus from the fallback after View lands, unless the reader moved focus again. */
export const focusReplyAboveTarget = (scroll: HTMLElement | null, replyId: string): void => {
  if (!scroll || scroll.ownerDocument.activeElement !== scroll) return;
  const reply = getEventElementById(scroll, replyId);
  if (!reply) return;
  if (!reply.hasAttribute('tabindex') && reply.tabIndex < 0) reply.tabIndex = -1;
  reply.focus({ preventScroll: true });
};

export function ReplyAboveAction({
  kind,
  agent,
  focusFallback,
  onView,
  onDismiss,
}: {
  kind: ThreadReplyAboveStatus;
  agent: string;
  focusFallback: HTMLElement | null;
  onView: () => void;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  const activate = (event: MouseEvent<HTMLButtonElement>, action: () => void) => {
    if (event.currentTarget === event.currentTarget.ownerDocument.activeElement) {
      focusFallback?.focus({ preventScroll: true });
    }
    action();
  };
  const active = kind === 'streaming';
  const label = t(`mindroomUi.threads.mindroomRoomTimeline.replyAbove.${kind}`, { agent });
  return (
    <div className={css.ReplyAboveActions}>
      <Chip
        className={css.FloatingAction}
        onClick={(event) => activate(event, onView)}
        aria-label={label}
        variant={active ? 'SurfaceVariant' : 'Primary'}
        outlined={active}
        radii="Pill"
        before={
          active ? (
            <ThreadStreamingDot aria-hidden />
          ) : (
            <Icon src={kind === 'finished' ? Icons.Check : Icons.Warning} size="50" aria-hidden />
          )
        }
        after={<Icon src={Icons.ArrowTop} size="50" aria-hidden />}
      >
        <Text as="span" size="L400" style={{ overflowWrap: 'anywhere', textWrap: 'balance' }}>
          {label}
        </Text>
      </Chip>
      {!active && (
        <Chip
          className={css.FloatingAction}
          onClick={(event) => activate(event, onDismiss)}
          variant="Primary"
          radii="Pill"
          aria-label={t('mindroomUi.threads.mindroomRoomTimeline.replyAbove.dismiss')}
        >
          <Icon src={Icons.Cross} size="50" aria-hidden />
        </Chip>
      )}
    </div>
  );
}

/**
 * Holds the thread filter bar where it floats, under the room header, and reports the height it
 * takes there (margins included) whenever that changes.
 */
export function FilterBarSlot({
  onHeight,
  children,
}: {
  onHeight: (height: number) => void;
  children: ReactNode;
}) {
  const slotRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const slot = slotRef.current;
    if (!slot) return undefined;
    let lastHeight: number | undefined;
    // A slot that has no layout (hidden, or a test document) leaves the inset at its gap.
    const report = () => {
      const next = slot.offsetHeight;
      if (next > 0 && next !== lastHeight) {
        lastHeight = next;
        onHeight(next);
      }
    };
    report();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(report);
    observer?.observe(slot);
    return () => observer?.disconnect();
  }, [onHeight]);
  return (
    <div ref={slotRef} className={overlay.Overview}>
      {children}
    </div>
  );
}

/** "[+all]" and "[-all]": a small bracketed toggle that unfolds or folds every long message. */
const expandAllToggleStyle: CSSProperties = {
  all: 'unset',
  // Holds the layer that paints the pill behind the text (css.ExpandAllToggle).
  position: 'relative',
  isolation: 'isolate',
  cursor: 'pointer',
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  fontSize: toRem(12),
  // 16 px of text in a 1 px rim: 18 px tall, as thread-light.png shows it.
  lineHeight: toRem(16),
  padding: `0 ${config.space.S200}`,
  border: '1px solid transparent',
  color: color.Primary.Main,
};

type ExpandAllProps = {
  /** Every long message is unfolded now. */
  expanded: boolean;
  onToggle: (evt: MouseEvent<HTMLButtonElement>) => void;
};

function ExpandAllButton({ expanded, onToggle }: ExpandAllProps) {
  const { t } = useTranslation();
  // The token reads as code; its name says what it does.
  const label = expanded
    ? t('mindroomUi.threads.mindroomRoomTimeline.collapseAllLong')
    : t('mindroomUi.threads.mindroomRoomTimeline.expandAllLong');
  const token = expanded
    ? t('mindroomUi.threads.message-rendering.useTimelineMessageExpansion.all')
    : t('mindroomUi.threads.message-rendering.useTimelineMessageExpansion.all2');
  // The name holds the word on the button, so speech control finds the button by it; a language
  // whose label does not use that word hears the token after the label.
  const word = token.replace(/[^\p{L}\p{N}]/gu, '').toLocaleLowerCase();
  const name = label.toLocaleLowerCase().includes(word) ? label : `${label} ${token}`;
  return (
    // A token such as [+all], not a sentence: it keeps its order in a right-to-left interface.
    <button
      type="button"
      className={css.ExpandAllToggle}
      style={expandAllToggleStyle}
      onClick={onToggle}
      aria-label={name}
      title={label}
      dir="ltr"
    >
      {token}
    </button>
  );
}

/**
 * The toggle takes a line of its own above the room's rows (a thread has none) and scrolls away
 * with them, so it never covers one. It sits at the line's end; `atStart` moves it to the line's
 * start, in the column a phone's unread pills keep clear (`EXPAND_ALL_START_COLUMN`), without
 * changing the line's height.
 */
export function ExpandAllLine({
  atStart = false,
  ...props
}: ExpandAllProps & { atStart?: boolean }) {
  return (
    <div
      style={{
        display: 'flex',
        justifyContent: atStart ? 'flex-start' : 'flex-end',
        paddingBlockStart: config.space.S100,
        // At the start, in line with the avatars of the rows below.
        paddingInlineStart: atStart ? config.space.S400 : config.space.S700,
        paddingInlineEnd: config.space.S700,
      }}
    >
      {/* The hover toolbar of the row below keeps clear of it (hoverToolbarPlacement). */}
      <div data-timeline-overlay="" style={{ display: 'flex' }}>
        <ExpandAllButton {...props} />
      </div>
    </div>
  );
}

/**
 * How far from the timeline's start edge "[+all]" reaches when it sits at its line's start: the
 * line's inset, the toggle (62 px for "[+all]", a little more in scripts with wider letters), and
 * a gap before the unread pills.
 */
export const EXPAND_ALL_START_COLUMN = `calc(${config.space.S400} + ${toRem(68)} + ${
  config.space.S200
})`;

/** The Load Older Messages chip, rendered as a leading virtual item inside the thread list. */
export function ThreadLoadOlderLine({
  paginatingBack,
  onLoadOlder,
}: {
  paginatingBack: boolean;
  onLoadOlder: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Box justifyContent="Center" style={{ padding: config.space.S200 }}>
      <Chip
        variant="SurfaceVariant"
        radii="Pill"
        outlined
        before={
          paginatingBack ? (
            <Spinner size="50" variant="Secondary" />
          ) : (
            <Icon size="50" src={Icons.ArrowTop} />
          )
        }
        onClick={onLoadOlder}
      >
        <Text size="L400">
          {paginatingBack
            ? t('mindroomUi.threads.mindroomRoomTimeline.loading')
            : t('mindroomUi.threads.mindroomRoomTimeline.loadOlderMessages')}
        </Text>
      </Chip>
    </Box>
  );
}

/** What a thread shows before rows exist: a failure or an initial spinner. */
export function ThreadLoadingLines({
  loadError,
  loading,
}: {
  loadError: boolean;
  loading: boolean;
}) {
  const { t } = useTranslation();
  return (
    <>
      {loadError && (
        <Box justifyContent="Center" style={{ padding: config.space.S400 }}>
          <Text size="T300" priority="300">
            {t('mindroomUi.threads.mindroomRoomTimeline.failedToLoadThisThread')}
          </Text>
        </Box>
      )}
      {loading && (
        <Box justifyContent="Center" style={{ padding: config.space.S400 }}>
          <Spinner size="300" variant="Secondary" />
        </Box>
      )}
    </>
  );
}
