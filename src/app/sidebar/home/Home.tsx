import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import classNames from 'classnames';
import { Box, Icon, Icons, Text } from 'folds';
import { useAtom } from 'jotai';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  RelationType,
  RoomEvent,
  RoomStateEvent,
  type MatrixEvent,
  type Room,
  type RoomEventHandlerMap,
  type RoomState,
} from 'matrix-js-sdk';
import { PageNav, PageNavContent } from '../../ui/page/Page';
import { makeNavCategoryId } from '../../ui/nav/closedNavCategories';
import { NavCategory, NavEmptyLayout, NavItem, NavLink } from '../../ui/nav/NavItem';
import { JoinAddressPrompt } from '../../rooms/join/JoinAddressPrompt';
import { getJoinedHomeRoomPath } from '../../rooms/join/joinAddress';
import { SortableRoomGroup } from '../room-nav/SortableRoomList';
import { useMDirectContent } from '../../matrix/state/mDirectList';
import { mergeSearchRoomSources } from '../../matrix/state/useSpaceSearchRooms';
import { useDirectRooms } from '../direct/useDirectRooms';
import { useRoomListShortcuts } from '../useRoomListShortcuts';
import { useForceUpdate } from '../../lib/hooks/useForceUpdate';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import {
  useStateEventCallback,
  type StateEventCallback,
} from '../../matrix/hooks/useStateEventCallback';
import { isAgentTrustStateEvent } from '../../matrix/protocol/agentRoomState';
import { StateEvent } from '../../matrix/types/room';
import {
  useCreateSpaceModalState,
  useOpenCreateSpaceModal,
} from '../../navigation/useCreateSpaceModal';
import { useSelectedRoom } from '../../navigation/useSelectedRoom';
import { useHomeCreateSelected } from '../../routes/useHomeSelected';
import { useNavToActivePathMapper } from '../../routes/useNavToActivePathMapper';
import { makeNavScrollMemoryKey, useNavVirtualizer } from '../../ui/nav/navScrollMemory';
import { useRoomsNotificationPreferencesContext } from '../../matrix/hooks/useRoomsNotificationPreferences';
import { getCanonicalAliasOrRoomId } from '../../matrix/matrix';
import { ThreadNavCategory } from '../threads/ThreadNavCategory';
import { RecentlyOpenedNavCategory } from '../threads/RecentlyOpenedNavCategory';
import { CommandPaletteSearchField } from '../../command-palette/CommandPaletteSearchField';
import * as searchFieldCss from '../../ui/SearchField.css';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { getHomeCreatePath, getHomeRoomPath } from '../../routes/pathUtils';
import { THREADS_PATH } from '../../routes/paths';
import { useOfferedRailButtons, useRailButtons } from '../../settings/railButtons';
import { type RenderedSpaceRoomSection, SpaceRoomSection } from '../space/SpaceRoomSection';
import * as spaceSectionCss from '../space/SpaceRoomSection.css';
import { useHomeAgents } from './homeAgents';
import { HomeAgentsSection, HomeDirectSection } from './HomeDirectAndAgentSections';
import {
  getExpandedHomeDirectSectionsAtom,
  HOME_AGENTS_CATEGORY_ID,
  HOME_DIRECT_CATEGORY_ID,
} from '../../ui/nav/homeExpandedDirectSections';
import {
  selectRenderedAgents,
  selectRenderedDirectRooms,
  splitHomeDirectSections,
} from './homeDirectSections';
import {
  HomeActionRowContent,
  HomeEmptyRoomAction,
  HomeNewSpaceRow,
  useHomeAddRoomsMenu,
} from './HomeSectionChrome';
import * as homeSectionsCss from './HomeSections.css';
import { HomeHeader } from './HomeHeader';
import { useHomeRoomSections } from './useHomeRoomSections';
import { HomeEmptyRoomsDropZone, HomeUnspacedRoomsSection } from './HomeUnspacedRoomsSection';

