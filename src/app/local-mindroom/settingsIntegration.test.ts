import { describe, expect, it } from 'vitest';
import { type TFunction } from 'i18next';
import { ScreenSize } from '../lib/hooks/useScreenSize';
import { SettingsPages } from '../navigation/settingsPages';
import { getSettingsMenuItems, resolveSettingsInitialPage } from '../settings/settingsMenu';
import { translateFromEn } from '../../test/utils/i18n';
import { LOCAL_MINDROOM_SETTINGS_PAGE } from './settingsPage';

const t = translateFromEn as unknown as TFunction;

describe('getSettingsMenuItems', () => {
  it('omits the Local MindRoom entry when disabled', () => {
    const items = getSettingsMenuItems(false, t);

    expect(items.some((item) => item.page === LOCAL_MINDROOM_SETTINGS_PAGE)).toBe(false);
  });

  it('keeps the Local MindRoom entry when enabled', () => {
    const items = getSettingsMenuItems(true, t);

    expect(items.find((item) => item.page === LOCAL_MINDROOM_SETTINGS_PAGE)).toMatchObject({
      name: 'Local MindRoom',
    });
  });

  it('translates the base entries through t()', () => {
    const items = getSettingsMenuItems(false, t);

    expect(items.map((item) => item.name)).toEqual([
      'Account',
      'Notifications',
      'Privacy & security',
      'Appearance',
      'Chats',
      'Archived Rooms',
      'Sidebar',
      'Language & region',
      'Agents & servers',
      'Storage & offline',
      'Developer Tools',
      'About',
    ]);
  });

  it('shows Server accounts to server administrators only', () => {
    const shown = (serverAdmin: boolean) =>
      getSettingsMenuItems(false, t, false, serverAdmin).find(
        (item) => item.page === 'server-accounts'
      );

    expect(shown(false)).toBeUndefined();
    expect(shown(true)).toMatchObject({ name: 'Server accounts', group: 'system' });
  });

  it('keeps Agents & servers on native apps', () => {
    const items = getSettingsMenuItems(false, t, true);

    expect(items.find((item) => item.page === SettingsPages.MindroomPage)).toMatchObject({
      name: 'Agents & servers',
      group: 'mindroom',
    });
  });

  it('shows Plugins under app between Sidebar and Language when hasPlugins is true', () => {
    const withoutPlugins = getSettingsMenuItems(false, t, false, false, false, false);
    expect(withoutPlugins.some((item) => item.page === SettingsPages.PluginsPage)).toBe(false);

    const withPlugins = getSettingsMenuItems(false, t, false, false, false, true);
    const pages = withPlugins.map((item) => item.page);
    expect(withPlugins.find((item) => item.page === SettingsPages.PluginsPage)).toMatchObject({
      name: 'Plugins',
      group: 'app',
    });
    expect(pages.indexOf(SettingsPages.PluginsPage)).toBe(
      pages.indexOf(SettingsPages.SidebarPage) + 1
    );
    expect(pages.indexOf(SettingsPages.LanguagePage)).toBe(
      pages.indexOf(SettingsPages.PluginsPage) + 1
    );
  });

  it('shows This Mac under mindroom between Agents & servers and Local MindRoom when desktopAccess is true', () => {
    const withoutDesktopAccess = getSettingsMenuItems(true, t, false, false, false, false, false);
    expect(withoutDesktopAccess.some((item) => item.page === SettingsPages.ThisMacPage)).toBe(
      false
    );

    const withDesktopAccess = getSettingsMenuItems(true, t, false, false, false, false, true);
    const pages = withDesktopAccess.map((item) => item.page);
    expect(withDesktopAccess.find((item) => item.page === SettingsPages.ThisMacPage)).toMatchObject(
      {
        name: 'This Mac',
        group: 'mindroom',
      }
    );
    expect(pages.indexOf(SettingsPages.ThisMacPage)).toBe(
      pages.indexOf(SettingsPages.MindroomPage) + 1
    );
    expect(pages.indexOf(LOCAL_MINDROOM_SETTINGS_PAGE)).toBe(
      pages.indexOf(SettingsPages.ThisMacPage) + 1
    );
  });
});

