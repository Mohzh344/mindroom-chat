import { useEffect, useMemo, useRef, useState } from 'react';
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
import { ownDirectionLine, PopOut } from '../../ui/directional';
import { Menu, MenuItem } from '../../ui/glass/GlassPrimitives';
import { iconSizeStyle } from '../../ui/iconSize';
import { SpaceAvatar } from '../../avatars/SpaceAvatar';
import { HOME_PATH, THREADS_PATH } from '../../routes/paths';
import type { AllThreadsScope } from './roomCatalog';
import { useShownSidebarItems } from '../../navigation/sidebarSpaces';
import { buildSwitchableSpaceItems } from './switchableSpaces';
import * as css from './SpaceThreads.css';

type SpaceSwitcherProps = {
  scope: AllThreadsScope;
  title: string;
  avatarSrc?: string;
};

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
  const profile = (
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
  const authenticated = useMediaAuthentication();
  const joinedRoomIds = useAtomValue(allRoomsAtom);
  const roomToParents = useAtomValue(roomToParentsAtom);
  const { items: sidebarItems, joinedSpaces } = useShownSidebarItems();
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

  const railSpaceIds = useMemo(
    () => sidebarItems.flatMap((item) => (typeof item === 'string' ? [item] : item.content)),
    [sidebarItems]
  );

  if (joinedSpaces.size === 0) return profile;

  // Computed while open so renamed spaces/subspaces always show fresh names and A-Z order.
  const switchableSpaces = open
    ? buildSwitchableSpaceItems(mx, railSpaceIds, joinedRoomIds, roomToParents)
    : [];
  const label = t('spaceThreads.header.switchSpace');
  const handleSelect = (targetSpaceId: string) => {
    if (targetSpaceId === space?.roomId) {
      refocusRef.current = true;
      setAnchor(undefined);
      return;
    }
    setAnchor(undefined);
    void navigate(getSpaceThreadsPath(getCanonicalAliasOrRoomId(mx, targetSpaceId)));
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
                <MenuItem
                  role="menuitemradio"
                  aria-checked={scope.kind === 'all'}
                  size="300"
                  radii="300"
                  variant="Surface"
                  fill={scope.kind === 'all' ? 'Soft' : 'None'}
                  before={<Icon size="200" src={Icons.Thread} aria-hidden="true" />}
                  after={scope.kind === 'all' ? <Icon size="50" src={Icons.Check} /> : undefined}
                  onClick={() => {
                    refocusRef.current = onEverythingPage;
                    setAnchor(undefined);
                    if (!onEverythingPage) void navigate(everythingPath);
                  }}
                >
                  <Text size="T300" truncate style={{ flexGrow: 1 }} {...ownDirectionLine}>
                    {everythingLabel}
                  </Text>
                </MenuItem>
                {switchableSpaces.map((item) => {
                  const isCurrent = item.spaceId === space?.roomId;
                  const indent = Math.min(item.depth, 3) * 16;
                  return (
                    <MenuItem
                      key={item.spaceId}
                      role="menuitemradio"
                      aria-checked={isCurrent}
                      size="300"
                      radii="300"
                      variant="Surface"
                      fill={isCurrent ? 'Soft' : 'None'}
                      style={
                        indent > 0
                          ? { paddingInlineStart: `calc(${config.space.S200} + ${indent}px)` }
                          : undefined
                      }
                      before={
                        <SpaceAvatar
                          roomId={item.spaceId}
                          name={item.name}
                          src={getRoomAvatarUrl(mx, item.room, 64, authenticated)}
                          compact
                          alt=""
                        />
                      }
                      after={isCurrent ? <Icon size="50" src={Icons.Check} /> : undefined}
                      onClick={() => handleSelect(item.spaceId)}
                      data-space-switcher-option={item.spaceId}
                    >
                      <Text size="T300" truncate style={{ flexGrow: 1 }} {...ownDirectionLine}>
                        {item.name}
                      </Text>
                    </MenuItem>
                  );
                })}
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
