import React, {
  type MutableRefObject,
  type RefObject,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Box } from 'folds';
import { useAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import type { ThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import type { CompactThreadCardViewModel, ThreadRecord } from '../../event-store/threads/types';
import type { CompactRoomEmptyStateConfig } from './CompactRoomEmptyState';
import { getThreadRecordActivityTs } from '../../event-store/threads/threadRecordOverview';
import { compactListBlockGroups, compactSectionBlockGroups } from './compactBlockGroups';
import { buildTimeBandBeforeIdMap, useTimeBandNow } from './compactTimeBands';
import {
  CompactThreadCardRow,
  getCompactCardRowActions,
  type ThreadActionsMenuState,
} from './CompactThreadCardRow';
import { focusBesideHiddenIgnoredCard } from './CompactThreadCardChrome';
import * as css from './CompactRoomView.css';
import { useToggleThreadResolution } from '../tags/useRoomThreadTags';
import * as overlay from '../../ui/styles/RoomOverlay.css';
import { useThreadPinning } from '../../event-store/threads/useThreadPinning';
import { isConfirmedMatrixEventId } from '../../event-store/threads/threadRouteUtils';
import type { ScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import { usePointerOverCards } from './useCompactScrollFallback';
import type { CompactFocusRequest } from './compactFocusRequest';
import { useWorkflowBucketMotion } from './WorkflowBucketChrome';
import { useCompactThreadSections } from './useCompactThreadSections';
import type { CompactThreadSection, CompactThreadSectionId } from './compactThreadSections';
import { CompactRoomColumnsBody } from './CompactRoomColumnsBody';
import { CompactRoomVerticalBody } from './CompactRoomVerticalBody';
import { step } from './compactShownOrder';
import { getCompactRoomSectionsAtom } from './compactRoomSections';
import { ThreadCardDetails } from './ThreadCardDetails';
import { useShortcut } from '../../shortcuts/useShortcut';
import { useHomeserverUnreachable } from '../../matrix/client/homeserverReachability';
import {
  findCompactCard,
  focusCardBeside,
  focusedCompactCard,
  isKeyboardFocus,
} from './compactCardKeys';

const ThreadActionsMenu = lazy(() =>
  import('../ThreadActionsMenu').then((module) => ({ default: module.ThreadActionsMenu }))
);

export type CompactRoomViewProps = {
  room: Room;
  threadRootIds: string[];
  threadRecordMap: ReadonlyMap<string, ThreadRecord>;
  onThreadClick: (threadRootId: string, summaryText?: string) => void;
  compactRoomScrollStateRef: MutableRefObject<ScrollAnchorMemory>;
  /** The card the address asks to show, when it asks for one. */
  focusRequest?: CompactFocusRequest;
  /** The thread index is still being read: cards a saved place names may yet arrive. */
  indexPending?: boolean;
  /** Changes with the sort and filters: a key's pending focus does not outlive it. */
  focusScope?: string;
  /** Counts represent the live index only after initial loading and pagination settle. */
  countsSettled?: boolean;
  filterScopeKey?: string;
  ignoredFilter?: ThreadFilterState['ignored'];
  listTimeBandsEnabled?: boolean;
  /** Whether the thread filter bar floats over the cards: they move down for it, and glide. */
  filterBarShown?: boolean;
  /**
   * Set while the cards show in sections (Needs you, Working, Later, Quiet and Done, each folding
   * own): the snooze clock the list was filtered at (`useThreadIndex`'s `snoozeNow`), which the
   * sections classify at too, so they show what the selected tab does.
   */
  sectionsNow?: number;
  /** Transpose workflow sections into side-by-side collapsible columns (wide panes only). */
  columnsMode?: boolean;
  /** Reveal the Done section when the filter includes only resolved threads. */
  expandDone?: boolean;
  /** Filter context and actions for the rich empty state when filters hide every thread. */
  emptyState?: CompactRoomEmptyStateConfig;
};

// A section's header among the cards' rows; no event ID starts with it.
const SECTION_ROW_PREFIX = 'section:';
const sectionRowKey = (id: CompactThreadSectionId): string => `${SECTION_ROW_PREFIX}${id}`;
const sectionOfRow = (key: string): CompactThreadSectionId | undefined =>
  key.startsWith(SECTION_ROW_PREFIX)
    ? (key.slice(SECTION_ROW_PREFIX.length) as CompactThreadSectionId)
    : undefined;

export function CompactRoomView({
  room,
  threadRootIds,
  threadRecordMap,
  onThreadClick,
  compactRoomScrollStateRef,
  focusRequest,
  indexPending,
  focusScope,
  countsSettled = false,
  filterScopeKey = '',
  ignoredFilter,
  listTimeBandsEnabled = false,
  filterBarShown = false,
  sectionsNow,
  columnsMode = false,
  expandDone = false,
  emptyState,
}: CompactRoomViewProps) {
  const { t } = useTranslation();
  const viewRef = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<ThreadActionsMenuState>();
  // While the reader points at or focuses a card, or has a card's menu open, the cards keep
  // their order so none moves under the pointer; the new order applies afterwards.
  const { pointerInside, ...pointerHandlers } = usePointerOverCards();
  const [focusInside, setFocusInside] = useState(false);
  const focusHeld =
    focusInside &&
    document.activeElement !== viewRef.current &&
    !document.activeElement?.hasAttribute('data-compact-room-view') &&
    !!viewRef.current?.contains(document.activeElement);
  const orderHeld = pointerInside || focusHeld || !!menu;
  const pinning = useThreadPinning(room);
  const pinnedRootIds = useMemo(
    () => threadRootIds.filter((rootId) => pinning.pinnedEventIds.includes(rootId)),
    [pinning.pinnedEventIds, threadRootIds]
  );
  const [sectionsChoice, updateSectionsChoice] = useAtom(
    useMemo(() => getCompactRoomSectionsAtom(room.myUserId ?? ''), [room.myUserId])
  );
  const sectionResult = useCompactThreadSections({
    room,
    now: sectionsNow,
    threadRootIds,
    threadRecordMap,
    pinnedRootIds,
    sectionOrder: sectionsChoice.order,
  });
  const threadSections = sectionResult?.sections;
  const needsYouActivityTs = sectionResult?.needsYouActivityTs;
  const { roomId } = room;
  const shownRef = useRef<{
    roomId: string;
    filterScopeKey: string;
    sections: CompactThreadSection[] | undefined;
    rows: string[];
  }>(undefined);
  const heldSections = useMemo(() => {
    const shown = shownRef.current;
    // Sections start live when entering from flat, from another room, or after a filter change.
    return orderHeld &&
      threadSections &&
      shown?.roomId === roomId &&
      shown.filterScopeKey === filterScopeKey &&
      shown.sections
      ? step(shown.sections, threadSections, true, sectionsChoice.order)
      : threadSections;
  }, [orderHeld, roomId, sectionsChoice.order, filterScopeKey, threadSections]);
  const doneForcedOpen = Boolean(heldSections && expandDone);
  const folded = useMemo(
    () =>
      doneForcedOpen ? sectionsChoice.folded.filter((id) => id !== 'done') : sectionsChoice.folded,
    [doneForcedOpen, sectionsChoice.folded]
  );
  const toggleFold = useCallback(
    (id: CompactThreadSectionId) => updateSectionsChoice({ type: 'TOGGLE_FOLD', id }),
    [updateSectionsChoice]
  );
  const reorderSections = useCallback(
    (order: CompactThreadSectionId[]) => updateSectionsChoice({ type: 'REORDER_SECTIONS', order }),
    [updateSectionsChoice]
  );
  // In sections, the list's rows are each section's header and, unless it is folded, its cards.
  const listedRows = useMemo(
    () =>
      heldSections
        ? heldSections.flatMap(({ id, rootIds }) => [
            sectionRowKey(id),
            ...(folded.includes(id) ? [] : rootIds),
          ])
        : threadRootIds,
    [folded, heldSections, threadRootIds]
  );
  const holdFlat = orderHeld && !heldSections;
  const shownRows = useMemo(() => {
    const shown = shownRef.current;
    if (!holdFlat || shown?.roomId !== roomId) return listedRows;
    // Flat is one headerless group. On leaving Sections, only cards visible after folding survive.
    const id = 'flat';
    const [flat] = step([{ id, rootIds: shown.rows }], [{ id, rootIds: listedRows }], true, [id]);
    return flat!.rootIds;
  }, [holdFlat, listedRows, roomId]);
  useLayoutEffect(() => {
    shownRef.current = { roomId, filterScopeKey, sections: heldSections, rows: shownRows };
  }, [heldSections, roomId, shownRows, filterScopeKey]);

  const columnsShown = Boolean(columnsMode && heldSections && threadRootIds.length > 0);
  const bandNow = useTimeBandNow(Boolean(heldSections) || listTimeBandsEnabled);
  const pins = useMemo(() => new Set(pinnedRootIds), [pinnedRootIds]);
  const groupDescriptors = useMemo(() => {
    if (heldSections) {
      return compactSectionBlockGroups(heldSections, folded, pins, needsYouActivityTs, bandNow);
    }
    return compactListBlockGroups(
      shownRows,
      pins,
      (id) => {
        const record = threadRecordMap.get(id);
        return record && getThreadRecordActivityTs(record);
      },
      listTimeBandsEnabled ? bandNow : undefined
    );
  }, [
    bandNow,
    folded,
    heldSections,
    listTimeBandsEnabled,
    needsYouActivityTs,
    pins,
    shownRows,
    threadRecordMap,
  ]);
  const groups = useMemo(
    () => Object.fromEntries(groupDescriptors.map(({ key, rootIds }) => [key, rootIds])),
    [groupDescriptors]
  );
  const bandBeforeId = useMemo(() => {
    const needsYou = columnsShown && heldSections?.find(({ id }) => id === 'needsYou');
    return needsYou && needsYouActivityTs
      ? buildTimeBandBeforeIdMap(
          needsYou.rootIds,
          pins,
          (id) => needsYouActivityTs.get(id),
          bandNow
        )
      : undefined;
  }, [bandNow, columnsShown, heldSections, needsYouActivityTs, pins]);
  const activeCardIds = useMemo(() => Object.values(groups).flat(), [groups]);
  const unreachable = useHomeserverUnreachable(room.client);
  const { canToggle, setResolved, unsnooze, updatingThreadRootIds, error } =
    useToggleThreadResolution(room);
  const menuRef = useRef<ThreadActionsMenuState>(undefined);
  const openMenu = useCallback((nextMenu: ThreadActionsMenuState) => {
    menuRef.current = nextMenu;
    setMenu(nextMenu);
  }, []);
  const closeMenu = (selectedMenu: ThreadActionsMenuState, nextIgnored?: boolean) => {
    if (menuRef.current !== selectedMenu) return;
    menuRef.current = undefined;
    setMenu(undefined);
    if (
      nextIgnored !== undefined &&
      focusBesideHiddenIgnoredCard(viewRef.current, selectedMenu.rootId, ignoredFilter, nextIgnored)
    ) {
      return;
    }
    const trigger = selectedMenu.trigger?.isConnected
      ? selectedMenu.trigger
      : findCompactCard(viewRef.current, selectedMenu.rootId);
    (trigger ?? viewRef.current?.querySelector<HTMLElement>('[data-compact-room-view]'))?.focus();
  };
  useLayoutEffect(() => {
    if (menuRef.current === undefined) return;
    menuRef.current = undefined;
    setMenu(undefined);
  }, [room.roomId]);
  // Each header counts its section's threads now: one that a held order still shows after it
  // emptied counts none until the order is let go.
  const sectionCounts = useMemo(
    () => new Map((threadSections ?? []).map(({ id, rootIds }) => [id, rootIds.length] as const)),
    [threadSections]
  );
  const bucketMotion = useWorkflowBucketMotion({
    scopeKey: `${roomId}|${columnsShown ? 'columns' : heldSections ? 'group' : 'list'}|${filterScopeKey}`,
    counts: sectionCounts,
    countsSettled,
  });

  // A fully stable click handler keeps the memoized cards from re-rendering
  // when unrelated threads update; the per-thread summary text and the latest
  // onThreadClick are resolved through refs at click time.
  const viewModelByRootRef = useRef<ReadonlyMap<string, CompactThreadCardViewModel>>(new Map());
  const onThreadClickRef = useRef(onThreadClick);
  const setResolvedRef = useRef(setResolved);
  const unsnoozeRef = useRef(unsnooze);
  const setPinnedRef = useRef(pinning.setPinned);
  useLayoutEffect(() => {
    onThreadClickRef.current = onThreadClick;
    setResolvedRef.current = setResolved;
    unsnoozeRef.current = unsnooze;
    setPinnedRef.current = pinning.setPinned;
  });
  const handleCardClick = useCallback((clickedThreadRootId: string) => {
    const viewModel = viewModelByRootRef.current.get(clickedThreadRootId);
    onThreadClickRef.current(clickedThreadRootId, viewModel?.recentThreadSummaryText);
  }, []);
  const handleSetResolved = useCallback((threadRootId: string, resolved: boolean) => {
    void setResolvedRef.current(threadRootId, resolved);
  }, []);
  const handleUnsnooze = useCallback((threadRootId: string) => {
    void unsnoozeRef.current?.(threadRootId);
  }, []);
  const handlePin = useCallback((threadRootId: string, pinned: boolean) => {
    void setPinnedRef.current(threadRootId, !pinned);
  }, []);
  const restoreListFocus = useCallback(() => {
    viewRef.current
      ?.querySelector<HTMLElement>('[data-compact-room-view]')
      ?.focus({ preventScroll: true });
  }, []);

  // On a focused card, the keys that resolve the open thread resolve or reopen the card's, and
  // the focus moves on to the next card: under a filter, either may take the card off the list.
  useShortcut('resolveThread', () => {
    const card = focusedCompactCard(viewRef.current);
    const rootId = card?.dataset.threadRootId;
    const viewModel = rootId === undefined ? undefined : viewModelByRootRef.current.get(rootId);
    if (!card || !rootId || !viewModel) return false;
    const fixed =
      !canToggle ||
      pinning.pinnedEventIds.includes(rootId) ||
      !isConfirmedMatrixEventId(rootId) ||
      updatingThreadRootIds.has(rootId);
    if (fixed) return true;
    if (activeCardIds.length > 1) {
      focusCardBeside(viewRef.current, rootId, activeCardIds.at(-1) === rootId ? -1 : 1);
    }
    handleSetResolved(rootId, !viewModel.isResolved);
    return true;
  });

  useEffect(() => {
    if (error) {
      // eslint-disable-next-line no-console
      console.error('[CompactRoomView] Resolve failed:', error);
    }
  }, [error]);

  const menuModel =
    menu?.roomId === room.roomId
      ? (viewModelByRootRef.current.get(menu.rootId) ?? menu.viewModel)
      : undefined;
  const resolveLabel = t('thread.resolve');
  const reopenLabel = t('threadActions.reopen');
  const snoozeLabel = t('thread.snooze');
  const unsnoozeLabel = t('thread.unsnooze');
  const renderCard = (
    viewModel: CompactThreadCardViewModel,
    scrollRootRef: RefObject<HTMLDivElement | null>
  ) => {
    const rootId = viewModel.id.threadRootId;
    const pinned = pinning.pinnedEventIds.includes(rootId);
    const actions = getCompactCardRowActions({
      rootId,
      isResolved: viewModel.isResolved,
      pinned,
      canToggle,
      canPin: pinning.canPin,
      resolving: updatingThreadRootIds.has(rootId),
      pinning: pinning.updating,
      menuOpen: menu?.rootId === rootId,
    });
    return (
      <CompactThreadCardRow
        key={rootId}
        room={room}
        scrollRootRef={scrollRootRef}
        viewModel={viewModel}
        threadRecord={threadRecordMap.get(rootId)}
        ignoredFilter={ignoredFilter}
        pinned={pinned}
        {...actions}
        menuOpen={menu?.rootId === rootId && !!menuModel}
        resolveLabel={resolveLabel}
        reopenLabel={reopenLabel}
        snoozeLabel={snoozeLabel}
        unsnoozeLabel={unsnoozeLabel}
        onThreadClick={handleCardClick}
        onSetResolved={handleSetResolved}
        onUnsnooze={handleUnsnooze}
        onPin={handlePin}
        onOpenMenu={openMenu}
      />
    );
  };

  const sharedInteractionProps = {
    style: overlay.overviewInsetStop,
    'data-order-held': orderHeld || undefined,
    ...pointerHandlers,
    // Keyboard focus only: a card a mouse click left focused does not hold the order.
    onFocus: (event: React.FocusEvent<HTMLDivElement>) =>
      setFocusInside(isKeyboardFocus(event.target)),
    onBlur: (event: React.FocusEvent<HTMLDivElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget)) setFocusInside(false);
    },
  };

  return (
    <Box ref={viewRef} className={css.Host}>
      {columnsShown && heldSections ? (
        <CompactRoomColumnsBody
          room={room}
          sections={heldSections}
          bandBeforeId={bandBeforeId}
          folded={folded}
          fullOrder={sectionsChoice.order}
          sectionCounts={sectionCounts}
          bucketMotion={bucketMotion}
          threadRecordMap={threadRecordMap}
          memory={compactRoomScrollStateRef.current}
          focusRequest={focusRequest}
          pinError={!!pinning.error}
          viewModelByRootRef={viewModelByRootRef}
          boardProps={sharedInteractionProps}
          fixedDone={doneForcedOpen}
          onToggleFold={toggleFold}
          onReorder={reorderSections}
          renderCard={renderCard}
        />
      ) : (
        <CompactRoomVerticalBody
          room={room}
          groups={groups}
          groupDescriptors={groupDescriptors}
          folded={folded}
          sectionCounts={sectionCounts}
          bucketMotion={bucketMotion}
          shownRows={shownRows}
          pinnedRootIds={pinnedRootIds}
          threadRootIds={threadRootIds}
          threadRecordMap={threadRecordMap}
          memory={compactRoomScrollStateRef.current}
          focusRequest={focusRequest}
          focusScope={focusScope}
          filterBarShown={filterBarShown}
          indexPending={indexPending}
          unreachable={unreachable}
          menuProtectedId={menu?.roomId === roomId ? menu.rootId : undefined}
          pinError={!!pinning.error}
          emptyState={emptyState}
          canToggle={canToggle}
          updatingThreadRootIds={updatingThreadRootIds}
          viewModelByRootRef={viewModelByRootRef}
          listProps={sharedInteractionProps}
          scrollbarClassName={overlay.Scrollbar}
          sectionRowKey={sectionRowKey}
          sectionOfRow={sectionOfRow}
          fixedDone={doneForcedOpen}
          onToggleFold={toggleFold}
          onThreadClick={onThreadClick}
          onSetResolved={handleSetResolved}
          onRestoreFocus={restoreListFocus}
          renderCard={renderCard}
        />
      )}
      <ThreadCardDetails room={room} listRef={viewRef} menuOpen={!!menu} />
      {menu && menuModel && (
        <Suspense fallback={null}>
          <ThreadActionsMenu
            key={`${room.roomId}:${menu.rootId}:${menu.initialDialog ?? ''}`}
            room={room}
            rootId={menu.rootId}
            threadRecord={threadRecordMap.get(menu.rootId)}
            summaryText={menuModel.primarySummaryText}
            anchor={menu.anchor}
            initialDialog={menu.initialDialog}
            onClose={(nextIgnored) => closeMenu(menu, nextIgnored)}
            onOpenThread={() => {
              if (menuRef.current !== menu) return;
              menuRef.current = undefined;
              setMenu(undefined);
              handleCardClick(menu.rootId);
            }}
          />
        </Suspense>
      )}
    </Box>
  );
}
