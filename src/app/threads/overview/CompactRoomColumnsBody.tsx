import { type ComponentPropsWithoutRef, useLayoutEffect, useMemo, useRef } from 'react';
import { Box } from 'folds';
import type { ThreadRecord } from '../../event-store/threads/types';
import type { CompactTimeBandId } from './compactTimeBands';
import type { CompactListBodyProps } from './CompactRoomVerticalBody';
import * as css from './CompactRoomView.css';
import { findCompactCard } from './compactCardKeys';
import { isCompactFocusRequestOpen, meetCompactFocusRequest } from './compactFocusRequest';
import { rowIdToCardId, useCompactBodyCards } from './useCompactBodyCards';
import { PinFailedAlert } from './CompactThreadCardChrome';
import { CompactThreadColumns, getCompactColumnSignal } from './CompactThreadColumns';
import type { CompactThreadSection, CompactThreadSectionId } from './compactThreadSections';
import { useCompactColumnsBoard } from './useCompactColumnsBoard';

export type CompactRoomColumnsBodyProps = CompactListBodyProps & {
  bandBeforeId?: ReadonlyMap<string, CompactTimeBandId>;
  sections: readonly CompactThreadSection[];
  sectionOrder?: readonly CompactThreadSectionId[];
  getRecord: (id: string) => ThreadRecord | undefined;
  boardProps?: Omit<ComponentPropsWithoutRef<'div'>, 'children'>;
  onReorder: (order: CompactThreadSectionId[]) => void;
};

/**
 * Columns-mode body. Mounted exclusively while Columns mode is active so
 * the vertical virtualizer (`useVirtualCompactList`) never runs against the multi-column DOM.
 */
export function CompactRoomColumnsBody({
  variant,
  scopeKey,
  cards,
  sections,
  folded,
  sectionOrder,
  sectionCounts,
  emptyNeedsYouLabel,
  bucketMotion,
  bandBeforeId,
  getRecord,
  getRowId,
  memory,
  focusRequest,
  pinError,
  boardProps,
  fixedDone,
  quietStaleAction,
  onToggleFold,
  onReorder,
}: CompactRoomColumnsBodyProps) {
  const viewRef = useRef<HTMLDivElement>(null);
  const idOf = useMemo(() => rowIdToCardId(getRowId), [getRowId]);
  const board = useCompactColumnsBoard({
    viewRef,
    scopeKey,
    sections,
    folded,
    scrollMemory: memory,
    idOf,
  });
  const { renderRow } = useCompactBodyCards({ ...cards, visibleIds: board.visibleIds });

  // Honor both initial mount `?focusEvent=1` links (including fresh-tab `entryKey: "default"`)
  // and subsequent pushed links while avoiding overrides when returning to saved column scroll.
  const requestKey = focusRequest && `${focusRequest.entryKey ?? ''} ${focusRequest.eventId}`;
  const mountRequestKeyRef = useRef(requestKey);
  const mountRequestHandledRef = useRef(false);
  const isMountRequest = !!focusRequest && requestKey === mountRequestKeyRef.current;
  const isDefaultEntry = !focusRequest?.entryKey || focusRequest.entryKey === 'default';
  const focusRequestActive =
    !!focusRequest &&
    (isMountRequest
      ? !mountRequestHandledRef.current &&
        !(focusRequest.returned && board.hadSavedColumnsOnMount) &&
        (isDefaultEntry || isCompactFocusRequestOpen(memory, focusRequest))
      : !!focusRequest.pushed && isCompactFocusRequestOpen(memory, focusRequest));
  const openFocusEventId =
    focusRequestActive && board.allOpenIds.includes(focusRequest.eventId)
      ? focusRequest.eventId
      : undefined;

  const { visibleIds, revealCard } = board;
  useLayoutEffect(() => {
    if (requestKey !== mountRequestKeyRef.current) mountRequestKeyRef.current = undefined;
    if (!focusRequest || !openFocusEventId) return;
    if (!visibleIds.includes(openFocusEventId)) {
      revealCard(openFocusEventId);
      return;
    }
    const card = findCompactCard(viewRef.current, openFocusEventId);
    if (!card) return;
    card.scrollIntoView?.({ block: 'nearest' });
    if (isMountRequest) mountRequestHandledRef.current = true;
    meetCompactFocusRequest(memory, focusRequest);
  }, [
    focusRequest,
    isMountRequest,
    memory,
    openFocusEventId,
    requestKey,
    revealCard,
    viewRef,
    visibleIds,
  ]);

  return (
    <Box
      ref={viewRef}
      className={variant === 'room' ? css.ViewColumns : css.ViewColumnsPage}
      data-compact-room-view={variant === 'room' ? 'true' : undefined}
      data-space-threads-list={variant === 'page' ? 'true' : undefined}
      data-compact-card-count={board.allOpenIds.length}
      tabIndex={-1}
    >
      {board.focusSnapshot}
      {pinError && <PinFailedAlert />}
      <CompactThreadColumns
        {...boardProps}
        boardRef={board.boardRef}
        sections={sections}
        emptyNeedsYouLabel={emptyNeedsYouLabel}
        folded={folded}
        fullOrder={sectionOrder}
        columnLimits={board.limits}
        onShowMore={board.showMore}
        scrollTops={board.scrollTops}
        bucketMotion={bucketMotion}
        bandBeforeId={bandBeforeId}
        getCount={(section) => sectionCounts.get(section.id) ?? 0}
        getSignal={(section) =>
          getCompactColumnSignal(section, (id, status) => getRecord(id)?.status[status])
        }
        fixedDone={fixedDone}
        quietStaleAction={quietStaleAction}
        onToggleFold={onToggleFold}
        onReorder={onReorder}
        renderCard={renderRow}
      />
    </Box>
  );
}
