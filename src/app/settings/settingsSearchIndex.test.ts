import { createInstance, type ParseKeys } from 'i18next';
import { describe, expect, it } from 'vitest';
import nl from '../i18n/locales/nl.json';
import nlAdditions from '../i18n/locales/additions/nl.json';
import { mergeLocaleTrees } from '../i18n/englishResources';
import { translateFromEn } from '../../test/utils/i18n';
import {
  SETTINGS,
  getSettingDefinition,
  getShownSettings,
  type SettingsContext,
} from '../preferences/settingsRegistry';
import { getSettingText, searchSettings, type SettingsTranslate } from './settingsSearchIndex';

const english: SettingsTranslate = (key, values) => translateFromEn(key, values);
const VALUES = {
  userId: '@alice:example.org',
  username: 'alice',
  sendKey: 'Ctrl',
  shortcut: 'Ctrl+K',
  helpShortcut: 'Ctrl+/',
};
const WEB: SettingsContext = {
  native: false,
  capacitor: false,
  nativeIOS: false,
  nativeAndroid: false,
  diagnostics: false,
  localMindroom: true,
  serverAdmin: false,
  useSystemTheme: true,
  developerTools: false,
  errorReporting: false,
  railButtons: { threads: true, explore: true, createSpace: true, search: true, help: true },
  nativeUpdate: false,
  macApp: false,
  hasPlugins: false,
  desktopAccess: false,
};

const ids = (query: string, translate = english) =>
  searchSettings(query, getShownSettings(WEB), translate, VALUES).map(({ setting }) => setting.id);