describe('resolveSettingsInitialPage', () => {
  it('preserves an explicit page request', () => {
    expect(resolveSettingsInitialPage(SettingsPages.PrivacyPage, ScreenSize.Desktop, false)).toBe(
      SettingsPages.PrivacyPage
    );
  });

  it('opens the page that took over an earlier page id', () => {
    expect(resolveSettingsInitialPage('general', ScreenSize.Desktop, false)).toBe(
      SettingsPages.AppearancePage
    );
    expect(resolveSettingsInitialPage('devices', ScreenSize.Mobile, false)).toBe(
      SettingsPages.PrivacyPage
    );
    expect(resolveSettingsInitialPage('connections', ScreenSize.Desktop, false)).toBe(
      SettingsPages.MindroomPage
    );
    expect(resolveSettingsInitialPage('computers', ScreenSize.Desktop, false)).toBe(
      SettingsPages.MindroomPage
    );
  });

  it('keeps the explicit fallback when Local MindRoom is requested but disabled', () => {
    expect(
      resolveSettingsInitialPage(
        LOCAL_MINDROOM_SETTINGS_PAGE,
        ScreenSize.Desktop,
        false,
        false,
        false,
        false,
        false,
        false,
        SettingsPages.PrivacyPage
      )
    ).toBe(SettingsPages.AppearancePage);
  });

  it('opens Server accounts for a server administrator, and the default page for anyone else', () => {
    const open = (serverAdmin: boolean) =>
      resolveSettingsInitialPage('server-accounts', ScreenSize.Desktop, false, false, serverAdmin);

    expect(open(true)).toBe('server-accounts');
    expect(open(false)).toBe(SettingsPages.AppearancePage);
  });

  it('opens Plugins only when hasPlugins is true', () => {
    expect(
      resolveSettingsInitialPage(
        SettingsPages.PluginsPage,
        ScreenSize.Desktop,
        false,
        false,
        false,
        false,
        true
      )
    ).toBe(SettingsPages.PluginsPage);
    expect(
      resolveSettingsInitialPage(
        SettingsPages.PluginsPage,
        ScreenSize.Desktop,
        false,
        false,
        false,
        false,
        false
      )
    ).toBe(SettingsPages.AppearancePage);
  });

  it('opens This Mac only when desktopAccess is true', () => {
    expect(
      resolveSettingsInitialPage(
        SettingsPages.ThisMacPage,
        ScreenSize.Desktop,
        false,
        true,
        false,
        false,
        false,
        true
      )
    ).toBe(SettingsPages.ThisMacPage);
    expect(
      resolveSettingsInitialPage(
        SettingsPages.ThisMacPage,
        ScreenSize.Desktop,
        false,
        false,
        false,
        false,
        false,
        false
      )
    ).toBe(SettingsPages.AppearancePage);
  });

  it.each([
    [ScreenSize.Desktop, SettingsPages.AppearancePage],
    [ScreenSize.Mobile, undefined],
  ])('recovers only a shown page on %s', (screen, fallback) => {
    const resolve = (showLocalMindroom: boolean) =>
      resolveSettingsInitialPage(
        undefined,
        screen,
        showLocalMindroom,
        false,
        false,
        false,
        false,
        false,
        LOCAL_MINDROOM_SETTINGS_PAGE
      );
    expect(resolve(true)).toBe(LOCAL_MINDROOM_SETTINGS_PAGE);
    expect(resolve(false)).toBe(fallback);
  });

  it('keeps mobile settings closed when no initial page is requested', () => {
    expect(resolveSettingsInitialPage(undefined, ScreenSize.Mobile, false)).toBeUndefined();
  });
});