const ROOM_ROW_HEIGHT = 36;
const homePinMode = (section: RenderedSpaceRoomSection): 'toggle' | undefined =>
  section.ancestorSpaceIds.length > 0 ? 'toggle' : undefined;

/** Tracks mutable DM membership, summary, timeline ordering, and router-roster updates for Direct vs Agents. */
const useDirectSectionMetaVersion = (
  directRooms: readonly Room[],
  topAgentDmRoomIdRef: RefObject<string | undefined>
): number => {
  const mx = useMatrixClient();
  const [version, bump] = useForceUpdate();
  const directIds = useMemo(() => new Set(directRooms.map((room) => room.roomId)), [directRooms]);
  const directIdsRef = useRef<ReadonlySet<string>>(directIds);
  useLayoutEffect(() => {
    directIdsRef.current = directIds;
  }, [directIds]);

  const onStateEvent = useCallback<StateEventCallback>(
    (event, roomState) => {
      const roomId = roomState?.roomId ?? event.getRoomId();
      if (!roomId || !directIdsRef.current.has(roomId)) return;
      const type = event.getType();
      if (type === (StateEvent.RoomMember as string) || isAgentTrustStateEvent(type)) bump();
    },
    [bump]
  );
  useStateEventCallback(mx, onStateEvent);

  useEffect(() => {
    const onMembers = (_event?: MatrixEvent, roomState?: RoomState) => {
      if (!roomState?.roomId || directIdsRef.current.has(roomState.roomId)) bump();
    };
    const onTimeline: RoomEventHandlerMap[RoomEvent.Timeline] = (
      event,
      room,
      toStartOfTimeline,
      _removed,
      data
    ) => {
      if (!room || toStartOfTimeline || !data.liveEvent || !directIdsRef.current.has(room.roomId))
        return;
      if (event.isState() || event.getRelation()?.rel_type === RelationType.Replace) return;
      if (room.roomId === topAgentDmRoomIdRef.current) return;
      bump();
    };
    const hasClientEvents = typeof mx.on === 'function' && typeof mx.removeListener === 'function';
    if (hasClientEvents) {
      mx.on(RoomStateEvent.Members, onMembers);
      mx.on(RoomEvent.Timeline, onTimeline);
    }
    const summaryRooms: Room[] = [];
    directRooms.forEach((room) => {
      if (typeof room.on === 'function' && typeof room.removeListener === 'function') {
        room.on(RoomEvent.Summary, bump);
        summaryRooms.push(room);
      }
    });
    return () => {
      if (hasClientEvents) {
        mx.removeListener(RoomStateEvent.Members, onMembers);
        mx.removeListener(RoomEvent.Timeline, onTimeline);
      }
      summaryRooms.forEach((room) => room.removeListener(RoomEvent.Summary, bump));
    };
  }, [mx, directRooms, topAgentDmRoomIdRef, bump]);

  return version;
};

