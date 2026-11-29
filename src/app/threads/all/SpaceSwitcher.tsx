import { useEffect, useRef, useState } from 'react';
import { IconChevronDown } from '@tabler/icons-react';
import { FocusTrap } from 'focus-trap-react';
import { config, Icon, Icons, Text, type RectCords } from 'folds';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { stopPropagation } from '../../lib/keyboard';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useMediaAuthentication } from '../../matrix/hooks/useMediaAuthentication';
import { getCanonicalAliasOrRoomId } from '../../matrix/matrix';
import { getRoomAvatarUrl } from '../../matrix/room';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { roomToParentsAtom } from '../../matrix/state/roomToParents';
import { getSpaceThreadsPath, matchesIndexPath } from '../../routes/pathUtils';
import { useIsAllThreadsPassive } from './allThreadsPassiveContext';
import { ownDirectionLine, PopOut, revealDirectionControls } from '../../ui/directional';
import { Menu, MenuItem } from '../../ui/glass/GlassPrimitives';
import { iconSizeStyle } from '../../ui/iconSize';
import { SpaceAvatar } from '../../avatars/SpaceAvatar';
import { HOME_PATH, THREADS_PATH } from '../../routes/paths';
import type { AllThreadsScope } from './roomCatalog';
import { useShownSidebarItems } from '../../navigation/sidebarSpaces';
import { getOrderedSpaceEntries } from '../../navigation/spaceRoomSections';
import * as css from './SpaceThreads.css';

type SpaceSwitcherProps = {
  scope: AllThreadsScope;
  title: string;
  avatarSrc?: string;
};

export function SpaceSwitcherProfile({ scope, title, avatarSrc }: SpaceSwitcherProps) {
  const space = scope.kind === 'space' ? scope.space : undefined;
  return (
    <>
      {space ? (
        <SpaceAvatar roomId={space.roomId} name={title} src={avatarSrc} />
      ) : (
        <Icon size="400" src={Icons.Thread} aria-hidden="true" />
      )}
      <Text size="H4" truncate {...ownDirectionLine}>
        {title}
      </Text>
    </>
  );
}

export function SpaceSwitcher({ scope, title, avatarSrc }: SpaceSwitcherProps) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const mobile = useScreenSizeContext() === ScreenSize.Mobile;
  const space = scope.kind === 'space' ? scope.space : undefined;
  const everythingPath =
    mobile || matchesIndexPath(pathname, THREADS_PATH) ? THREADS_PATH : HOME_PATH;
  const onEverythingPage = matchesIndexPath(pathname, everythingPath);
  const everythingLabel = t('allThreads.everything');
  const profile = <SpaceSwitcherProfile scope={scope} title={title} avatarSrc={avatarSrc} />;
  const authenticated = useMediaAuthentication();
  const joinedRoomIds = useAtomValue(allRoomsAtom);
  const roomToParents = useAtomValue(roomToParentsAtom);
  const { railSpaceIds, joinedSpaces } = useShownSidebarItems();
  const [anchor, setAnchor] = useState<RectCords>();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const passive = useIsAllThreadsPassive();
  const refocusRef = useRef(false);
  const open = anchor !== undefined;

  useEffect(() => {
    if (passive || anchor || !refocusRef.current) return;
    refocusRef.current = false;
    buttonRef.current?.focus();
  }, [anchor, passive]);

  if (joinedSpaces.size === 0) return profile;

  const label = t('spaceThreads.header.switchSpace');
  const radioRow = (spaceId?: string, depth = 0) => {
    const isEverything = spaceId === undefined;
    const room = isEverything ? null : mx.getRoom(spaceId);
    if (!isEverything && !room) return null;
    const name = room ? revealDirectionControls(room.name || room.roomId) : everythingLabel;
    const checked = isEverything ? scope.kind === 'all' : spaceId === space?.roomId;
    // Everything is checked on mobile Home, but its destination there is /threads/.
    const atDestination = isEverything ? onEverythingPage : checked;
    const indent = Math.min(depth, 3) * 16;
    return (
      <MenuItem
        key={spaceId}
        role="menuitemradio"
        aria-checked={checked}
        size="300"
        radii="300"
        variant="Surface"
        fill={checked ? 'Soft' : 'None'}
        style={
          indent > 0 ? { paddingInlineStart: `calc(${config.space.S200} + ${indent}px)` } : undefined
        }
        before={
          room ? (
            <SpaceAvatar
              roomId={room.roomId}
              name={name}
              src={getRoomAvatarUrl(mx, room, 64, authenticated)}
              compact
              alt=""
            />
          ) : (
            <Icon size="200" src={Icons.Thread} aria-hidden="true" />
          )
        }
        after={checked ? <Icon size="50" src={Icons.Check} /> : undefined}
        onClick={() => {
          if (isEverything || atDestination) refocusRef.current = atDestination;
          setAnchor(undefined);
          if (!atDestination)
            void navigate(
              isEverything
                ? everythingPath
                : getSpaceThreadsPath(getCanonicalAliasOrRoomId(mx, spaceId))
            );
        }}
        data-space-switcher-option={spaceId}
      >
        <Text size="T300" truncate style={{ flexGrow: 1 }} {...ownDirectionLine}>
          {name}
        </Text>
      </MenuItem>
    );
  };

  return (
    <PopOut
      anchor={anchor}
      position="Bottom"
      align="Start"
      offset={4}
      content={
        open ? (
          <FocusTrap
            focusTrapOptions={{
              initialFocus: () =>
                menuRef.current?.querySelector<HTMLElement>('[aria-checked="true"]') ??
                menuRef.current?.querySelector<HTMLElement>('[role="menuitemradio"]') ??
                false,
              returnFocusOnDeactivate: false,
              onDeactivate: () => setAnchor(undefined),
              escapeDeactivates: (event) => {
                refocusRef.current = true;
                return stopPropagation(event);
              },
              clickOutsideDeactivates: true,
            }}
          >
            <Menu
              ref={menuRef}
              role="menu"
              aria-label={label}
              className={css.SpaceSwitcherMenu}
              data-space-switcher-menu="true"
            >
              <div className={css.SpaceSwitcherScroll}>
                {radioRow()}
                {/* Read while open so renamed (sub)spaces have fresh names and order. */}
                {getOrderedSpaceEntries(mx, railSpaceIds, joinedRoomIds, roomToParents).map(
                  ({ spaceId, depth }) => radioRow(spaceId, depth)
                )}
              </div>
            </Menu>
          </FocusTrap>
        ) : null
      }
    >
      <button
        ref={buttonRef}
        type="button"
        className={css.SpaceSwitcherButton}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${title}, ${label}`}
        data-space-switcher-button="true"
        onClick={(event) =>
          setAnchor(open ? undefined : event.currentTarget.getBoundingClientRect())
        }
      >
        {profile}
        <IconChevronDown
          stroke={1.8}
          aria-hidden="true"
          style={{ ...iconSizeStyle(16), flexShrink: 0 }}
        />
      </button>
    </PopOut>
  );
}
