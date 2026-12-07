// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { getDefaultStore } from 'jotai';
import type { Descendant } from 'slate';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EnabledSlashCommand } from '../../plugins/slashCommands';
import {
  closeDesktopAccessModal,
  desktopAccessModalAtom,
} from '../../navigation/desktopAccessModal';
import { getCommandSuggestions, readActingCommand } from '../slashCommandQuery';
import { useCommands } from './useCommands';
import { LEGACY_MINDROOM_COMMANDS, type AgentCommandItem } from './agentCommands';

const plugins = vi.hoisted(() => ({ commands: [] as EnabledSlashCommand[] }));
let catalog: readonly AgentCommandItem[];
let desktop = false;

vi.mock('../../lib/nativeShell', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/nativeShell')>()),
  isDesktopAccessAvailable: () => desktop,
}));

beforeEach(() => {
  catalog = LEGACY_MINDROOM_COMMANDS;
  plugins.commands = [];
  desktop = false;
});

vi.mock('../../plugins/slashCommands', () => ({
  usePluginSlashCommands: () => plugins.commands,
}));
vi.mock('../../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => ({}) as MatrixClient,
}));
vi.mock('../../navigation/useRoomNavigate', () => ({
  useRoomNavigate: () => ({ navigateRoom: () => undefined }),
}));
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => () => undefined,
}));

const room = { roomId: '!room:example.org' } as Room;

const pluginCommand = (name: string): EnabledSlashCommand => ({
  name,
  description: `Plugin ${name}`,
  run: vi.fn(async () => undefined),
});

