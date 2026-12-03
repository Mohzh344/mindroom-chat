// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import type { Room } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClientConfig } from '../config/useClientConfig';
import type { LocaleTree } from '../i18n/englishResources';
import type { RegisteredPlugin } from './registry';
import type { PluginSlashCommand } from './slashCommands';

const plugins = vi.hoisted(() => ({ entries: [] as unknown[] }));
vi.mock('./pluginEntries', () => ({ pluginEntries: plugins.entries }));

const command = (fields: Partial<PluginSlashCommand> = {}): PluginSlashCommand => ({
  name: 'greet',
  description: 'greet',
  run: vi.fn(),
  ...fields,
});

const plugin = (id: string, slashCommands: PluginSlashCommand[]): RegisteredPlugin => ({
  id,
  tag: `${id}@1.0.0`,
  displayName: id,
  defaultEnabled: true,
  conversationCovers: [],
  messageRenderers: [],
  messageBodyFormatters: [],
  pages: [],
  roomHeaderSlot: [],
  threadHeaderSlot: [],
  railTabs: [],
  sidePanels: [],
  headerActions: [],
  slashCommands,
  roomActions: [],
  messageLinks: [],
  threadCardBadges: [],
  threadDetails: [],
});

const room = { roomId: '!room:example.org' } as Room;

describe('usePluginSlashCommands', () => {
  beforeEach(async () => {
    vi.resetModules();
    // i18next keeps one instance for the process: each test sets up its own.
    vi.doMock('i18next', async (importOriginal) => {
      const actual = await importOriginal<typeof import('i18next')>();
      return { ...actual, default: actual.default.createInstance() };
    });
    vi.stubGlobal('fetch', async () => Response.json({}));
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.doUnmock('i18next');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('lists the commands of the plugins config.json leaves on, each run with the room, the text after its name and the thread', async () => {
    const { usePluginSlashCommands } = await import('./slashCommands');
    const greet = command();
    const config = { plugins: { off: { enabled: false } } } as unknown as ClientConfig;
    const { result } = renderHook(() =>
      usePluginSlashCommands(
        [
          plugin('off', [command({ name: 'hidden' })]),
          plugin('demo', [greet, command({ name: 'wave', description: 'wave' })]),
          plugin('none', []),
        ],
        config
      )
    );
    expect(result.current.map(({ name }) => name)).toEqual(['greet', 'wave']);

    const input = { room, args: 'hello  there', threadId: '$root:example.org' };
    await result.current[0]?.run(input);
    expect(greet.run).toHaveBeenCalledWith(input);
  });

  it('refuses a name claimed more than once, by two plugins or by one, and warns about each once', async () => {
    const { usePluginSlashCommands } = await import('./slashCommands');
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const first = command();
    const second = command();
    const { result, rerender } = renderHook(
      ({ config }: { config?: ClientConfig }) =>
        usePluginSlashCommands(
          [
            plugin('one', [first, command({ name: 'solo' })]),
            plugin('two', [second]),
            plugin('three', [command({ name: 'twice' }), command({ name: 'twice' })]),
          ],
          config
        ),
      { initialProps: {} }
    );
    expect(result.current.map(({ name }) => name)).toEqual(['solo']);

    rerender({ config: { plugins: {} } as unknown as ClientConfig });
    expect(result.current.map(({ name }) => name)).toEqual(['solo']);
    expect(warned.mock.calls).toEqual([
      [
        '[plugins one@1.0.0, two@1.0.0] add the slash command /greet more than once, so it is left out of their commands',
      ],
      [
        '[plugins three@1.0.0] add the slash command /twice more than once, so it is left out of their commands',
      ],
    ]);
  });

  it('turns a command that throws into one that rejects, as the composer shows its error', async () => {
    const { usePluginSlashCommands } = await import('./slashCommands');
    const failure = new Error('no greeting');
    const throwing = command({
      run: () => {
        throw failure;
      },
    });
    const { result } = renderHook(() =>
      usePluginSlashCommands([plugin('demo', [throwing])], undefined)
    );
    await expect(result.current[0]?.run({ room, args: '' })).rejects.toBe(failure);
  });

  it("shows a command that refuses with the SDK's commandUsage as the composer shows a built-in one's usage, with its description in the app's language", async () => {
    vi.stubGlobal('navigator', { language: 'de', languages: ['de'] });
    const { commandUsage } = await import('../../client-sdk/core');
    const { default: i18n } = await import('../i18n/i18n');
    const { describeCommandFailure } = await import('../composer/slashCommandQuery');
    const { registerPluginTranslations } = await import('./pluginTranslations');
    const { usePluginSlashCommands } = await import('./slashCommands');
    registerPluginTranslations('demo', {
      en: { greet: 'Send the room a greeting.' },
      load: async (language: string) =>
        language === 'de' ? { greet: 'Dem Raum einen Gruß senden.' } : undefined,
    });
    const greet = command({
      run: ({ args }) => {
        if (!args.trim()) throw commandUsage();
      },
    });
    const { result } = renderHook(() =>
      usePluginSlashCommands([plugin('demo', [greet])], undefined)
    );
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

    /** What the composer says when `/greet` is sent with nothing after it. */
    const problem = async () => {
      const [enabled] = result.current;
      if (!enabled) throw new Error('the plugin has no command');
      // The command as the composer holds it (useCommands).
      const { name, description } = enabled;
      const run = (args: string) => enabled.run({ room, args });
      const acting = {
        command: { name, source: 'app' as const, description, run },
        run,
        args: ' ',
      };
      const error = await acting.run(acting.args).catch((reason: unknown) => reason);
      return describeCommandFailure(i18n.t, acting, error);
    };
    expect(await problem()).toBe(
      '/greet konnte nicht ausgeführt werden. Dem Raum einen Gruß senden.'
    );
    await act(() => i18n.changeLanguage('en'));
    expect(await problem()).toBe('Could not run /greet. Send the room a greeting.');
  });

  it("describes the commands in the app's language, also with strings that arrive later", async () => {
    vi.stubGlobal('navigator', { language: 'de', languages: ['de'] });
    let release: () => void = () => undefined;
    const german = new Promise<LocaleTree>((resolve) => {
      release = () => resolve({ greet: 'Grüßt' });
    });
    plugins.entries.splice(0, plugins.entries.length, {
      id: 'demo',
      version: '1.0.0',
      plugin: {
        slashCommands: [command()],
        translations: {
          en: { greet: 'Greets' },
          load: async (language: string) => (language === 'de' ? german : undefined),
        },
      },
    });
    const { default: i18n } = await import('../i18n/i18n');
    const { usePluginSlashCommands } = await import('./slashCommands');
    const { registeredPlugins } = await import('./registry');
    const { result } = renderHook(() => usePluginSlashCommands(registeredPlugins, undefined));
    const descriptions = () => result.current.map(({ description }) => description);

    expect(descriptions()).toEqual(['Greets']);
    release();
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(descriptions()).toEqual(['Grüßt']);

    await act(() => i18n.changeLanguage('en'));
    expect(descriptions()).toEqual(['Greets']);
  });
});
