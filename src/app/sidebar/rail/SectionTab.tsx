import { type ReactNode } from 'react';
import { Icon, type IconSrc } from 'folds';
import { useAtomValue, useSetAtom } from 'jotai';
import { useNavigate } from 'react-router-dom';
import {
  SidebarAvatar,
  SidebarItem,
  SidebarItemBadge,
  SidebarItemTooltip,
} from '../../ui/sidebar/SidebarItem';
import { MenuGroup } from '../../ui/MenuEntry';
import { UnreadBadge } from '../../ui/UnreadBadge';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { phoneNavDrawerOpenAtom } from '../../navigation/phoneNavDrawer';
import { useNavToActivePathAtom } from '../../routes/useNavToActivePath';
import { useRoomsUnread } from '../../matrix/state/useUnread';
import { roomToUnreadAtom } from '../../matrix/state/roomToUnread';
import { joinPathComponent } from '../../routes/pathUtils';
import { SidebarContextMenu, useSidebarContextMenu } from './SidebarContextMenu';
import type { RailButtonContextMenuProps } from './railVisibilityMenuContext';

type SectionTabProps = {
  /** The section's key among the last opened paths. */
  section: 'home' | 'direct';
  /** The section's list page. */
  path: string;
  /** Its icon, and the name its tooltip shows and screen readers read. */
  icon: IconSrc;
  label: string;
  selected: boolean;
  /**
   * If the panel leaves a selected click unhandled, return to `path` from a sub-route or stay
   * there and close the drawer on phones.
   */
  returnToRoot?: boolean;
  /** Whether the route is already at `path` (used with `returnToRoot`). */
  atRoot?: boolean;
  /** The rooms its unread badge counts. */
  rooms: string[];
  /** The menu's entries (Mark as Read for the same rooms); `close` dismisses it. */
  menu: (close: () => void) => ReactNode;
  /** Direct messages are personal, so any unread one stands out like a mention. */
  personal?: boolean;
  /**
   * Lets the navigation panel take the click, given whether the section is shown and whether an
   * open panel may collapse; true when it did.
   */
  onSelect?: (selected: boolean, allowCollapse?: boolean) => boolean;
  /** Context menu props hosted by the rail; when passed, skips the local SidebarContextMenu. */
  contextMenuProps?: RailButtonContextMenuProps;
};

/**
 * A section button of the icon rail (Home, Direct Messages): opens the section, shows its unread
 * count, and opens its menu on right click or a long press.
 */
export function SectionTab({
  section,
  path,
  icon,
  label,
  selected,
  returnToRoot,
  atRoot,
  rooms,
  menu,
  personal,
  onSelect,
  contextMenuProps,
}: SectionTabProps) {
  const { anchor: menuAnchor, close: closeMenu, buttonProps } = useSidebarContextMenu();
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const setPhoneNavDrawerOpen = useSetAtom(phoneNavDrawerOpenAtom);
  const lastPaths = useAtomValue(useNavToActivePathAtom());
  const sectionUnread = useRoomsUnread(rooms, roomToUnreadAtom);
  const navigate = useNavigate();

  const open = () => {
    const allowCollapse = !returnToRoot || Boolean(atRoot);
    if (onSelect?.(selected, allowCollapse)) return;
    if (returnToRoot && selected) {
      if (!atRoot) void navigate(path);
      else if (phone) setPhoneNavDrawerOpen(false);
      return;
    }
    // Switching sections on a phone shows the list instead of restoring the last room.
    const lastPath = phone && !selected ? undefined : lastPaths.get(section);
    void navigate(lastPath ? joinPathComponent(lastPath) : path);
  };

  return (
    <SidebarItem active={selected}>
      <SidebarItemTooltip tooltip={label}>
        {(triggerRef) => (
          <SidebarAvatar
            as="button"
            ref={triggerRef}
            outlined
            aria-label={label}
            onClick={open}
            {...(contextMenuProps ?? buttonProps)}
          >
            <Icon filled={selected} src={icon} />
          </SidebarAvatar>
        )}
      </SidebarItemTooltip>
      {sectionUnread && (
        <SidebarItemBadge hasCount={sectionUnread.total > 0}>
          <UnreadBadge
            dm={personal}
            count={sectionUnread.total}
            highlight={sectionUnread.highlight > 0}
          />
        </SidebarItemBadge>
      )}
      {!contextMenuProps && (
        <SidebarContextMenu anchor={menuAnchor} onClose={closeMenu}>
          <MenuGroup>{menu(closeMenu)}</MenuGroup>
        </SidebarContextMenu>
      )}
    </SidebarItem>
  );
}