describe('useCommands with plugin commands', () => {
  it("offers a plugin's command in the command menu and runs it with the room and its arguments", async () => {
    const greet = pluginCommand('greet');
    plugins.commands = [greet];
    const { result } = renderHook(() => useCommands(room, catalog));

    expect(getCommandSuggestions(Object.values(result.current), 'gr')).toEqual([
      expect.objectContaining({ name: 'greet', description: 'Plugin greet' }),
    ]);
    await result.current.greet?.run?.('hello there');
    expect(greet.run).toHaveBeenCalledWith({ room, args: 'hello there', threadId: undefined });
  });

  it("runs a plugin's command in the composer's thread, which the built-in commands ignore", async () => {
    const greet = pluginCommand('greet');
    plugins.commands = [greet];
    const { result } = renderHook(() => useCommands(room, catalog, '$root:example.org'));

    await result.current.greet?.run?.('hello thread');
    expect(greet.run).toHaveBeenCalledWith({
      room,
      args: 'hello thread',
      threadId: '$root:example.org',
    });
    expect(result.current.greet?.inThread).toBe(true);
    expect(result.current.invite?.inThread).toBeUndefined();
  });

  it("keeps a built-in command when a plugin's command has its name", () => {
    const join = pluginCommand('join');
    const me = pluginCommand('me');
    plugins.commands = [join, me];
    const { result } = renderHook(() => useCommands(room, catalog));

    expect(result.current.join?.description).not.toBe('Plugin join');
    expect(result.current.me?.description).not.toBe('Plugin me');
    // `/me` changes the message being sent, which a plugin's command never does.
    expect(result.current.me?.run).toBeUndefined();
    void result.current.join?.run?.('#lobby:example.org').catch(() => undefined);
    expect(join.run).not.toHaveBeenCalled();
  });

  it("offers MindRoom's commands with their / syntax, to send as typed", () => {
    plugins.commands = [];
    const { result } = renderHook(() => useCommands(room, catalog));

    expect(getCommandSuggestions(Object.values(result.current), 'list_')).toEqual([
      expect.objectContaining({ name: 'list_schedules', syntax: '/list_schedules' }),
    ]);
    expect(result.current.schedule).toMatchObject({
      name: 'schedule',
      syntax: '/schedule <task>',
      description: 'Schedule a task for later execution.',
    });
    expect(result.current.schedule?.run).toBeUndefined();
    expect(result.current['reload-plugins']?.syntax).toBe('/reload-plugins');
  });

  it('uses the discovered catalog for slash suggestions and does not translate backend plugin text', () => {
    catalog = [
      { name: 'schedule', syntax: '/schedule <task>', builtin: false, description: 'Plugin text' },
      { name: 'help', syntax: '/help [topic]', builtin: true, description: 'Fallback help' },
      {
        name: 'brew',
        syntax: '/brew <coffee>',
        builtin: false,
        description: 'Make coffee',
        aliases: ['coffee'],
      },
    ];
    const { result } = renderHook(() => useCommands(room, catalog));
    expect(result.current.goal).toBeUndefined();
    expect(result.current.schedule?.description).toBe('Plugin text');
    expect(result.current.help?.description).toBe(
      'Get help about available capabilities or a specific topic.'
    );
    expect(getCommandSuggestions(Object.values(result.current), 'coff')).toMatchObject([
      { name: 'brew', syntax: '/brew <coffee>', description: 'Make coffee' },
    ]);
  });

  it('opens native Computer Access even when the discovered catalog omits desktop', async () => {
    desktop = true;
    catalog = [
      { name: 'desktop', syntax: '/desktop [status]', builtin: true, description: 'Desktop' },
    ];
    const { result, rerender } = renderHook(() => useCommands(room, catalog));
    expect(result.current.desktop).toMatchObject({ runBare: expect.any(Function) });
    catalog = [
      { name: 'brew', syntax: '/brew', builtin: false, description: 'Brew', aliases: ['desktop'] },
    ];
    rerender();
    const store = getDefaultStore();
    try {
      await result.current.desktop?.runBare?.();
      expect(store.get(desktopAccessModalAtom)).toEqual({ roomId: room.roomId });
      expect(result.current.brew?.aliases).toEqual([]);
    } finally {
      closeDesktopAccessModal(store);
    }
  });

  it('opens Computer Access before an enabled desktop plugin can handle bare /desktop', async () => {
    desktop = true;
    const plugin = pluginCommand('desktop');
    plugins.commands = [plugin];
    const { result } = renderHook(() => useCommands(room, catalog));
    const read = (text: string) =>
      readActingCommand(
        [{ type: 'paragraph', children: [{ text }] }] as Descendant[],
        result.current
      );

    const bare = read('/desktop');
    await bare?.run(bare.args);
    const store = getDefaultStore();
    expect(store.get(desktopAccessModalAtom)).toEqual({ roomId: room.roomId });
    expect(plugin.run).not.toHaveBeenCalled();
    closeDesktopAccessModal(store);

    const withArgs = read('/desktop arg');
    await withArgs?.run(withArgs.args);
    expect(plugin.run).toHaveBeenCalledExactlyOnceWith({ room, args: 'arg', threadId: undefined });
    expect(read('!desktop')).toBeUndefined();
    expect(store.get(desktopAccessModalAtom)).toBeNull();
  });

  it("runs Chat's plugin command when MindRoom has a command of the same name", async () => {
    const schedule = pluginCommand('schedule');
    plugins.commands = [schedule];
    catalog = [
      { name: 'schedule', syntax: '/schedule', builtin: false, description: 'Server schedule' },
      {
        name: 'task',
        syntax: '/task',
        builtin: false,
        aliases: ['schedule'],
        description: 'Server task',
      },
      {
        name: 'schedule-more',
        syntax: '/schedule-more',
        builtin: false,
        description: 'Another server command',
      },
    ];
    const { result } = renderHook(() => useCommands(room, catalog));

    expect(result.current.schedule?.description).toBe('Plugin schedule');
    expect(
      getCommandSuggestions(Object.values(result.current), 'schedule').map(({ name }) => name)
    ).toEqual(['schedule']);
    await result.current.schedule?.run?.('coffee');
    expect(schedule.run).toHaveBeenCalledWith({ room, args: 'coffee', threadId: undefined });
  });
});