/** The Home navigation: rooms, space sections, direct messages, agents, threads, and recently opened. */
export function Home() {
  const client = useMatrixClient();
  const { t } = useTranslation();
  const navigate = useNavigate();
  const listScrollRef = useRef<HTMLDivElement>(null);
  // On a phone, opening the list keeps the remembered room for the next visit.
  useNavToActivePathMapper('home', true);
  const notificationPreferences = useRoomsNotificationPreferencesContext();
  const selectedRoomId = useSelectedRoom();
  const createSelected = useHomeCreateSelected();
  // A phone's top bar holds the same field.
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const [joinPrompt, setJoinPrompt] = useState<{ returnFocusTo?: HTMLElement | null } | null>(null);
  const userId = client.getSafeUserId();
  const expandedDirectSectionsAtom = useMemo(
    () => getExpandedHomeDirectSectionsAtom(userId),
    [userId]
  );
  const [expandedIds, toggleExpandedDirectSection] = useAtom(expandedDirectSectionsAtom);
  const showAllDms = expandedIds.has(HOME_DIRECT_CATEGORY_ID);
  const showAllAgents = expandedIds.has(HOME_AGENTS_CATEGORY_ID);

  const {
    allVisibleHomeRooms,
    unspaced,
    closedCategories,
    roomsCategoryId,
    roomsClosed,
    unspacedShownRoomIds,
    tree,
    listedRoomIds,
    roomOrder,
    sections,
    sectionTree,
    shortcutRoomIds,
    onCategoryClick,
    onReorder,
    canMoveRoom,
    onMoveRoom,
  } = useHomeRoomSections(selectedRoomId);
  const directRooms = useDirectRooms();
  const homeAgents = useHomeAgents();
  const mDirect = useMDirectContent();
  const { direct: directTabShown } = useRailButtons();

  const topAgentDmRoomIdRef = useRef<string | undefined>(undefined);
  const dmMetaVersion = useDirectSectionMetaVersion(directRooms, topAgentDmRoomIdRef);
  const { humanDms, agents, agentDmRoomIds } = useMemo(() => {
    void dmMetaVersion;
    return splitHomeDirectSections(directRooms, homeAgents, mDirect);
  }, [directRooms, homeAgents, mDirect, dmMetaVersion]);
  const topAgentDmRoomId = agents[0]?.dmRoom?.roomId;
  useLayoutEffect(() => {
    topAgentDmRoomIdRef.current = topAgentDmRoomId;
  }, [topAgentDmRoomId]);
  const humanDmRoomIds = useMemo(() => humanDms.map((room) => room.roomId), [humanDms]);
  const directClosed = closedCategories.has(HOME_DIRECT_CATEGORY_ID);
  const agentsClosed = closedCategories.has(HOME_AGENTS_CATEGORY_ID);
  const showDirectSection = directRooms.length > 0 || !directTabShown;
  const hasUnspacedRooms = unspaced.length > 0;
  const hasRoomSections = hasUnspacedRooms || sectionTree.length > 0;
  const isEmptyHome = !hasRoomSections && humanDms.length === 0 && agents.length === 0;
  const [pendingCreatedSpaceId, setPendingCreatedSpaceId] = useState<string>();
  const createSpaceModalOpen = useCreateSpaceModalState() !== undefined;
  const readyCreatedSpaceId =
    pendingCreatedSpaceId &&
    !createSpaceModalOpen &&
    !isEmptyHome &&
    sections.some((section) => section.spaceId === pendingCreatedSpaceId)
      ? pendingCreatedSpaceId
      : undefined;
  useEffect(() => {
    const scroll = listScrollRef.current;
    if (!readyCreatedSpaceId || !scroll) return;
    // Sync can replace the empty-state opener before or after the dialog closes. Let the
    // overlay's MutationObserver queue its own focus restoration first, in case the opener survives.
    let cancelled = false;
    queueMicrotask(() => {
      window.setTimeout(() => {
        if (cancelled) return;
        setPendingCreatedSpaceId(undefined);
        const { activeElement, body } = scroll.ownerDocument;
        if (activeElement && activeElement !== body && activeElement.isConnected) return;
        const categoryId = makeNavCategoryId('home', 'space', readyCreatedSpaceId);
        const targets = [
          ...scroll.querySelectorAll<HTMLElement>(
            'button[data-category-id^="home|space|"], [data-home-room-action="new-space"]'
          ),
        ];
        const target =
          targets.find((element) => element.dataset.categoryId === categoryId) ?? targets[0];
        target?.focus({ preventScroll: true });
      }, 0);
    });
    return () => {
      cancelled = true;
    };
  }, [readyCreatedSpaceId]);

  const visibleDirectRooms = useMemo(
    () => selectRenderedDirectRooms(humanDms, selectedRoomId, directClosed, showAllDms),
    [humanDms, selectedRoomId, directClosed, showAllDms]
  );
  const visibleAgents = useMemo(
    () => selectRenderedAgents(agents, selectedRoomId, agentsClosed, showAllAgents),
    [agents, selectedRoomId, agentsClosed, showAllAgents]
  );

  const allShortcutRoomIds = useMemo(
    () =>
      mergeSearchRoomSources(
        shortcutRoomIds,
        visibleDirectRooms.map((room) => room.roomId),
        visibleAgents.flatMap((agent) => (agent.dmRoom ? [agent.dmRoom.roomId] : []))
      ),
    [shortcutRoomIds, visibleDirectRooms, visibleAgents]
  );
  const allMarkReadRoomIds = useMemo(
    () => mergeSearchRoomSources(allVisibleHomeRooms, humanDmRoomIds, agentDmRoomIds),
    [allVisibleHomeRooms, humanDmRoomIds, agentDmRoomIds]
  );

  const homeRoomPath = useCallback(
    (roomId: string) => getHomeRoomPath(getCanonicalAliasOrRoomId(client, roomId)),
    [client]
  );
  useRoomListShortcuts(allShortcutRoomIds, selectedRoomId, homeRoomPath);
  const { createSpace: canCreateSpace } = useOfferedRailButtons();
  const openCreateSpace = useOpenCreateSpaceModal();
  const handleCreateSpace = () => openCreateSpace(undefined, { navigateOnCreate: false });
  const addRoomsMenu = useHomeAddRoomsMenu({
    onCreate: () => void navigate(getHomeCreatePath()),
    onJoin: (opener) => setJoinPrompt({ returnFocusTo: opener }),
    onCreateSpace: canCreateSpace ? handleCreateSpace : undefined,
  });

  // The list reopens where it was left: after a space, or a room or thread that took a phone's
  // whole screen.
  const virtualizer = useNavVirtualizer(makeNavScrollMemoryKey(userId, 'home'), {
    getScrollElement: () => listScrollRef.current,
    count: listedRoomIds.length,
    // A room's tile grows with the sub-rooms under it, so its height goes with the room.
    getItemKey: (index) => listedRoomIds[index] ?? index,
    estimateSize: () => ROOM_ROW_HEIGHT,
    overscan: 10,
  });

  const handleJoinOpen = (roomIdOrAlias: string, viaServers?: string[], eventId?: string) => {
    setJoinPrompt(null);
    void navigate(getJoinedHomeRoomPath(roomIdOrAlias, viaServers, eventId));
  };

  const roomActions = (!hasUnspacedRooms || canCreateSpace) && (
    <NavCategory>
      {!hasUnspacedRooms && <HomeEmptyRoomsDropZone addRoomsMenu={addRoomsMenu} />}
      {canCreateSpace && <HomeNewSpaceRow onCreateSpace={handleCreateSpace} />}
    </NavCategory>
  );

  const emptyRoomActions = (
    <NavCategory>
      {!phone && <CommandPaletteSearchField className={searchFieldCss.NavSearchField} />}
      <HomeEmptyRoomAction
        action="create"
        icon={Icons.Plus}
        label={t('nav.createRoom')}
        selected={createSelected}
        onSelect={() => void navigate(getHomeCreatePath())}
      />
      <HomeEmptyRoomAction
        action="join"
        icon={Icons.Link}
        label={t('sharedUi.joinAddressPrompt.joinARoom')}
        onSelect={() => setJoinPrompt({})}
      />
      {canCreateSpace && (
        <HomeEmptyRoomAction
          action="create-space"
          icon={Icons.SpacePlus}
          label={t('nav.createSpace')}
          onSelect={() =>
            openCreateSpace(undefined, {
              navigateOnCreate: false,
              onCreated: setPendingCreatedSpaceId,
            })
          }
        />
      )}
    </NavCategory>
  );

  return (
    <PageNav label={t('nav.home')}>
      {joinPrompt && (
        <JoinAddressPrompt
          returnFocusTo={joinPrompt.returnFocusTo}
          onOpen={handleJoinOpen}
          onCancel={() => setJoinPrompt(null)}
        />
      )}
      {addRoomsMenu.popover}
      <PageNavContent
        scrollRef={listScrollRef}
        header={
          <HomeHeader
            roomIds={allMarkReadRoomIds}
            sort={hasUnspacedRooms ? roomOrder : undefined}
          />
        }
      >
        {isEmptyHome ? (
          <NavEmptyLayout
            icon={<Icon size="600" src={Icons.Hash} />}
            title={
              <Text size="H5" align="Center">
                {t('nav.noRooms')}
              </Text>
            }
            content={
              <Text size="T300" align="Center">
                {t('nav.noRoomsDescription')}
              </Text>
            }
            options={emptyRoomActions}
          />
        ) : (
          <Box direction="Column" gap="200">
            <NavCategory className={homeSectionsCss.TopNavCategory}>
              {!phone && <CommandPaletteSearchField className={searchFieldCss.NavSearchField} />}
              <NavItem radii="400" variant="Background">
                <NavLink className={homeSectionsCss.AllThreadsLink} to={THREADS_PATH}>
                  <HomeActionRowContent
                    icon={Icons.Thread}
                    label={t('home.recent.allThreads')}
                    quiet={false}
                  />
                </NavLink>
              </NavItem>
            </NavCategory>
            {/* Keep the action rows mounted when the first space appears above them. */}
            <SortableRoomGroup canMoveRoom={canMoveRoom} onMoveRoom={onMoveRoom}>
              {hasRoomSections && (
                <div className={spaceSectionCss.SpaceSectionStack}>
                  {hasUnspacedRooms && (
                    <HomeUnspacedRoomsSection
                      roomsCategoryId={roomsCategoryId}
                      roomsClosed={roomsClosed}
                      listedRoomIds={listedRoomIds}
                      shownRoomIds={unspacedShownRoomIds}
                      selectedRoomId={selectedRoomId}
                      tree={tree}
                      roomOrder={roomOrder}
                      virtualizer={virtualizer}
                      addRoomsMenu={addRoomsMenu}
                      onCategoryClick={onCategoryClick}
                      roomPath={homeRoomPath}
                    />
                  )}
                  {sectionTree.map((node) => (
                    <SpaceRoomSection
                      key={node.section.categoryId}
                      section={node.section}
                      childNodes={node.children}
                      subtreeShownRoomIds={node.subtreeShownRoomIds}
                      spaceId={node.section.spaceId}
                      spaceIdOrAlias={node.section.spaceId}
                      selectedRoomId={selectedRoomId}
                      onCategoryClick={onCategoryClick}
                      onReorder={onReorder}
                      roomPath={getHomeRoomPath}
                      showOverview
                      quietUnread
                      pinMode={homePinMode}
                    />
                  ))}
                </div>
              )}
              {roomActions}
            </SortableRoomGroup>
            <div
              className={classNames(
                spaceSectionCss.SpaceSectionStack,
                homeSectionsCss.SecondarySectionGroup
              )}
            >
              {showDirectSection && (
                <HomeDirectSection
                  visibleRooms={visibleDirectRooms}
                  allRoomIds={humanDmRoomIds}
                  closed={directClosed}
                  selectedRoomId={selectedRoomId}
                  showAll={showAllDms}
                  onToggleShowAll={() => toggleExpandedDirectSection(HOME_DIRECT_CATEGORY_ID)}
                  onCategoryClick={onCategoryClick}
                  homeRoomPath={homeRoomPath}
                  notificationPreferences={notificationPreferences}
                />
              )}
              {agents.length > 0 && (
                <HomeAgentsSection
                  visibleAgents={visibleAgents}
                  totalCount={agents.length}
                  agentDmRoomIds={agentDmRoomIds}
                  closed={agentsClosed}
                  selectedRoomId={selectedRoomId}
                  showAll={showAllAgents}
                  onToggleShowAll={() => toggleExpandedDirectSection(HOME_AGENTS_CATEGORY_ID)}
                  onCategoryClick={onCategoryClick}
                  homeRoomPath={homeRoomPath}
                  notificationPreferences={notificationPreferences}
                />
              )}
              <ThreadNavCategory />
            </div>
          </Box>
        )}
      </PageNavContent>
      <RecentlyOpenedNavCategory />
    </PageNav>
  );
}
