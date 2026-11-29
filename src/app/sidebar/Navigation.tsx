import {
  ReactElement,
  ReactNode,
  startTransition,
  useCallback,
  useLayoutEffect,
  useMemo,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, Icons } from 'folds';
import { PageRoot } from '../ui/page/Page';
import { SidebarAvatar, SidebarItem, SidebarItemTooltip } from '../ui/sidebar/SidebarItem';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useNavToActivePathMapper } from '../routes/useNavToActivePathMapper';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { useSpace } from '../matrix/hooks/useSpace';
import { SidebarNav } from './SidebarNav';
import {
  DesktopPageNav,
  DesktopPageNavContext,
  readDesktopPageNavCollapsed,
  useDesktopPageNav,
  writeDesktopPageNavCollapsed,
} from './desktopPageNavState';
import { usePanelSlot } from '../ui/panels/panelPresence';
import { shortcutAttributes } from '../shortcuts/ShortcutKeys';
import { useShortcut } from '../shortcuts/useShortcut';

/**
 * Owns whether the page navigation (the room list beside the content) is collapsed. The choice
 * is saved per account and applies wherever navigation and content share the screen; phones
 * keep the navigation in their drawer and the saved choice for later.
 */
export function NavigationProvider({ children }: { children: ReactNode }) {
  const userId = useMatrixClient().getUserId() ?? '';
  const canCollapse = useScreenSizeContext() !== ScreenSize.Mobile;
  const [saved, setSaved] = useState(() => ({
    userId,
    collapsed: readDesktopPageNavCollapsed(userId),
  }));
  const savedCollapsed =
    saved.userId === userId ? saved.collapsed : readDesktopPageNavCollapsed(userId);
  const collapsed = canCollapse && savedCollapsed;
  // Opened from collapsed, until a page shows the navigation: one that mounts with it, such as
  // the space a click opened together with the navigation, moves it in like the toggle does.
  const [opening, setOpening] = useState(false);

  const setCollapsed = useCallback(
    (next: boolean) => {
      writeDesktopPageNavCollapsed(userId, next);
      setSaved({ userId, collapsed: next });
      setOpening((pending) => !next && (collapsed || pending));
    },
    [userId, collapsed]
  );
  const opened = useCallback(() => setOpening(false), []);

  const value = useMemo<DesktopPageNav>(
    () => ({ collapsed, canCollapse, setCollapsed, opening, opened }),
    [canCollapse, collapsed, setCollapsed, opening, opened]
  );

  return <DesktopPageNavContext value={value}>{children}</DesktopPageNavContext>;
}

function PageNavToggle() {
  const { t } = useTranslation();
  const { collapsed, setCollapsed } = useDesktopPageNav();
  const label = collapsed
    ? t('sharedUi.mindroomNavigation.expandNavigationPanel')
    : t('sharedUi.mindroomNavigation.collapseNavigationPanel');
  return (
    <SidebarItem>
      <SidebarItemTooltip tooltip={label} shortcut="roomList">
        {(triggerRef) => (
          <SidebarAvatar
            as="button"
            ref={triggerRef}
            outlined
            aria-label={label}
            aria-expanded={!collapsed}
            {...shortcutAttributes('roomList')}
            onClick={() => setCollapsed(!collapsed)}
          >
            <Icon src={collapsed ? Icons.ChevronRight : Icons.ChevronLeft} data-directional />
          </SidebarAvatar>
        )}
      </SidebarItemTooltip>
    </SidebarItem>
  );
}

/**
 * The icon rail, with the page navigation's collapse toggle at its foot wherever the panel can
 * collapse. Choosing the section already shown expands its navigation when collapsed, or collapses
 * it when open and `allowCollapse` is true (otherwise letting the tab navigate); choosing another
 * opens it.
 */
export function CollapsibleSidebarNav() {
  const { collapsed, canCollapse, setCollapsed } = useDesktopPageNav();
  useShortcut('roomList', () => {
    if (!canCollapse) return false;
    setCollapsed(!collapsed);
    return true;
  });

  const handlePageNavSelect = useCallback(
    (selected: boolean, allowCollapse = true): boolean => {
      if (!canCollapse) return false;
      if (selected) {
        if (collapsed) {
          setCollapsed(false);
          return true;
        }
        if (!allowCollapse) return false;
        setCollapsed(true);
        return true;
      }
      // Commit the expand after the navigation so the page that mounts with it animates it in.
      if (collapsed) startTransition(() => setCollapsed(false));
      return false;
    },
    [canCollapse, collapsed, setCollapsed]
  );

  return (
    <SidebarNav
      footer={canCollapse ? <PageNavToggle /> : undefined}
      onPageNavSelect={handlePageNavSelect}
    />
  );
}

type SectionPageRootProps = {
  nav: ReactElement;
  children: ReactNode;
};

/** Remembers what a section shows, also while a phone hides the section's own list. */
function RememberSectionPath({ navId }: { navId: string }) {
  useNavToActivePathMapper(navId, true);
  return null;
}

/**
 * A page with its navigation, which is left out while collapsed and moves in and out when that
 * changes, also when the page mounts as the navigation opens (a click on another space). With
 * `navId` (`home`, `direct`) it remembers the content open in that section, so its rail button
 * returns there.
 */
export function SectionPageRoot({
  nav,
  navId,
  navOnly,
  passthroughRoot,
  children,
}: SectionPageRootProps & { navId?: string; navOnly?: boolean; passthroughRoot?: boolean }) {
  const { collapsed, opening, opened } = useDesktopPageNav();
  const shownNav = usePanelSlot(collapsed ? undefined : nav, opening);
  useLayoutEffect(() => {
    if (opening && !collapsed) opened();
  }, [collapsed, opened, opening]);
  return (
    <>
      {navId && <RememberSectionPath navId={navId} />}
      <PageRoot main nav={shownNav} navOnly={navOnly} passthroughRoot={passthroughRoot}>
        {children}
      </PageRoot>
    </>
  );
}

/** A space's page: also remembers the content open in the space, like the other sections. */
export function SpacePageRoot({ nav, children }: SectionPageRootProps) {
  const space = useSpace();
  useNavToActivePathMapper(space.roomId, true);
  return <SectionPageRoot nav={nav}>{children}</SectionPageRoot>;
}
