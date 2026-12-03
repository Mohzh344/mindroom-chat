// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginEntry } from './pluginEntries';
// The registry as this file's load built it, at the default address.
import { registeredPlugins } from './registry';

const entries = vi.hoisted(() => {
  const Component = (): null => null;
  const renderer = { match: () => true, Component };
  const formatter = { format: () => '<b>Example</b>' };
  const formatters = [formatter, null, {}, { format: true }];
  const icon = () => null;
  const panel = { id: 'notes', label: 'Notes', Component };
  const autoPanel = {
    id: 'tasks',
    label: 'Tasks',
    Component,
    icon,
    placement: 'auto',
    remember: true,
    opensOverMembers: true,
  };
  const ownPanel = { id: 'board', label: 'Board', Component, frame: 'own' };
  const rowPanel = { id: 'row', label: 'Row', Component, placement: 'row' };
  const titledPanel = { id: 'titled', label: 'Titled', Component, title: 'own' };
  const run = () => undefined;
  const action = { id: 'wave', label: 'wave', icon, run };
  const autoAction = { id: 'auto', label: 'auto', icon, run, placement: 'auto' };
  const command = { name: 'greet', description: 'greet', run };
  const roomAction = { id: 'about', label: 'about', icon, run };
  const spacesAction = { ...roomAction, id: 'spaces', shows: () => true };
  const criticalAction = { ...roomAction, id: 'remove', critical: true };
  const messageLink = { match: () => true, Component };
  const banner = (): null => null;
  const headerSlot = [banner];
  const threadButton = (): null => null;
  const threadSlot = [threadButton];
  const cover = { covers: () => false, subscribe: () => () => undefined, Component };
  const badge = { Component };
  const detail = { Component, shows: () => true };
  const forgotten: string[] = [];
  const page = { path: 'board', Component: (): null => null };
  const tab = { id: 'board', label: 'Board', icon };
  return {
    renderer,
    formatter,
    formatters,
    page,
    tab,
    forgotten,
    panels: [panel, rowPanel, autoPanel, ownPanel, titledPanel],
    actions: [action, autoAction],
    command,
    roomActions: [roomAction, spacesAction, criticalAction],
    messageLink,
    banner,
    headerSlot,
    threadButton,
    threadSlot,
    cover,
    badge,
    detail,
    Component,
    list: [
      {
        id: 'alpha',
        version: '1.0.0',
        plugin: {
          messageRenderers: 'not a list',
          messageBodyFormatters: formatter,
          pages: {},
          railTabs: tab,
          sidePanels: 'not a list',
          headerActions: 'not a list',
          slashCommands: 'not a list',
          roomActions: roomAction,
          messageLinks: messageLink,
          roomHeaderSlot: banner,
          threadHeaderSlot: threadButton,
          conversationCovers: cover,
          threadCardBadges: badge,
          threadDetails: detail,
          forgetAccount: 'not a function',
        },
      },
      {
        id: 'beta',
        version: '2.1.0',
        plugin: {
          messageRenderers: [renderer, null, { Component }],
          messageBodyFormatters: formatters,
          pages: [page, null, { path: 'other' }, { path: 7, Component: (): null => null }],
          railTabs: [
            tab,
            { ...tab, label: 'Duplicate' },
            { ...tab, id: '' },
            { ...tab, useState: true },
          ],
          sidePanels: [
            panel,
            null,
            { id: '', label: 'No id', Component },
            { id: 'unnamed', label: 1, Component },
            { id: 'empty', label: 'Empty' },
            { id: 'plain', label: 'Plain', Component, icon: 'Bulb' },
            { id: 'top', label: 'Top', Component, placement: 'top' },
            rowPanel,
            { id: 'over', label: 'Over', Component, opensOverMembers: 'yes' },
            autoPanel,
            { id: 'framed', label: 'Framed', Component, frame: 'yes' },
            ownPanel,
            { id: 'untitled', label: 'Untitled', Component, title: 'none' },
            titledPanel,
          ],
          headerActions: [
            action,
            null,
            { id: '', label: 'none', icon, run },
            { id: 'unnamed', label: 1, icon, run },
            { id: 'plain', label: 'plain', icon: 'Smile', run },
            { id: 'idle', label: 'idle', icon },
            // Header actions take `auto` and `menu` only.
            { id: 'row', label: 'row', icon, run, placement: 'row' },
            autoAction,
          ],
          slashCommands: [
            command,
            null,
            { name: '', description: 'none', run },
            // The composer reads a command's name as letters a to z only.
            { name: 'Greet', description: 'upper', run },
            { name: 'greet-all', description: 'dash', run },
            { name: 'wave', description: 2, run },
            { name: 'idle', description: 'idle' },
          ],
          roomActions: [
            roomAction,
            null,
            { ...roomAction, id: '' },
            { ...roomAction, label: 1 },
            { ...roomAction, icon: 'Info' },
            { ...roomAction, run: undefined },
            { ...roomAction, shows: true },
            { ...roomAction, critical: 'yes' },
            { ...roomAction, critical: false },
            spacesAction,
            criticalAction,
          ],
          messageLinks: [
            messageLink,
            null,
            'https://example.org',
            { Component },
            { match: () => true },
            { ...messageLink, match: true },
          ],
          roomHeaderSlot: headerSlot,
          threadHeaderSlot: threadSlot,
          conversationCovers: [
            cover,
            null,
            { ...cover, covers: true },
            { ...cover, subscribe: undefined },
            { ...cover, Component: undefined },
            { ...cover, close: 'not a function' },
          ],
          threadCardBadges: [badge, { nope: 1 }],
          threadDetails: [detail, { Component }, { nope: 1 }, { Component, shows: 'x' }],
          forgotten,
          // A method of the plugin object, which it calls with the plugin as `this`.
          forgetAccount(this: { forgotten: string[] }, userId: string) {
            this.forgotten.push(userId);
          },
        },
      },
    ] as PluginEntry[],
  };
});
vi.mock('./pluginEntries', () => ({ pluginEntries: entries.list }));

