import {
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { CSSProperties, ReactNode, Ref, RefObject } from 'react';
import { Box } from 'folds';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import { useTranslation } from 'react-i18next';
import type { ThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import type { CompactThreadCardViewModel, ThreadRecord } from '../../event-store/threads/types';
import { isThreadPinned, subscribePendingPins } from '../../event-store/threads/threadPinning';
import type { ScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import { getThreadPrimarySummaryText } from '../../event-store/threads/threadPresentation';
import { subscribePendingThreadTags } from '../tags/threadTagPending';
import {
  COMPACT_LIST_TIER_ORDER,
  compactListBlockGroups,
  compactListTiers,
  listedTimeBandBlockGroups,
  type CompactStaleBoundary,
} from './compactBlockGroups';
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
import { usePointerPressOverCards } from './useCompactScrollFallback';
import type { ThreadListFindHandle } from './useThreadListFind';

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
  findListRef?: Ref<ThreadListFindHandle>;
  onOpenFindCard?: (id: string) => void;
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
const NO_BYPASS: ReadonlySet<string> = new Set();

type ShownOrder = {
  scopeKey: string;
  filterScopeKey: string;
  sections?: readonly CompactThreadSection[];
  rows: readonly string[];
  tiers?: ReturnType<typeof compactListTiers>;
};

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
    getCardId,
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
  const roomId = room?.roomId;
  const menuTarget = menu && (room?.roomId === menu.roomId ? room : resolveRoom?.(menu.roomId));
  const menuKey =
    menu && menuTarget ? (getCardId?.(menu.roomId, menu.rootId) ?? menu.rootId) : undefined;
  const menuRecord = menuKey === undefined ? undefined : props.getRecord(menuKey);
  useLayoutEffect(() => {
    if (menu && !menuTarget) clearMenu(menu);
  }, [clearMenu, menu, menuTarget]);

  const { pointerPressed, mouseHovering, ...pointerHandlers } = usePointerPressOverCards();
  const hardHeld = !passive && (pointerPressed || !!menu);
  const hoverHeld = !passive && mouseHovering;
  const orderHeld = hardHeld || hoverHeld;
  const pins = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  const pinsRef = useRef(pins);
  useLayoutEffect(() => {
    pinsRef.current = pins;
  }, [pins]);
  const [localBypass, setLocalBypass] = useState(NO_BYPASS);
  useLayoutEffect(() => {
    setLocalBypass(NO_BYPASS);
  }, [filterScopeKey, orderHeld, scopeKey]);
  useLayoutEffect(() => {
    if (!orderHeld) return undefined;
    const markBypass = (id: string) =>
      setLocalBypass((ids) => (ids.has(id) ? ids : new Set(ids).add(id)));
    // Record through presses and menus too, but only let their changes move on soft hold.
    const stopTags = subscribePendingThreadTags((changedRoomId, rootId, local) => {
      if (!local || (roomId !== undefined && changedRoomId !== roomId)) return;
      markBypass(getCardId?.(changedRoomId, rootId) ?? rootId);
    });
    const stopPins = subscribePendingPins((changedRoom, rootId) => {
      if (rootId === undefined || (roomId !== undefined && changedRoom.roomId !== roomId)) return;
      const id = getCardId?.(changedRoom.roomId, rootId) ?? rootId;
      if (pinsRef.current.has(id) === isThreadPinned(changedRoom, rootId)) return;
      markBypass(id);
    });
    return () => {
      stopTags();
      stopPins();
    };
  }, [getCardId, orderHeld, roomId]);
  // Locally changed cards can move until the hover ends (700 ms rest or leave); others stay held.
  const bypassIds = hoverHeld && !hardHeld && localBypass.size ? localBypass : undefined;
  const shownRef = useRef<ShownOrder>(undefined);
  const heldSections = useMemo(() => {
    const shown = shownRef.current;
    return orderHeld &&
      sections?.length &&
      shown?.scopeKey === scopeKey &&
      shown.filterScopeKey === filterScopeKey &&
      shown.sections
      ? step(
          shown.sections,
          [...sections],
          true,
          sectionOrder ?? COMPACT_THREAD_SECTION_ORDER,
          bypassIds
        )
      : sections;
  }, [bypassIds, filterScopeKey, orderHeld, scopeKey, sectionOrder, sections]);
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
  const flat = !heldSections;
  const { rows: shownRows, tiers } = useMemo(() => {
    if (!flat) return { rows: listedRows };
    const shown = shownRef.current;
    const held =
      orderHeld && shown?.scopeKey === scopeKey && shown.filterScopeKey === filterScopeKey
        ? shown
        : undefined;
    if (variant === 'room') {
      const live = compactListTiers(listedRows, pins);
      const displayed = held
        ? step(
            // On leaving Sections, only visible rows survive and there was no separate tier.
            held.tiers ?? compactListTiers(held.rows, pins),
            live,
            true,
            COMPACT_LIST_TIER_ORDER,
            bypassIds,
            // A changed pin joins its destination tier as a new arrival, not in a reserved slot.
            NO_BYPASS
          )
        : live;
      return { rows: displayed.flatMap((tier) => tier.rootIds), tiers: displayed };
    }
    return { rows: held ? holdCompactRowOrder(held.rows, listedRows) : listedRows };
  }, [bypassIds, filterScopeKey, flat, listedRows, orderHeld, pins, scopeKey, variant]);
  useLayoutEffect(() => {
    shownRef.current = { scopeKey, filterScopeKey, sections: heldSections, rows: shownRows, tiers };
  }, [filterScopeKey, heldSections, scopeKey, shownRows, tiers]);

  const columnsShown = Boolean(
    props.columnsMode && heldSections && !props.suppressColumns && itemIds.length > 0
  );
  const loading = Boolean(props.indexPending && !props.unreachable);
  const emptyCopyReady = (props.countsSettled ?? !loading) && !loading;
  const emptyNeedsYouLabel = emptyCopyReady
    ? t(props.emptyNeedsYouFiltered ? 'threadNav.emptyNeedsYouFiltered' : 'threadNav.emptyNeedsYou')
    : undefined;
  const flatGroups = useCallback(
    (now: number | undefined, stale?: CompactStaleBoundary) =>
      tiers
        ? compactListBlockGroups(tiers, getActivityTs, now, stale)
        : listedTimeBandBlockGroups(shownRows, getActivityTs, now),
    [getActivityTs, shownRows, tiers]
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

  useImperativeHandle(props.findListRef, () => (preferred) => {
    const ids = groupDescriptors
      .flatMap(({ rootIds }) => rootIds)
      .filter((id) => props.hasCard?.(id) !== false);
    const focusedId =
      preferred &&
      (props.getRowId?.(preferred.closest('[data-scroll-anchor]') ?? preferred) ??
        preferred.dataset.threadRootId);
    const match = focusedId && ids.includes(focusedId) ? focusedId : ids[0];
    if (match) props.onOpenFindCard?.(match);
  });

  const sharedInteractionProps = {
    style: props.contentStyle,
    'data-order-held': orderHeld || undefined,
    ...(passive ? {} : pointerHandlers),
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
          pinnedIds={tiers?.find(({ id }) => id === 'pinned')?.rootIds ?? pinnedIds}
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
