import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type RefObject,
} from 'react';
import { Text } from 'folds';
import { useTranslation } from 'react-i18next';
import type { ThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import { setRoomEventPinned } from '../../event-store/threads/threadPinning';
import { getThreadPrimarySummaryText } from '../../event-store/threads/threadPresentation';
import { MINDROOM_THREAD_TAGS_EVENT } from '../../event-store/threads/threadTags';
import { useInFlightKeys } from '../../lib/hooks/useInFlightKeys';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { PowerLevelsContextProvider, usePowerLevels } from '../../matrix/hooks/usePowerLevels';
import { getRoomStatePermissions } from '../../matrix/room';
import { StateEvent } from '../../matrix/types/room';
import {
  getCrossRoomThreadIndexKey,
  type CrossRoomThreadIndexEntry,
} from '../../threads/cross-room/crossRoomThreadIndex';
import type {
  CompactThreadSection,
  CompactThreadSectionId,
} from '../../threads/overview/compactThreadSections';
import * as compactCss from '../../threads/overview/CompactRoomView.css';
import { LazyThreadActionsMenu, useThreadActionsMenu } from '../overview/CompactThreadActionsMenu';
import { listedTimeBandBlockGroups } from '../overview/compactBlockGroups';
import { useCompactListLayout } from '../overview/useCompactListLayout';
import { setThreadResolved, unsnoozeThread } from '../../threads/tags/useMutateThreadTags';
import type { ScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import { SpaceThreadsColumnsBody } from './SpaceThreadsColumnsBody';
import { SpaceThreadsVerticalBody } from './SpaceThreadsVerticalBody';
import { AllThreadCardRow } from './AllThreadCardRow';
import { useIsAllThreadsPassive } from './allThreadsPassiveContext';
import type { SpaceRoomItem, ThreadRoomItem } from './roomCatalog';
import * as css from './SpaceThreads.css';

function RoomThreadActionsMenu(props: ComponentProps<typeof LazyThreadActionsMenu>) {
  const powerLevels = usePowerLevels(props.room);
  return (
    <PowerLevelsContextProvider value={powerLevels}>
      <LazyThreadActionsMenu {...props} />
    </PowerLevelsContextProvider>
  );
}

const getSpaceRowId = (row: Element): string | undefined => {
  const anchor = row.getAttribute('data-scroll-anchor');
  const roomId = row.getAttribute('data-room-id');
  return anchor ? (roomId ? getCrossRoomThreadIndexKey(roomId, anchor) : anchor) : undefined;
};

export type AllThreadsEmptyKey = 'no-rooms' | 'no-threads' | 'no-matching';

const EMPTY_MESSAGE_KEYS = {
  'no-rooms': 'spaceThreads.empty.noRooms',
  'no-threads': 'spaceThreads.empty.noThreads',
  'no-matching': 'mindroomUi.threads.roomThreadOverview.noThreadsMatchCurrentFilters',
} as const;

export function AllThreadsNotice({
  message,
  loading,
  emptyKey,
}: {
  message: string;
  loading?: boolean;
  emptyKey?: AllThreadsEmptyKey;
}) {
  return (
    <div
      className={compactCss.EmptyState}
      data-space-threads-loading={loading ? 'true' : undefined}
      data-space-threads-empty={emptyKey}
    >
      <Text size="T300" priority="400">
        {message}
      </Text>
    </div>
  );
}

export type AllThreadsListProps = {
  entryKeys: readonly string[];
  entryByKey: ReadonlyMap<string, CrossRoomThreadIndexEntry>;
  sections?: readonly CompactThreadSection[];
  needsYouActivityTs?: ReadonlyMap<string, number>;
  timeBands?: boolean;
  foldedSections: readonly CompactThreadSectionId[];
  expandDone?: boolean;
  sectionOrder?: readonly CompactThreadSectionId[];
  columns?: boolean;
  onToggleSectionFold: (id: CompactThreadSectionId) => void;
  onReorderSections: (order: CompactThreadSectionId[]) => void;
  roomsById: ReadonlyMap<string, SpaceRoomItem & Partial<Pick<ThreadRoomItem, 'badgeLabel'>>>;
  pinnedKeys?: readonly string[];
  showRoomBadge: boolean;
  snoozeNow: number;
  metaVersion: number;
  loadedMembersVersion?: number;
  onRoomMounted?: (roomId: string) => () => void;
  appWide?: boolean;
  showLoading: boolean;
  emptyKey?: AllThreadsEmptyKey;
  scrollMemory: ScrollAnchorMemory;
  scrollMemoryKey: string;
  isSettled: boolean;
  filterScopeKey?: string;
  ignoredFilter?: ThreadFilterState['ignored'];
  onOpenThread: (roomId: string, threadRootId: string) => void;
};

export function AllThreadsList({
  entryKeys,
  entryByKey,
  sections,
  needsYouActivityTs,
  timeBands = false,
  foldedSections: storedFoldedSections,
  expandDone = false,
  sectionOrder,
  columns = false,
  onToggleSectionFold,
  onReorderSections,
  roomsById,
  pinnedKeys,
  showRoomBadge,
  snoozeNow,
  metaVersion,
  loadedMembersVersion = 0,
  onRoomMounted,
  appWide = false,
  showLoading,
  emptyKey,
  scrollMemory,
  scrollMemoryKey,
  isSettled,
  filterScopeKey = '',
  ignoredFilter,
  onOpenThread,
}: AllThreadsListProps) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const doneForcedOpen = Boolean(sections && expandDone);
  const foldedSections = useMemo(
    () =>
      doneForcedOpen ? storedFoldedSections.filter((id) => id !== 'done') : storedFoldedSections,
    [doneForcedOpen, storedFoldedSections]
  );
  const myUserId = mx.getSafeUserId();
  const passive = useIsAllThreadsPassive();
  const scrollRef = useRef<HTMLDivElement>(null);
  const roomsByIdRef = useRef(roomsById);
  useLayoutEffect(() => {
    roomsByIdRef.current = roomsById;
  });

  const permissionsByRoom = useMemo(() => {
    void metaVersion;
    return new Map(
      [...roomsById].map(([roomId, { room }]) => {
        const permissions = getRoomStatePermissions(room);
        return [
          roomId,
          {
            canToggle: permissions.stateEvent(MINDROOM_THREAD_TAGS_EVENT, myUserId),
            canPin: permissions.stateEvent(StateEvent.RoomPinnedEvents, myUserId),
          },
        ];
      })
    );
  }, [metaVersion, myUserId, roomsById]);

  const [resolvingKeys, runResolve] = useInFlightKeys();
  const [pinningRoomIds, runPin] = useInFlightKeys();
  const [pinError, setPinError] = useState(false);

  const runThreadTask = useCallback(
    (roomId: string, rootId: string, resolved?: boolean) => {
      const room = roomsByIdRef.current.get(roomId)?.room;
      if (!room) return;
      const action = resolved === undefined ? 'Unsnooze' : 'Resolve';
      void runResolve(
        getCrossRoomThreadIndexKey(roomId, rootId),
        () =>
          resolved === undefined
            ? unsnoozeThread(mx, room, rootId)
            : setThreadResolved(mx, room, rootId, resolved),
        (err) => {
          // eslint-disable-next-line no-console
          console.error(`[SpaceThreadsList] ${action} failed:`, err);
        }
      );
    },
    [mx, runResolve]
  );

  const handlePin = useCallback(
    (roomId: string, rootId: string, currentlyPinned: boolean) => {
      const room = roomsByIdRef.current.get(roomId)?.room;
      if (!room) return;
      setPinError(false);
      void runPin(
        roomId,
        () => setRoomEventPinned(mx, room, rootId, !currentlyPinned),
        (err) => {
          setPinError(true);
          // eslint-disable-next-line no-console
          console.error('[SpaceThreadsList] Pin failed:', err);
        }
      );
    },
    [mx, runPin]
  );

  const { menu, openMenu, clearMenu, closeMenu } = useThreadActionsMenu({
    listRef: scrollRef,
    listSelector: '[data-space-threads-list]',
    ignoredFilter,
    passive,
  });
  const menuRoom = menu ? roomsById.get(menu.roomId)?.room : undefined;
  useLayoutEffect(() => {
    if (menu && !menuRoom) clearMenu(menu);
  }, [clearMenu, menu, menuRoom]);
  const menuKey = menu ? getCrossRoomThreadIndexKey(menu.roomId, menu.rootId) : undefined;
  const menuEntry = menuKey === undefined ? undefined : entryByKey.get(menuKey);
  const menuSummaryText = menuEntry
    ? getThreadPrimarySummaryText(menuEntry.threadRecord.presentation)
    : menu?.viewModel.primarySummaryText;
  const columnsShown = Boolean(
    columns && sections && !showLoading && !emptyKey && entryKeys.length > 0
  );
  const pins = useMemo(() => new Set(pinnedKeys), [pinnedKeys]);
  // Cross-room List keeps its activity order across rooms, even for pinned threads.
  const flatGroups = useCallback(
    (now: number | undefined) =>
      listedTimeBandBlockGroups(entryKeys, (id) => entryByKey.get(id)?.lastActivityTs, now),
    [entryByKey, entryKeys]
  );
  const { bucketMotion, groupDescriptors, bandBeforeId } = useCompactListLayout({
    countSections: sections,
    countsSettled: isSettled,
    scopeKey: scrollMemoryKey,
    filterScopeKey,
    columnsShown,
    folded: foldedSections,
    pins,
    needsYouActivityTs,
    timeBands,
    flatGroups,
  });
  const spaceCardIdOf = useCallback(
    (card: HTMLElement) =>
      getSpaceRowId(card.closest('[data-scroll-anchor]') ?? card) ?? card.dataset.threadRootId,
    []
  );

  const renderCard = (key: string, rowScrollRef: RefObject<HTMLDivElement | null> = scrollRef) => {
    const entry = entryByKey.get(key);
    const roomItem = entry ? roomsById.get(entry.roomId) : undefined;
    if (!entry || !roomItem) return null;
    const permissions = permissionsByRoom.get(entry.roomId);
    return (
      <AllThreadCardRow
        key={entry.key}
        entry={entry}
        ignoredFilter={ignoredFilter}
        roomItem={roomItem}
        onRoomMounted={onRoomMounted}
        scrollRootRef={rowScrollRef}
        showRoomBadge={showRoomBadge}
        pinned={pins.has(entry.key)}
        canToggle={permissions?.canToggle ?? false}
        canPin={permissions?.canPin ?? false}
        resolving={resolvingKeys.has(entry.key)}
        pinning={pinningRoomIds.has(entry.roomId)}
        menuOpen={Boolean(menuRoom) && menuKey === entry.key}
        passive={passive}
        snoozeNow={snoozeNow}
        metaVersion={metaVersion + loadedMembersVersion}
        onOpenThread={onOpenThread}
        onSetResolved={runThreadTask}
        onUnsnooze={runThreadTask}
        onPin={handlePin}
        onOpenMenu={openMenu}
      />
    );
  };

  return (
    <div ref={scrollRef} className={css.ThreadListHost}>
      {columnsShown && sections ? (
        <SpaceThreadsColumnsBody
          sections={sections}
          bandBeforeId={bandBeforeId}
          bucketMotion={bucketMotion}
          foldedSections={foldedSections}
          sectionOrder={sectionOrder}
          entryByKey={entryByKey}
          scrollMemory={scrollMemory}
          scrollMemoryKey={scrollMemoryKey}
          pinError={pinError}
          cardIdOf={spaceCardIdOf}
          fixedDone={doneForcedOpen}
          onToggleSectionFold={onToggleSectionFold}
          onReorderSections={onReorderSections}
          renderCard={renderCard}
        />
      ) : (
        <SpaceThreadsVerticalBody
          bucketMotion={bucketMotion}
          groupDescriptors={groupDescriptors}
          foldedSections={foldedSections}
          entryByKey={entryByKey}
          roomsById={roomsById}
          scrollMemory={scrollMemory}
          scrollMemoryKey={scrollMemoryKey}
          menuKey={menuKey}
          indexPending={!isSettled}
          pinError={pinError}
          getRowId={getSpaceRowId}
          notice={
            <>
              {showLoading && <AllThreadsNotice message={t('spaceThreads.loading')} loading />}
              {emptyKey && (
                <AllThreadsNotice
                  message={t(
                    appWide && emptyKey === 'no-rooms'
                      ? 'allThreads.empty.noRooms'
                      : appWide && emptyKey === 'no-threads'
                        ? 'threadsPage.noThreads'
                        : EMPTY_MESSAGE_KEYS[emptyKey]
                  )}
                  emptyKey={emptyKey}
                />
              )}
            </>
          }
          fixedDone={doneForcedOpen}
          onToggleSectionFold={onToggleSectionFold}
          renderCard={renderCard}
        />
      )}
      {menu && menuRoom && menuKey !== undefined && (
        <RoomThreadActionsMenu
          key={`${menu.roomId}:${menu.rootId}:${menu.initialDialog ?? ''}`}
          room={menuRoom}
          rootId={menu.rootId}
          threadRecord={menuEntry?.threadRecord}
          summaryText={menuSummaryText}
          anchor={menu.anchor}
          initialDialog={menu.initialDialog}
          onClose={(nextIgnored) => closeMenu(menu, menuKey, nextIgnored)}
          onOpenThread={() => {
            if (clearMenu(menu)) onOpenThread(menu.roomId, menu.rootId);
          }}
        />
      )}
    </div>
  );
}
