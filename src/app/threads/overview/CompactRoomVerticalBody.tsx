import {
  type ComponentPropsWithoutRef,
  type ReactNode,
  useLayoutEffect,
  useMemo,
  useRef,
} from 'react';
import { Box } from 'folds';
import { useTranslation } from 'react-i18next';
import { InsetScrollbar } from '../../ui/InsetScrollbar';
import { MOST_ROWS_IN_MOTION, useListMotion } from '../../ui/listMotion';
import { type ScrollAnchorMemory, useScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import type { WorkflowBucketMotion } from './WorkflowBucketChrome';
import type { StaleCleanupAction } from './CompactStaleThreadsDivider';
import * as css from './CompactRoomView.css';
import { CompactCardList, PinFailedAlert, renderCompactSections } from './CompactThreadCardChrome';
import {
  type CompactFocusRequest,
  compactFocusPlace,
  isCompactFocusRequestOpen,
  meetCompactFocusRequest,
} from './compactFocusRequest';
import { type CompactBodyCards, useCompactBodyCards } from './useCompactBodyCards';
import type { CompactBlockGroup } from './compactBlockGroups';
import { sectionOfRow, sectionRowKey } from './compactShownOrder';
import type { CompactThreadSectionId } from './compactThreadSections';
import { useCompactFocusRecovery } from './useCompactFocusRecovery';
import { useCompactScrollFallback } from './useCompactScrollFallback';
import { useVirtualCompactList } from './useVirtualCompactList';

export type CompactListBodyProps = {
  variant: 'room' | 'page';
  scopeKey: string;
  cards: CompactBodyCards;
  getRowId?: (row: Element) => string | undefined;
  memory: ScrollAnchorMemory;
  focusRequest?: CompactFocusRequest;
  pinError: boolean;
  folded: readonly CompactThreadSectionId[];
  sectionCounts: ReadonlyMap<CompactThreadSectionId, number>;
  emptyNeedsYouLabel?: string;
  bucketMotion?: WorkflowBucketMotion;
  fixedDone: boolean;
  quietStaleAction?: StaleCleanupAction;
  onToggleFold: (id: CompactThreadSectionId) => void;
};

export type CompactRoomVerticalBodyProps = CompactListBodyProps & {
  passive: boolean;
  groupDescriptors: readonly CompactBlockGroup[];
  shownRows: readonly string[];
  pinnedIds: readonly string[];
  records: ReadonlyMap<string, unknown>;
  focusScope?: string;
  filterBarShown?: boolean;
  indexPending?: boolean;
  unreachable?: boolean;
  menuProtectedId?: string;
  emptyContent?: ReactNode;
  centerEmptyContent?: boolean;
  notice?: ReactNode;
  listProps?: Omit<ComponentPropsWithoutRef<'div'>, 'children'>;
  scrollbarClassName?: string;
};

/** Vertical virtualized list body, mounted exclusively when Columns mode is inactive. */
export function CompactRoomVerticalBody({
  variant,
  scopeKey,
  cards,
  passive,
  quietStaleAction,
  groupDescriptors,
  folded,
  sectionCounts,
  emptyNeedsYouLabel,
  bucketMotion,
  shownRows,
  pinnedIds,
  records,
  getRowId,
  memory,
  focusRequest,
  focusScope,
  filterBarShown = false,
  indexPending,
  unreachable,
  menuProtectedId,
  pinError,
  emptyContent,
  centerEmptyContent,
  notice,
  listProps,
  scrollbarClassName,
  fixedDone,
  onToggleFold,
}: CompactRoomVerticalBodyProps) {
  const { t } = useTranslation();
  const viewRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  useCompactScrollFallback(shownRows, viewRef, sectionOfRow, sectionRowKey, getRowId);
  const requestKey = focusRequest && `${focusRequest.entryKey ?? ''} ${focusRequest.eventId}`;
  const mountRequestKeyRef = useRef(requestKey);
  const placing = useRef<string>(undefined);
  const asked = useRef<[key?: string, top?: number, input?: number]>([]);
  const pushed =
    focusRequest?.pushed &&
    requestKey !== mountRequestKeyRef.current &&
    isCompactFocusRequestOpen(memory, focusRequest);
  // One destination owns the window: the address while its card is in the shown order (one in a
  // folded section or outside the filter is not), else the card the keys go to.
  const address =
    !!pushed && groupDescriptors.some(({ rootIds }) => rootIds.includes(focusRequest.eventId));
  const blocks = useVirtualCompactList(groupDescriptors, {
    scrollRef: viewRef,
    contentRef,
    memory,
    roomId: scopeKey,
    keyScope: `${scopeKey}|${requestKey ?? ''}|${focusScope ?? ''}`,
    target: address ? focusRequest.eventId : undefined,
    protectedId: menuProtectedId,
    records,
    getRowId,
    // A read the homeserver cannot answer only retries: the list places on the cards it has.
    indexPending: indexPending && !unreachable,
    peekTarget: focusRequest?.preview ? focusRequest.eventId : undefined,
  });
  const { hasRenderedCards, renderRow } = useCompactBodyCards({
    ...cards,
    visibleIds: blocks.liveIds,
  });

  const motionEnabled = !passive && shownRows.length <= MOST_ROWS_IN_MOTION;
  const offWindow = useMemo(() => {
    if (!motionEnabled || blocks.liveIds.length >= blocks.ids.length) return undefined;
    // Cards represented by a spacer are still in the list, not leaving it.
    const live = new Set(blocks.liveIds);
    return new Set(blocks.ids.filter((id) => !live.has(id)));
  }, [motionEnabled, blocks.ids, blocks.liveIds]);

  // Discovery changes mounts, not the logical order that drives motion.
  const listMotion = useListMotion(
    contentRef,
    motionEnabled ? `${filterBarShown}|${shownRows.join(',')}|${pinnedIds.join(',')}` : undefined,
    offWindow
  );

  // Opening a card remounts this view, and threads that got replies meanwhile
  // sort above the cards that were in view, so restore by those cards.
  const placeList = useScrollAnchorMemory({
    ...blocks.scrollAnchorProps,
    ready: hasRenderedCards && blocks.placeReady,
  });

  // A link followed to the mounted list (a pin's) places its card once the card shows, as a mount
  // with that request does; the one the list mounted with had that mount. A replaced entry (a
  // thread beside the list closing) or a step back or forward leaves the list where it is.
  useLayoutEffect(() => {
    if (requestKey !== mountRequestKeyRef.current) mountRequestKeyRef.current = undefined;
    const view = viewRef.current;
    const now = [view?.scrollTop, blocks.progress.input] as const;
    if (address && asked.current[0] !== requestKey) asked.current = [requestKey, ...now];
    if (
      !focusRequest ||
      !(address ? blocks.targetReady : blocks.placeReady) ||
      !cards.singleRoom?.viewModelByRootRef.current.has(focusRequest.eventId)
    )
      return;
    // A newer address retires a Back that still waits; a reader whose input scrolled it stays.
    if (address) blocks.retireBack();
    const stayed = now.some((value, i) => value === asked.current[i + 1]);
    const place = pushed && view && stayed && compactFocusPlace(focusRequest, view);
    if (place && placing.current !== requestKey) {
      placing.current = requestKey;
      placeList(place);
    } else {
      placing.current = undefined;
      meetCompactFocusRequest(memory, focusRequest);
    }
  });

  const focusSnapshot = useCompactFocusRecovery({
    viewRef,
    ids: blocks.ids,
    idOf: blocks.idOf,
  });

  return (
    <Box
      ref={viewRef}
      className={variant === 'room' ? css.View : css.ViewPage}
      data-compact-room-view={variant === 'room' ? 'true' : undefined}
      data-space-threads-list={variant === 'page' ? 'true' : undefined}
      // For e2e: the cards the list has, which is more than it mounts.
      data-compact-card-count={blocks.ids.length}
      data-cards-pending={!blocks.extentComplete || undefined}
      tabIndex={-1}
    >
      {focusSnapshot}
      <CompactCardList
        ref={contentRef}
        scrollRef={viewRef}
        liveIds={blocks.liveIds}
        className={centerEmptyContent ? css.CardsEmpty : undefined}
        {...listProps}
      >
        {listMotion}
        {pinError && <PinFailedAlert />}
        {notice}
        {emptyContent ??
          renderCompactSections({
            groupDescriptors,
            quietStaleAction,
            bucketMotion,
            rows: blocks.rows,
            folded,
            fixedDone,
            emptyNeedsYouLabel,
            onToggle: onToggleFold,
            scrollRef: viewRef,
            renderCard: (id) => renderRow(id, viewRef),
            getCount: (section) => sectionCounts.get(section.id) ?? 0,
            motionKey: sectionRowKey,
          })}
      </CompactCardList>
      {scrollbarClassName && (
        <InsetScrollbar
          scrollRef={viewRef}
          contentRef={contentRef}
          className={scrollbarClassName}
          label={t('threadNav.messages')}
          beforeEnd={blocks.extentComplete ? blocks.prepareEnd : undefined}
        />
      )}
    </Box>
  );
}
