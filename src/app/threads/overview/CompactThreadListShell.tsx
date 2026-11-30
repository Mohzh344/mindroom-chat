import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, FocusEvent, ReactNode, RefObject } from 'react';
import { Box } from 'folds';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import type { ThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import type { CompactThreadCardViewModel } from '../../event-store/threads/types';
import { getThreadPrimarySummaryText } from '../../event-store/threads/threadPresentation';
import { compactListBlockGroups, listedTimeBandBlockGroups } from './compactBlockGroups';
import { isKeyboardFocus } from './compactCardKeys';
import { CompactRoomColumnsBody, type CompactRoomColumnsBodyProps } from './CompactRoomColumnsBody';
import {
  CompactRoomVerticalBody,
  type CompactListBodyProps,
  type CompactRoomVerticalBodyProps,
} from './CompactRoomVerticalBody';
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

type CompactThreadListShellProps = Omit<
  CompactListBodyProps,
  'cards' | 'folded' | 'sectionCounts' | 'bucketMotion' | 'fixedDone'
> &
  Pick<
    CompactRoomVerticalBodyProps,
    | 'records'
    | 'focusScope'
    | 'filterBarShown'
    | 'unreachable'
    | 'indexPending'
    | 'scrollbarClassName'
    | 'emptyContent'
    | 'centerEmptyContent'
    | 'notice'
  > &
  Pick<CompactRoomColumnsBodyProps, 'getRecord' | 'onReorder'> &
  Omit<CompactBodyCards, 'renderCard'> & {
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
    filterScopeKey?: string;
    ignoredFilter?: ThreadFilterState['ignored'];
    timeBands: boolean;
    needsYouActivityTs?: ReadonlyMap<string, number>;
    passive?: boolean;
    provideMenuPowerLevels?: boolean;
    activeCardIdsRef?: RefObject<readonly string[]>;
    resolveRoom?: (roomId: string) => Room | undefined;
    getCardId?: (roomId: string, rootId: string) => string;
    getActivityTs: (id: string) => number | undefined;
    renderCard: (
      id: string,
      ref: RefObject<HTMLDivElement | null>,
      interaction: CardInteraction
    ) => ReactNode;
    onOpenThread: (menu: ThreadActionsMenuState) => void;
  };

const NO_PINS: readonly string[] = [];

export function CompactThreadListShell(props: CompactThreadListShellProps) {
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
    activeCardIdsRef,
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
  const menuSummaryText =
    menu &&
    (singleRoom
      ? (singleRoom.viewModelByRootRef.current.get(menu.rootId) ?? menu.viewModel)
          .primarySummaryText
      : menuRecord
        ? getThreadPrimarySummaryText(menuRecord.presentation)
        : menu.viewModel.primarySummaryText);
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
      sections &&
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
  const pins = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  const flatGroups = useCallback(
    (now: number | undefined) =>
      variant === 'room'
        ? compactListBlockGroups(shownRows, pins, getActivityTs, now)
        : listedTimeBandBlockGroups(shownRows, getActivityTs, now),
    [getActivityTs, pins, shownRows, variant]
  );
  const { sectionCounts, bucketMotion, groupDescriptors, bandBeforeId } = useCompactListLayout({
    ...props,
    countsSettled: props.countsSettled ?? false,
    filterScopeKey,
    countSections: sections,
    layoutSections: heldSections,
    columnsShown,
    folded,
    pins,
    flatGroups,
  });
  useLayoutEffect(() => {
    if (activeCardIdsRef)
      activeCardIdsRef.current = groupDescriptors.flatMap(({ rootIds }) => rootIds);
  }, [activeCardIdsRef, groupDescriptors]);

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
  const bodyProps = {
    ...props,
    cards,
    folded,
    sectionCounts,
    bucketMotion,
    fixedDone: doneForcedOpen,
  };
  return (
    <Box ref={resolvedHostRef} className={props.hostClassName ?? css.Host}>
      {columnsShown && heldSections ? (
        <CompactRoomColumnsBody
          {...bodyProps}
          sections={heldSections}
          bandBeforeId={bandBeforeId}
          boardProps={sharedInteractionProps}
        />
      ) : (
        <CompactRoomVerticalBody
          {...bodyProps}
          passive={passive}
          groupDescriptors={groupDescriptors}
          shownRows={shownRows}
          pinnedIds={pinnedIds}
          menuProtectedId={menuKey}
          listProps={sharedInteractionProps}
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
          providePowerLevels={props.provideMenuPowerLevels}
          threadRecord={menuRecord}
          summaryText={menuSummaryText}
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