describe('settings search', () => {
  it('ranks a label that starts with the query first, and shows where the setting lives', () => {
    const [first] = searchSettings('24-hour', SETTINGS, english, VALUES);
    expect(first?.setting.id).toBe('hour24Clock');
    expect(first?.location).toEqual(['Language & region', 'Date & Time']);
  });

  it('puts label matches above keyword matches, above description and page matches', () => {
    const results = ids('theme');
    // "System Theme" starts with a word, "Light Theme:" holds it; keywords and pages come after.
    expect(results.slice(0, 3)).toEqual(['systemTheme', 'lightTheme', 'darkTheme']);
    expect(ids('dark mode')).toEqual(expect.arrayContaining(['systemTheme', 'darkTheme']));
    expect(ids('dark mode')).not.toContain('hour24Clock');
  });

  it('needs every word of the query and ignores case and accents', () => {
    expect(ids('READ RECEIPTS')).toEqual(['hideActivity']);
    expect(ids('réceipts')).toEqual(['hideActivity']);
    expect(ids('receipts zzz')).toEqual([]);
    expect(ids('   ')).toEqual([]);
  });

  it('fills in the placeholders of a label, as its page does', () => {
    const [mention] = searchSettings('mention user', SETTINGS, english, VALUES);
    expect(mention?.label).toBe('Mention User ID ("@alice:example.org")');
  });

  it('finds iOS Push Notifications on iOS and Android Push Notifications on configured Android', () => {
    const iosContext: SettingsContext = { ...WEB, native: true, capacitor: true, nativeIOS: true };
    const androidContext: SettingsContext = {
      ...WEB,
      native: true,
      capacitor: true,
      nativeAndroid: true,
      androidPushConfigured: true,
    };
    const [iosHit] = searchSettings(
      'iOS Push Notifications',
      getShownSettings(iosContext),
      english,
      VALUES
    );
    expect(iosHit?.setting.id).toBe('pushNotifications');
    expect(iosHit?.label).toBe('iOS Push Notifications');

    const [androidHit] = searchSettings(
      'Android Push Notifications',
      getShownSettings(androidContext),
      english,
      VALUES
    );
    expect(androidHit?.setting.id).toBe('androidPushNotifications');
    expect(androidHit?.label).toBe('Android Push Notifications');
  });

  it('marks a setting in an Advanced fold, and leaves out settings that are not offered', () => {
    const [spacing] = searchSettings('message spacing', getShownSettings(WEB), english, VALUES);
    expect(spacing?.setting.id).toBe('messageSpacing');
    expect(spacing?.location).toEqual(['Appearance', 'Display', 'Advanced']);
    // The token tile shows only with the developer tools on; their switch is found instead.
    expect(ids('access token')).not.toContain('accessToken');
    expect(ids('access token')).toContain('developerTools');
  });

  it('matches labels and keywords in the active language', async () => {
    const instance = createInstance();
    await instance.init({
      lng: 'nl',
      resources: { nl: { translation: mergeLocaleTrees(nl, nlAdditions) } },
      interpolation: { escapeValue: false },
    });
    const dutch: SettingsTranslate = (key: ParseKeys, values) =>
      instance.t(key, { ...values, defaultValue: key });

    const [clock] = searchSettings('24-uurs', getShownSettings(WEB), dutch, VALUES);
    expect(clock?.setting.id).toBe('hour24Clock');
    expect(clock?.label).toBe('24-uursnotatie');
    expect(clock?.location[0]).toBe('Taal & regio');
    // A Dutch keyword ("donkere modus") finds the theme; the English one does not.
    expect(ids('donkere modus', dutch)).toContain('darkTheme');
    expect(ids('dark mode', dutch)).toEqual([]);
  });

  it('finds the Plugins page and individual enabled plugins by display name, id, or description', () => {
    const plugins = [
      {
        id: 'pull-requests',
        displayName: 'Pull Requests',
        description: 'Review pull requests inline',
      },
    ];
    const shown = getShownSettings({ ...WEB, hasPlugins: true });
    expect(searchSettings('plugins', shown, english, VALUES, plugins)[0]?.setting).toMatchObject({
      id: 'plugins',
      page: 'plugins',
    });
    const [byName] = searchSettings('pull requests', shown, english, VALUES, plugins);
    expect(byName).toMatchObject({
      label: 'Pull Requests',
      location: ['Plugins'],
      setting: { id: 'plugin:pull-requests', page: 'plugins' },
    });
    const [byId] = searchSettings('pull-requests', shown, english, VALUES, plugins);
    expect(byId?.setting.id).toBe('plugin:pull-requests');
  });

  it('finds a plugin rail switch on Sidebar separately from the plugin enable switch', () => {
    const shown = getShownSettings({ ...WEB, hasPlugins: true });
    const plugins = [{ id: 'pull-requests', displayName: 'Pull Requests' }];
    const railTabs = [
      {
        key: 'pull-requests/reviews',
        label: 'Pull Requests',
        description: 'Triage queued changes',
      },
    ];
    const search = (query: string) =>
      searchSettings(query, shown, english, VALUES, plugins, railTabs);
    const [railResult] = search('pull requests sidebar');
    expect(railResult).toMatchObject({
      label: 'Pull Requests',
      location: ['Sidebar', 'Plugins'],
      setting: { id: 'plugin-rail-tab:pull-requests/reviews', page: 'sidebar' },
    });
    expect(search('triage sidebar')[0]?.setting.id).toBe(railResult?.setting.id);
    expect(search('pull requests').map(({ setting }) => setting.id)).toEqual([
      'plugin:pull-requests',
      'plugin-rail-tab:pull-requests/reviews',
    ]);
  });
});

describe('getSettingText', () => {
  const textOf = (id: string) => {
    const setting = getSettingDefinition(id);
    if (!setting) throw new Error(`no setting ${id}`);
    return getSettingText(setting, english, VALUES);
  };

  it('gives the label, description, search words and place of a setting, unfolded', () => {
    expect(textOf('enterForNewline')).toStrictEqual({
      label: 'ENTER for Newline',
      description: 'Use Ctrl + ENTER to send message and ENTER for newline.',
      keywords: ['keyboard', 'shortcut', 'send', 'line break', 'formatting'],
      location: ['Chats', 'Editor'],
    });
  });

  it('ends the place of an advanced setting with Advanced, and names a group once', () => {
    expect(textOf('messageSpacing')).toStrictEqual({
      label: 'Message Spacing',
      description: '',
      keywords: ['bubbles', 'compact', 'modern', 'density'],
      location: ['Appearance', 'Display', 'Advanced'],
    });
    expect(textOf('computerServer').location).toStrictEqual(['Agents & servers', 'Advanced']);
    // The Local MindRoom page holds its pairing tile under a group of the same name.
    expect(textOf('pairLocalMindroom').location).toStrictEqual(['Local MindRoom']);
  });
});
