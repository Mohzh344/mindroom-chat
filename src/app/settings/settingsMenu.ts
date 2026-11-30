import { Icons, type IconSrc } from 'folds';
import type { TFunction } from 'i18next';
import { ScreenSize } from '../lib/hooks/useScreenSize';
import { MindroomIcon } from '../ui/branding/MindroomIcon';
import {
  DEFAULT_SETTINGS_PAGE,
  getShownSettingsPages,
  isSettingsPageShown,
  resolveSettingsPageId,
  type SettingsGroupId,
  type SettingsPageId,
} from '../preferences/settingsRegistry';
import type { SettingsPage } from '../navigation/settingsPages';

export type SettingsMenuItem = {
  page: SettingsPageId;
  group: SettingsGroupId;
  name: string;
  icon: IconSrc;
};

const PAGE_ICONS: Record<SettingsPageId, IconSrc> = {
  account: Icons.User,
  notifications: Icons.Bell,
  privacy: Icons.ShieldLock,
  'apple-watch': Icons.Clock,
  appearance: Icons.Sun,
  chats: Icons.Message,
  'archived-rooms': Icons.Inbox,
  sidebar: Icons.Category,
  plugins: Icons.Bulb,
  language: Icons.Globe,
  mindroom: MindroomIcon,
  thisMac: Icons.Monitor,
  'mindroom.local-mindroom': Icons.Server,
  storage: Icons.Download,
  'server-accounts': Icons.ShieldUser,
  'developer-tools': Icons.Terminal,
  about: Icons.Info,
};

/**
 * The menu entries in display order, grouped by `group`; `native` is the iOS or Android app,
 * `serverAdmin` an administrator of the homeserver and `nativeIOS` the iOS app.
 */
export const getSettingsMenuItems = (
  showLocalMindroom: boolean,
  t: TFunction,
  native = false,
  serverAdmin = false,
  nativeIOS = false,
  hasPlugins = false,
  desktopAccess = false
): SettingsMenuItem[] =>
  getShownSettingsPages({
    native,
    nativeIOS,
    localMindroom: showLocalMindroom,
    serverAdmin,
    hasPlugins,
    desktopAccess,
  }).map((page) => ({
    page: page.id,
    group: page.group,
    name: t(page.labelKey),
    icon: PAGE_ICONS[page.id],
  }));

/**
 * The page the dialog opens on. A request names a page by its id or an earlier one; one for a
 * page that is not offered opens the default page. Without a request, restore the recent page
 * if offered, otherwise open the default page on desktop or the menu on phones.
 */
export const resolveSettingsInitialPage = (
  initialPage: SettingsPage | undefined,
  screenSize: ScreenSize,
  showLocalMindroom: boolean,
  native = false,
  serverAdmin = false,
  nativeIOS = false,
  hasPlugins = false,
  desktopAccess = false,
  recoveredPage?: SettingsPageId
): SettingsPageId | undefined => {
  const page = initialPage === undefined ? recoveredPage : resolveSettingsPageId(initialPage);
  const shown =
    page !== undefined &&
    isSettingsPageShown(page, {
      native,
      nativeIOS,
      localMindroom: showLocalMindroom,
      serverAdmin,
      hasPlugins,
      desktopAccess,
    });
  if (shown) return page;
  return initialPage === undefined && screenSize === ScreenSize.Mobile
    ? undefined
    : DEFAULT_SETTINGS_PAGE;
};
