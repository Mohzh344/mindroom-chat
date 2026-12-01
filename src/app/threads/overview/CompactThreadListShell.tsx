import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, FocusEvent, ReactNode, RefObject } from 'react';
import { Box } from 'folds';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import { useTranslation } from 'react-i18next';
import type { ThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import type { CompactThreadCardViewModel, ThreadRecord } from '../../event-store/threads/types';
import type { ScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import { getThreadPrimarySummaryText } from '../../event-store/threads/threadPresentation';
import {
  compactListBlockGroups,
  listedTimeBandBlockGroups,
  type CompactStaleBoundary,
} from './compactBlockGroups';
import { isKeyboardFocus } from './compactCardKeys';
import type { CompactFocusRequest } from './compactFocusRequest';
import { CompactRoomColumnsBody } from './CompactRoomColumnsBody';
import { CompactRoomVerticalBody } from './CompactRoomVerticalBody';
import * as css from './CompactRoomView.css';
import { holdCompactRowOrder, sectionRowKey, step } from './compactShownOrder';
import {
  CompactThreadActionsMenu,
  type ThreadActionsMenuState,
  useThreadActionsMenu,
} from './CompactThreadActionsMenu';
import {
  COMPACT_THREAD_SECTION_ORDER,
  type CompactThreadSection,
  type CompactThreadSectionId,
} from './compactThreadSections';
import { ThreadCardDetails } from './ThreadCardDetails';
import type { CompactBodyCards } from './useCompactBodyCards';
import { useCompactListLayout } from './useCompactListLayout';
import { usePointerOverCards } from './useCompactScrollFallback';

type CardInteraction = {
  pinned: boolean;
  menuOpen: boolean;
  viewModel?: CompactThreadCardViewModel;
  openMenu: (menu: ThreadActionsMenuState) => void;
};

type CompactThreadListShellProps = {
  variant: 'room' | 'page';
  scopeKey: string;
  hostRef?: RefObject<HTMLDivElement | null>;
  hostClassName?: string;
  contentStyle?: CSSProperties;
  itemIds: readonly string[];
  pinnedIds?: readonly string[];
  sections?: readonly CompactThreadSection[];
  sectionOrder?: readonly CompactThreadSectionId[];
  foldedSections: readonly CompactThreadSectionId[];
  expandDone?: boolean;
  columnsMode?: boolean;
  suppressColumns?: boolean;
  countsSettled?: boolean;
  emptyNeedsYouFiltered?: boolean;
  filterScopeKey?: string;
  ignoredFilter?: ThreadFilterState['ignored'];
  timeBands: boolean;
  staleCleanup?: CompactStaleBoundary & {
    onOpen: (opener: HTMLElement, scopeIds?: ReadonlySet<string>) => void;
  };
  scopeStaleCleanup?: boolean;
  needsYouActivityTs?: ReadonlyMap<string, number>;
  passive?: boolean;
  memory: ScrollAnchorMemory;
  focusRequest?: CompactFocusRequest;
  focusScope?: string;
  filterBarShown?: boolean;
  unreachable?: boolean;
  indexPending?: boolean;
  scrollbarClassName?: string;
  emptyContent?: ReactNode;
  centerEmptyContent?: boolean;
  notice?: ReactNode;
  pinError: boolean;
  singleRoom?: CompactBodyCards['singleRoom'];
  records: ReadonlyMap<string, unknown>;
  resolveRoom?: (roomId: string) => Room | undefined;
  getCardId?: (roomId: string, rootId: string) => string;
  getRowId?: (row: Element) => string | undefined;
  getRecord: (id: string) => ThreadRecord | undefined;
  getActivityTs: (id: string) => number | undefined;
  hasCard?: (id: string) => boolean;
  renderCard: (
    id: string,
    ref: RefObject<HTMLDivElement | null>,
    interaction: CardInteraction
  ) => ReactNode;
  onToggleFold: (id: CompactThreadSectionId) => void;
  onReorder: (order: CompactThreadSectionId[]) => void;
  onOpenThread: (menu: ThreadActionsMenuState) => void;
};

function getMenuSummaryText(
  menu: ThreadActionsMenuState,
  singleRoom: CompactBodyCards['singleRoom'],
  record: ThreadRecord | undefined
) {
  if (!singleRoom && record) return getThreadPrimarySummaryText(record.presentation);
  const model = singleRoom?.viewModelByRootRef.current.get(menu.rootId) ?? menu.viewModel;
  return model.primarySummaryText;
}

const NO_PINS: readonly string[] = [];

export function CompactThreadListShell(props: CompactThreadListShellProps) {
  const { t } = useTranslation();
  const {
    variant,
    scopeKey,
    singleRoom,
    itemIds,
    sections,
    sectionOrder,
    foldedSections,
    filterScopeKey = '',
    pinnedIds = NO_PINS,
    passive = false,
    resolveRoom,
    getActivityTs,
  } = props;
  const internalHostRef = useRef<HTMLDivElement>(null);
  const resolvedHostRef = props.hostRef ?? internalHostRef;
  const listSelector =
    variant === 'room' ? '[data-compact-room-view]' : '[data-space-threads-list]';
  const { menu, openMenu, clearMenu, closeMenu } = useThreadActionsMenu({
    listRef: resolvedHostRef,
    listSelector,
    scopeKey,
    ignoredFilter: props.ignoredFilter,
    passive,
  });
  const room = singleRoom?.room;
  const menuTarget = menu && (room?.roomId === menu.roomId ? room : resolveRoom?.(menu.roomId));
  const menuKey =
    menu && menuTarget ? (props.getCardId?.(menu.roomId, menu.rootId) ?? menu.rootId) : undefined;
  const menuRecord = menuKey === undefined ? undefined : props.getRecord(menuKey);
  useLayoutEffect(() => {
    if (menu && !menuTarget) clearMenu(menu);
  }, [clearMenu, menu, menuTarget]);

  const { pointerInside, ...pointerHandlers } = usePointerOverCards();
  const [focusInside, setFocusInside] = useState(false);
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  const focusHeld =
    focusInside &&
    active &&
    !active.matches(listSelector) &&
    active !== resolvedHostRef.current &&
    resolvedHostRef.current?.contains(active);
  const orderHeld = !passive && (pointerInside || !!focusHeld || !!menu);
  const shownRef = useRef<{
    scopeKey: string;
    filterScopeKey: string;
    sections?: readonly CompactThreadSection[];
    rows: readonly string[];
  }>(undefined);
  const heldSections = useMemo(() => {
    const shown = shownRef.current;
    return orderHeld &&
      sections?.length &&
      shown?.scopeKey === scopeKey &&
      shown.filterScopeKey === filterScopeKey &&
      shown.sections
      ? step(shown.sections, [...sections], true, sectionOrder ?? COMPACT_THREAD_SECTION_ORDER)
      : sections;
  }, [filterScopeKey, orderHeld, scopeKey, sectionOrder, sections]);
  const doneForcedOpen = Boolean(heldSections && props.expandDone);
  const folded = useMemo(
    () => (doneForcedOpen ? foldedSections.filter((id) => id !== 'done') : foldedSections),
    [doneForcedOpen, foldedSections]
  );
  const listedRows = useMemo(
    () =>
      heldSections?.flatMap(({ id, rootIds }) => [
        sectionRowKey(id),
        ...(folded.includes(id) ? [] : rootIds),
      ]) ?? itemIds,
    [folded, heldSections, itemIds]
  );
  const holdFlat = orderHeld && !heldSections;
  const shownRows = useMemo(() => {
    const shown = shownRef.current;
    if (!holdFlat || shown?.scopeKey !== scopeKey) return listedRows;
    // On leaving Sections, only cards visible after folding survive.
    return holdCompactRowOrder(shown.rows, listedRows);
  }, [holdFlat, listedRows, scopeKey]);
  useLayoutEffect(() => {
    shownRef.current = { scopeKey, filterScopeKey, sections: heldSections, rows: shownRows };
  }, [filterScopeKey, heldSections, scopeKey, shownRows]);

  const columnsShown = Boolean(
    props.columnsMode && heldSections && !props.suppressColumns && itemIds.length > 0
  );
  const loading = Boolean(props.indexPending && !props.unreachable);
  const emptyCopyReady = (props.countsSettled ?? !loading) && !loading;
  const emptyNeedsYouLabel = emptyCopyReady
    ? t(props.emptyNeedsYouFiltered ? 'threadNav.emptyNeedsYouFiltered' : 'threadNav.emptyNeedsYou')
    : undefined;
  const pins = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  const flatGroups = useCallback(
    (now: number | undefined, stale?: CompactStaleBoundary) =>
      variant === 'room'
        ? compactListBlockGroups(shownRows, pins, getActivityTs, now, stale)
        : listedTimeBandBlockGroups(shownRows, getActivityTs, now),
    [getActivityTs, pins, shownRows, variant]
  );
  const roomStaleCleanup = props.staleCleanup;
  const staleScopeIds = props.scopeStaleCleanup ? itemIds : undefined;
  const staleCleanup = useMemo(() => {
    if (!roomStaleCleanup || !staleScopeIds) return roomStaleCleanup;
    return {
      ...roomStaleCleanup,
      count: staleScopeIds.filter((id) => roomStaleCleanup.eligibleIds.has(id)).length,
      onOpen: (opener: HTMLElement) => roomStaleCleanup.onOpen(opener, new Set(staleScopeIds)),
    };
  }, [roomStaleCleanup, staleScopeIds]);
  const { sectionCounts, bucketMotion, groupDescriptors, bandBeforeId, quietStaleAction } =
    useCompactListLayout({
      scopeKey,
      filterScopeKey,
      countsSettled: props.countsSettled ?? false,
      timeBands: props.timeBands,
      staleCleanup,
      needsYouActivityTs: props.needsYouActivityTs,
      countSections: sections,
      layoutSections: heldSections,
      columnsShown,
      folded,
      pins,
      flatGroups,
    });

  const sharedInteractionProps = {
    style: props.contentStyle,
    'data-order-held': orderHeld || undefined,
    ...(passive
      ? {}
      : {
          ...pointerHandlers,
          // A card a mouse click left focused does not hold the order.
          onFocus: (event: FocusEvent<HTMLDivElement>) =>
            setFocusInside(isKeyboardFocus(event.target)),
          onBlur: (event: FocusEvent<HTMLDivElement>) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setFocusInside(false);
          },
        }),
  };
  const cards: CompactBodyCards = {
    singleRoom,
    hasCard: props.hasCard,
    renderCard: (id, ref, viewModel) =>
      props.renderCard(id, ref, {
        pinned: pins.has(id),
        menuOpen: menuKey === id,
        openMenu,
        viewModel,
      }),
  };
  return (
    <Box
      ref={resolvedHostRef}
      className={props.hostClassName ?? css.Host}
      data-compact-room-list={variant === 'room' ? '' : undefined}
    >
      {columnsShown && heldSections ? (
        <CompactRoomColumnsBody
          variant={variant}
          scopeKey={scopeKey}
          cards={cards}
          getRowId={props.getRowId}
          getRecord={props.getRecord}
          memory={props.memory}
          focusRequest={props.focusRequest}
          pinError={props.pinError}
          sections={heldSections}
          sectionOrder={sectionOrder}
          folded={folded}
          sectionCounts={sectionCounts}
          emptyNeedsYouLabel={emptyNeedsYouLabel}
          bucketMotion={bucketMotion}
          bandBeforeId={bandBeforeId}
          boardProps={sharedInteractionProps}
          quietStaleAction={quietStaleAction}
          fixedDone={doneForcedOpen}
          onToggleFold={props.onToggleFold}
          onReorder={props.onReorder}
        />
      ) : (
        <CompactRoomVerticalBody
          variant={variant}
          scopeKey={scopeKey}
          cards={cards}
          getRowId={props.getRowId}
          records={props.records}
          memory={props.memory}
          focusRequest={props.focusRequest}
          focusScope={props.focusScope}
          pinError={props.pinError}
          passive={passive}
          indexPending={props.indexPending}
          unreachable={props.unreachable}
          groupDescriptors={groupDescriptors}
          folded={folded}
          sectionCounts={sectionCounts}
          emptyNeedsYouLabel={emptyNeedsYouLabel}
          bucketMotion={bucketMotion}
          shownRows={shownRows}
          pinnedIds={pinnedIds}
          filterBarShown={props.filterBarShown}
          menuProtectedId={menuKey}
          emptyContent={props.emptyContent}
          centerEmptyContent={props.centerEmptyContent}
          notice={props.notice}
          listProps={sharedInteractionProps}
          scrollbarClassName={props.scrollbarClassName}
          quietStaleAction={quietStaleAction}
          fixedDone={doneForcedOpen}
          onToggleFold={props.onToggleFold}
        />
      )}
      <ThreadCardDetails
        room={room}
        resolveRoom={resolveRoom}
        scopeKey={scopeKey}
        listRef={resolvedHostRef}
        menuOpen={!!menu}
        disabled={passive}
      />
      {menu && menuTarget && menuKey !== undefined && (
        <CompactThreadActionsMenu
          key={`${menuKey}:${menu.initialDialog ?? ''}`}
          room={menuTarget}
          rootId={menu.rootId}
          providePowerLevels={variant === 'page'}
          threadRecord={menuRecord}
          summaryText={getMenuSummaryText(menu, singleRoom, menuRecord)}
          anchor={menu.anchor}
          initialDialog={menu.initialDialog}
          onClose={(nextIgnored) => closeMenu(menu, menuKey, nextIgnored)}
          onOpenThread={() => {
            if (clearMenu(menu)) props.onOpenThread(menu);
          }}
        />
      )}
    </Box>
  );
}
