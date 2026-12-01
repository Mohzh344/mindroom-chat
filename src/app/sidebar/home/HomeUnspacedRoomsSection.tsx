import type { MouseEventHandler } from 'react';
import classNames from 'classnames';
import type { Room } from 'matrix-js-sdk';
import { useTranslation } from 'react-i18next';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import {
  getRoomNotificationMode,
  useRoomsNotificationPreferencesContext,
} from '../../matrix/hooks/useRoomsNotificationPreferences';
import { getHomeRoomPath } from '../../routes/pathUtils';
import { NavCategory } from '../../ui/nav/NavItem';
import type { useNavVirtualizer } from '../../ui/nav/navScrollMemory';
import { VirtualTile } from '../../ui/VirtualTile';
import { RoomNavItem } from '../room-nav/RoomNavItem';
import { getRoomActivityTimestamp } from '../room-nav/roomActivity';
import { HOME_ROOM_LIST, type RoomOrder } from '../room-nav/roomOrder';
import {
  SortableRoomList,
  SortableRoomRow,
  useRoomSectionDrop,
} from '../room-nav/SortableRoomList';
import { SubRoomRows, type SubRoomTree } from '../room-nav/SubRoomRows';
import * as spaceSectionCss from '../space/SpaceRoomSection.css';
import { type HomeAddRoomsMenu, HomeAddRoomsRow, HomeSectionHeader } from './HomeSectionChrome';

type HomeUnspacedRoomsSectionProps = {
  roomsCategoryId: string;
  roomsClosed: boolean;
  listedRoomIds: string[];
  shownRoomIds: string[];
  selectedRoomId: string | undefined;
  tree: SubRoomTree;
  roomOrder: Pick<RoomOrder, 'mode' | 'save' | 'showTimes'>;
  virtualizer: ReturnType<typeof useNavVirtualizer<HTMLDivElement, Element>>;
  addRoomsMenu: HomeAddRoomsMenu;
  onCategoryClick: MouseEventHandler<HTMLElement>;
  roomPath: (roomId: string) => string;
};

/** Home's unspaced Rooms section, registered as a droppable boundary inside Home's SortableRoomGroup. */
export function HomeUnspacedRoomsSection({
  roomsCategoryId,
  roomsClosed,
  listedRoomIds,
  shownRoomIds,
  selectedRoomId,
  tree,
  roomOrder,
  virtualizer,
  addRoomsMenu,
  onCategoryClick,
  roomPath,
}: HomeUnspacedRoomsSectionProps) {
  const client = useMatrixClient();
  const { t } = useTranslation();
  const { className: sectionDropClassName, ...sectionDropProps } =
    useRoomSectionDrop(HOME_ROOM_LIST);
  const notificationPreferences = useRoomsNotificationPreferencesContext();
  const rowProps = (room: Room) => ({
    room,
    linkPath: roomPath(room.roomId),
    selected: room.roomId === selectedRoomId,
    notificationMode: getRoomNotificationMode(notificationPreferences, room.roomId),
    activityTimestamp: roomOrder.showTimes
      ? getRoomActivityTimestamp(room) || undefined
      : undefined,
  });
  const renderSubRoom = (room: Room) => <RoomNavItem {...rowProps(room)} subRoom />;

  return (
    <NavCategory
      data-testid="room-nav-category"
      {...sectionDropProps}
      className={classNames(sectionDropClassName, spaceSectionCss.SpaceSectionNode)}
      data-depth="0"
      data-expanded={!roomsClosed || listedRoomIds.length > 0 ? 'true' : undefined}
    >
      <HomeSectionHeader
        label={t('nav.rooms')}
        categoryId={roomsCategoryId}
        closed={roomsClosed}
        roomIds={shownRoomIds}
        selectedRoomId={selectedRoomId}
        onCategoryClick={onCategoryClick}
        addAction={{
          label: t('featureUi.homeNav.addRooms'),
          hasMenu: true,
          menuOpen: addRoomsMenu.source === 'header',
          onClick: addRoomsMenu.openFromHeader,
        }}
      />
      <SortableRoomList
        listId={HOME_ROOM_LIST}
        roomIds={listedRoomIds}
        onReorder={roomOrder.save}
        reorderDisabled={roomOrder.mode === 'recent'}
      >
        <div style={{ position: 'relative', height: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map((item) => {
            const roomId = listedRoomIds[item.index];
            const room = client.getRoom(roomId);
            if (!room) return null;
            return (
              <VirtualTile
                // By room, so a row's open prompt stays with its room when the list shifts.
                key={roomId}
                virtualItem={item}
                ref={virtualizer.measureElement}
              >
                <SortableRoomRow {...rowProps(room)} />
                {!roomsClosed && (
                  <SubRoomRows
                    parent={room}
                    tree={tree}
                    renderRoom={renderSubRoom}
                    previewPath={getHomeRoomPath}
                  />
                )}
              </VirtualTile>
            );
          })}
        </div>
      </SortableRoomList>
      {!roomsClosed && <HomeAddRoomsRow addRoomsMenu={addRoomsMenu} />}
    </NavCategory>
  );
}

/** The existing Add rooms row doubles as the Rooms drop target when there are no unspaced rooms. */
export function HomeEmptyRoomsDropZone({ addRoomsMenu }: { addRoomsMenu: HomeAddRoomsMenu }) {
  const sectionDrop = useRoomSectionDrop(HOME_ROOM_LIST);
  return (
    <div {...sectionDrop}>
      <HomeAddRoomsRow addRoomsMenu={addRoomsMenu} />
    </div>
  );
}
