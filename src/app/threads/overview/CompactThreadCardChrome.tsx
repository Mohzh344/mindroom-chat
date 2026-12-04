import {
  Component,
  createRef,
  useCallback,
  useRef,
  type ComponentPropsWithoutRef,
  type MouseEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import { Box, Icon, IconButton, Icons, Text } from 'folds';
import {
  matchesTriState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { IconTooltip } from '../../ui/IconTooltip';
import { useCompactCardSwipeList } from './CompactCardSwipe';
import { SwipeList } from './CompactCardSwipe.css';
import {
  focusCardBeside,
  handleCardArrowKey,
  isKeyboardFocus,
  navigationIn,
} from './compactCardKeys';
import * as css from './CompactRoomView.css';
import { CompactStaleThreadsDivider, type StaleCleanupAction } from './CompactStaleThreadsDivider';
import { CompactTimeBandDivider } from './CompactTimeBandDivider';
import type { CompactBlockGroup } from './compactBlockGroups';
import { CompactSectionHeader } from './CompactSectionHeader';
import type { CompactThreadSection, CompactThreadSectionId } from './compactThreadSections';
import type { WorkflowBucketMotion } from './WorkflowBucketChrome';
import type { CompactBlockRow } from './useCompactBlocks';

class CompactHeightGuard extends Component<{
  scrollRef: RefObject<HTMLDivElement | null>;
  liveIds: readonly string[];
}> {
  private readonly strutRef = createRef<HTMLDivElement>();

  override getSnapshotBeforeUpdate(prev: CompactHeightGuard['props']): HTMLDivElement | null {
    const { liveIds, scrollRef } = this.props;
    const [view, strut] = [scrollRef.current, this.strutRef.current];
    if (!view || !strut || prev.liveIds === liveIds) return null;
    const next = new Set(liveIds);
    if (
      !prev.liveIds.some((id) => !next.has(id)) &&
      !strut.parentElement?.querySelector('[data-compact-spacer]')
    ) {
      return null;
    }
    const scrollTop = view.scrollTop;
    if (!scrollTop) return null;

    // WebKit can clamp scrollTop between React deleting rows and inserting replacements.
    // An absolute sibling keeps the extent without changing styles on the anchor's ancestors.
    const scrollOrigin = view.getBoundingClientRect().top + view.clientTop - scrollTop;
    const height = view.scrollHeight - (strut.getBoundingClientRect().top - scrollOrigin);
    if (height <= 0) return null;
    strut.style.height = `${height}px`;
    void view.scrollHeight; // Lay out the strut before React starts removing rows.
    return strut;
  }
  override componentDidUpdate(_prev: unknown, _state: unknown, strut: HTMLDivElement | null) {
    // Keep the node mounted: detaching it can clamp against WebKit's stale layout.
    if (strut) strut.style.height = '';
  }
  override render = () => <div ref={this.strutRef} className={css.ScrollExtentStrut} aria-hidden />;
}

export type CompactCardListProps = ComponentPropsWithoutRef<'div'> & {
  ref?: Ref<HTMLDivElement>;
  scrollRef: RefObject<HTMLDivElement | null>;
  liveIds: readonly string[];
};

/** Shared vertical list container for compact thread cards and flat section headers. */
export function CompactCardList(props: CompactCardListProps) {
  const { ref, className, scrollRef, liveIds, children, ...rest } = props;
  const listRef = useRef<HTMLDivElement>(null);
  useCompactCardSwipeList(listRef);
  const setRef = useCallback(
    (node: HTMLDivElement | null) => {
      listRef.current = node;
      if (typeof ref === 'function') ref(node);
      else if (ref) (ref as { current: HTMLDivElement | null }).current = node;
    },
    [ref]
  );
  return (
    <Box
      ref={setRef}
      className={classNames(SwipeList, css.Cards, className)}
      data-allow-body-swipe=""
      direction="Column"
      gap="100"
      shrink="No"
      onKeyDown={handleCardArrowKey}
      {...rest}
    >
      <CompactHeightGuard scrollRef={scrollRef} liveIds={liveIds} />
      {children}
    </Box>
  );
}

export function PinFailedAlert() {
  const { t } = useTranslation();
  return (
    <Text role="alert" size="T200">
      {t('thread.pinFailed')}
    </Text>
  );
}

function CompactBlockSpacer(props: {
  row: Exclude<CompactBlockRow, string>;
  scrollRef: RefObject<HTMLElement | null>;
}) {
  const { row, scrollRef } = props;
  const { t } = useTranslation();
  return (
    <button
      type="button"
      aria-label={t('threadNav.moreThreads', { count: row.ids.length })}
      data-compact-spacer={row.key}
      className={css.Spacer}
      style={{ height: row.height }}
      onClick={() => navigationIn(scrollRef.current)?.focus(row.ids[0])}
      onFocus={({ currentTarget: spacer, relatedTarget: from }) => {
        const below =
          from && spacer.compareDocumentPosition(from) & Node.DOCUMENT_POSITION_FOLLOWING;
        if (isKeyboardFocus(spacer))
          navigationIn(scrollRef.current)?.focus(
            row.ids.at(below ? -1 : 0),
            below ? 'last' : undefined
          );
      }}
    />
  );
}

export const renderCompactBlockRow = (
  row: CompactBlockRow,
  scrollRef: RefObject<HTMLElement | null>,
  renderCard: (id: string) => ReactNode
): ReactNode =>
  typeof row === 'string' ? (
    renderCard(row)
  ) : (
    <CompactBlockSpacer key={`spacer:${row.key}`} row={row} scrollRef={scrollRef} />
  );

export const renderCompactSections = (p: {
  groupDescriptors: readonly CompactBlockGroup[];
  quietStaleAction?: StaleCleanupAction;
  rows: readonly (readonly CompactBlockRow[])[];
  folded: readonly CompactThreadSectionId[];
  fixedDone: boolean;
  emptyNeedsYouLabel?: string;
  onToggle: (id: CompactThreadSectionId) => void;
  scrollRef: RefObject<HTMLElement | null>;
  renderCard: (id: string) => ReactNode;
  getCount?: (section: CompactThreadSection) => number;
  motionKey?: (id: CompactThreadSectionId) => string;
  bucketMotion?: WorkflowBucketMotion;
}): ReactNode[] =>
  p.rows.flatMap((groupRows, index) => {
    const group = p.groupDescriptors[index];
    const cards = groupRows.map((row) => renderCompactBlockRow(row, p.scrollRef, p.renderCard));
    if (group?.pinned) return <PinnedThreadsSection key={group.key}>{cards}</PinnedThreadsSection>;
    const section = group?.section;
    const count = section ? (p.getCount?.(section) ?? section.rootIds.length) : 0;
    const emptyNeedsYou = section?.id === 'needsYou' && section.rootIds.length === 0 && count === 0;
    const header = section && (
      <CompactSectionHeader
        key={`section:${section.id}`}
        id={section.id}
        count={count}
        closed={p.folded.includes(section.id)}
        onToggle={
          emptyNeedsYou || (p.fixedDone && section.id === 'done')
            ? undefined
            : () => p.onToggle(section.id)
        }
        emptyLabel={emptyNeedsYou ? p.emptyNeedsYouLabel : undefined}
        motionRow={p.motionKey?.(section.id)}
        motion={p.bucketMotion}
        staleAction={p.quietStaleAction}
      />
    );
    return [
      ...(header ? [header] : []),
      ...(group?.band ? [<CompactTimeBandDivider key={group.key} band={group.band} />] : []),
      ...(group?.staleDivider
        ? [<CompactStaleThreadsDivider key={group.key} {...group.staleDivider} />]
        : []),
      ...cards,
    ];
  });

export type CompactCardActionsProps = {
  pinned: boolean;
  ignored?: boolean | undefined;
  showResolveAction: boolean;
  showPinAction: boolean;
  actionsDisabled?: boolean;
  menuOpen?: boolean;
  onResolve?: () => void;
  onPin?: () => void;
  onIgnore?: (() => void) | undefined;
  onOpenMenu?: (event: MouseEvent<HTMLButtonElement>) => void;
};

/** Hover quick actions and Thread options button on a compact thread card. */
export function CompactCardActions({
  pinned,
  ignored,
  showResolveAction,
  showPinAction,
  actionsDisabled = false,
  menuOpen = false,
  onResolve,
  onPin,
  onIgnore,
  onOpenMenu,
}: CompactCardActionsProps) {
  const { t } = useTranslation();
  const resolveLabel = t('thread.resolve');
  const pinLabel = t(pinned ? 'threadNav.unpin' : 'threadNav.pin');
  const ignoreLabel = t(ignored ? 'threadActions.unignore' : 'threadActions.ignore');
  const moreLabel = t('threadActions.more');
  return (
    <div className={css.CardAction}>
      {showResolveAction && (
        <IconTooltip label={resolveLabel} position="Top">
          {(triggerRef) => (
            <IconButton
              ref={triggerRef}
              className={css.CardQuickAction}
              type="button"
              size="300"
              variant="Secondary"
              fill="None"
              radii="300"
              aria-label={resolveLabel}
              disabled={actionsDisabled}
              onClick={onResolve}
              data-compact-thread-resolve="true"
            >
              <Icon size="100" src={Icons.Check} />
            </IconButton>
          )}
        </IconTooltip>
      )}
      {showPinAction && (
        <IconTooltip label={pinLabel} position="Top">
          {(triggerRef) => (
            <IconButton
              ref={triggerRef}
              className={css.CardQuickAction}
              type="button"
              size="300"
              variant="Secondary"
              fill="None"
              radii="300"
              aria-label={pinLabel}
              disabled={actionsDisabled}
              onClick={onPin}
              data-compact-thread-pin="true"
            >
              <Icon size="100" src={Icons.Pin} filled={pinned} />
            </IconButton>
          )}
        </IconTooltip>
      )}
      {onIgnore && (
        <IconTooltip label={ignoreLabel} position="Top">
          {(triggerRef) => (
            <IconButton
              ref={triggerRef}
              className={css.CardQuickAction}
              type="button"
              size="300"
              variant="Secondary"
              fill="None"
              radii="300"
              aria-label={ignoreLabel}
              onClick={onIgnore}
              data-compact-thread-ignore="true"
            >
              <Icon size="100" src={ignored ? Icons.Eye : Icons.EyeBlind} />
            </IconButton>
          )}
        </IconTooltip>
      )}
      <IconTooltip label={moreLabel} position="Top">
        {(triggerRef) => (
          <IconButton
            ref={triggerRef}
            className={css.CardMenuButton}
            type="button"
            size="300"
            variant="Secondary"
            fill="None"
            radii="300"
            aria-label={moreLabel}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={onOpenMenu}
            data-compact-thread-more="true"
          >
            <Icon size="100" src={Icons.HorizontalDots} />
          </IconButton>
        )}
      </IconTooltip>
    </div>
  );
}

/** Move focus before a personal action takes its card out of the current view. */
export function focusBesideHiddenIgnoredCard(
  root: HTMLElement | null,
  cardId: string,
  ignoredFilter: ThreadFilterState['ignored'],
  nextIgnored: boolean
): boolean {
  if (matchesTriState(nextIgnored, ignoredFilter ?? 'exclude')) return false;
  const viewSelector = '[data-compact-room-view], [data-space-threads-list]';
  const view =
    root?.closest<HTMLElement>(viewSelector) ?? root?.querySelector<HTMLElement>(viewSelector);
  if (!view) return false;
  const ids = navigationIn(view)?.ids;
  if (
    ids &&
    ids.length > 1 &&
    focusCardBeside(view, cardId, ids.at(-1) === cardId ? -1 : 1, true)
  ) {
    return true;
  }
  view.focus({ preventScroll: true });
  return true;
}

export type PinnedThreadsSectionProps = ComponentPropsWithoutRef<'section'> & {
  children: ReactNode;
};

/** The Pinned section heading and container above the rest of a room's compact thread cards. */
export function PinnedThreadsSection({ children, className, ...props }: PinnedThreadsSectionProps) {
  const { t } = useTranslation();
  const heading = t('threadNav.pinned');
  return (
    <Box
      as="section"
      direction="Column"
      gap="100"
      className={classNames(css.PinnedSection, className)}
      aria-label={heading}
      data-pinned-threads="true"
      {...props}
    >
      <Box alignItems="Center" gap="100">
        <Icon src={Icons.Pin} size="100" />
        <Text as="h2" size="L400">
          {heading}
        </Text>
      </Box>
      {children}
    </Box>
  );
}