/** The registry as a fresh page load builds it, at the address a case set. */
const loadRegistry = async () => {
  vi.resetModules();
  return (await import('./registry')).registeredPlugins;
};

afterEach(() => {
  window.history.replaceState(null, '', '/');
});

describe('registeredPlugins', () => {
  it("lists the build's plugins in their order, tagged with id and version", async () => {
    const plugins = registeredPlugins;
    expect(plugins.map(({ id, tag }) => [id, tag])).toEqual([
      ['alpha', 'alpha@1.0.0'],
      ['beta', 'beta@2.1.0'],
    ]);
    // A contribution that is not a list counts as none, and so does a renderer without `match`.
    expect(plugins[0]?.messageRenderers).toEqual([]);
    expect(plugins[1]?.messageRenderers).toEqual([entries.renderer]);
    expect(plugins[0]?.messageBodyFormatters).toEqual([]);
    expect(plugins[1]?.messageBodyFormatters).toEqual([entries.formatter]);
    // So does a page without a path or a component.
    expect(plugins[0]?.pages).toEqual([]);
    expect(plugins[1]?.pages).toEqual([entries.page]);
    expect(plugins[0]?.railTabs).toEqual([]);
    expect(plugins[1]?.railTabs).toEqual([entries.tab]);
    // A side panel needs an id, a label, a component, no icon or one folds draws, no placement,
    // `auto`, `menu` or `row`, no opensOverMembers or `true`, no frame or `own`, and no title or `own`.
    expect(plugins[0]?.sidePanels).toEqual([]);
    expect(plugins[1]?.sidePanels).toEqual(entries.panels);
    // A header action needs an id, a label, an icon, a run, and no placement, `auto` or `menu`.
    expect(plugins[0]?.headerActions).toEqual([]);
    expect(plugins[1]?.headerActions).toEqual(entries.actions);
    // A slash command needs a name of letters a to z, a description and a run.
    expect(plugins[0]?.slashCommands).toEqual([]);
    expect(plugins[1]?.slashCommands).toEqual([entries.command]);
    // A room action needs an id, a label, an icon and a run, its shows is a function, and its
    // critical is `true` or absent.
    expect(plugins[0]?.roomActions).toEqual([]);
    expect(plugins[1]?.roomActions).toEqual(entries.roomActions);
    // A message link needs a match function and a component.
    expect(plugins[0]?.messageLinks).toEqual([]);
    expect(plugins[1]?.messageLinks).toEqual([entries.messageLink]);
    expect(plugins[0]?.roomHeaderSlot).toEqual([]);
    expect(plugins[1]?.roomHeaderSlot).toEqual([entries.banner]);
    expect(plugins[0]?.threadHeaderSlot).toEqual([]);
    expect(plugins[1]?.threadHeaderSlot).toEqual([entries.threadButton]);
    // A cover needs its condition, a subscription and a component, and Escape's close is a function.
    expect(plugins[0]?.conversationCovers).toEqual([]);
    expect(plugins[1]?.conversationCovers).toEqual([entries.cover]);
    // A thread card badge needs a component.
    expect(plugins[0]?.threadCardBadges).toEqual([]);
    expect(plugins[1]?.threadCardBadges).toEqual([entries.badge]);
    // A thread detail needs a component and no shows or a shows function.
    expect(plugins[0]?.threadDetails).toEqual([]);
    expect(plugins[1]?.threadDetails).toEqual([entries.detail, { Component: entries.Component }]);
    // So does a `forgetAccount` that is not a function.
    expect(plugins[0]?.forgetAccount).toBeUndefined();
    await plugins[1]?.forgetAccount?.('@alice:example.org');
    expect(entries.forgotten).toEqual(['@alice:example.org']);
  });

  it('is frozen when its module loads', () => {
    const plugins = registeredPlugins;
    expect(Object.isFrozen(plugins)).toBe(true);
    for (const plugin of plugins) {
      expect(Object.isFrozen(plugin)).toBe(true);
      expect(Object.isFrozen(plugin.messageRenderers)).toBe(true);
      expect(Object.isFrozen(plugin.messageBodyFormatters)).toBe(true);
      expect(Object.isFrozen(plugin.pages)).toBe(true);
      expect(Object.isFrozen(plugin.railTabs)).toBe(true);
      expect(Object.isFrozen(plugin.sidePanels)).toBe(true);
      expect(Object.isFrozen(plugin.headerActions)).toBe(true);
      expect(Object.isFrozen(plugin.slashCommands)).toBe(true);
      expect(Object.isFrozen(plugin.roomActions)).toBe(true);
      expect(Object.isFrozen(plugin.roomHeaderSlot)).toBe(true);
      expect(Object.isFrozen(plugin.threadHeaderSlot)).toBe(true);
      expect(Object.isFrozen(plugin.conversationCovers)).toBe(true);
      expect(Object.isFrozen(plugin.threadCardBadges)).toBe(true);
      expect(Object.isFrozen(plugin.threadDetails)).toBe(true);
    }
    // The plugin's own list stays as it was.
    expect(Object.isFrozen(plugins[1]?.railTabs[0])).toBe(true);
    expect(plugins[1]?.railTabs[0]).not.toBe(entries.tab);
    expect(Object.isFrozen(entries.formatters)).toBe(false);
    expect(Object.isFrozen(entries.headerSlot)).toBe(false);
    expect(Object.isFrozen(entries.threadSlot)).toBe(false);
  });

  it('lists none for a load whose address says ?plugins=off', async () => {
    window.history.replaceState(null, '', '/login/?plugins=off');
    expect(await loadRegistry()).toEqual([]);
  });

  it('keeps the plugins for another value of the parameter', async () => {
    window.history.replaceState(null, '', '/?plugins=on');
    expect(await loadRegistry()).toHaveLength(2);
  });

  it('derives displayName from explicit name or kebab-case id and trims description', async () => {
    const original = [...entries.list];
    entries.list.splice(
      0,
      entries.list.length,
      {
        id: 'pull-requests',
        version: '1.0.0',
        description: '  Review pull requests in rooms  ',
        plugin: {},
      },
      {
        id: 'thread-usage',
        version: '1.0.0',
        name: '   ',
        description: '   ',
        defaultEnabled: true,
        plugin: {},
      },
      {
        id: 'custom-id',
        version: '1.0.0',
        name: '  My Custom Plugin  ',
        defaultEnabled: false,
        plugin: {},
      }
    );
    try {
      const loaded = await loadRegistry();
      expect(
        loaded.map(({ id, displayName, description, defaultEnabled }) => ({
          id,
          displayName,
          description,
          defaultEnabled,
        }))
      ).toEqual([
        {
          id: 'pull-requests',
          displayName: 'Pull Requests',
          description: 'Review pull requests in rooms',
          defaultEnabled: true,
        },
        {
          id: 'thread-usage',
          displayName: 'Thread Usage',
          description: undefined,
          defaultEnabled: true,
        },
        {
          id: 'custom-id',
          displayName: 'My Custom Plugin',
          description: undefined,
          defaultEnabled: false,
        },
      ]);
    } finally {
      entries.list.splice(0, entries.list.length, ...original);
    }
  });
});
