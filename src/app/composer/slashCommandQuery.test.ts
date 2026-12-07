import type { Descendant } from 'slate';
import { describe, expect, it } from 'vitest';
import { getCommandSuggestions, readActingCommand, readUnknownCommand } from './slashCommandQuery';
import type { SlashCommand } from './commands/useCommands';
import { LEGACY_MINDROOM_COMMANDS } from './commands/agentCommands';

const commands = {
  me: { name: 'me', description: 'Send an action.' },
  kick: { name: 'kick', description: 'Kick a user.', run: async () => undefined },
  // MindRoom's commands, which the room's agents answer, are sent as typed.
  list_schedules: { name: 'list_schedules', description: 'List all scheduled tasks.' },
  'reload-plugins': { name: 'reload-plugins', description: 'Reload configured plugins.' },
  e2ee: { name: 'e2ee', description: 'Show encryption diagnostics.' },
} as unknown as Record<string, SlashCommand>;

const line = (...children: unknown[]) => ({ type: 'paragraph', children }) as Descendant;

const unknown = (document: Descendant[]) =>
  readUnknownCommand(document, commands, LEGACY_MINDROOM_COMMANDS);

describe('readUnknownCommand', () => {
  it('names a leading /word that is no command', () => {
    expect(unknown([line({ text: '/foobar unknown command' })])).toBe('foobar');
    expect(unknown([line({ text: '/kik @ada:example.org' })])).toBe('kik');
    expect(unknown([line({ text: '/constructor' })])).toBe('constructor');
    expect(unknown([line({ text: '/zz' })])).toBe('zz');
    expect(unknown([line({ text: '/list_jobs now' })])).toBe('list_jobs');
    expect(unknown([line({ text: '/reload-all' })])).toBe('reload-all');
    expect(unknown([line({ text: '/e2e' })])).toBe('e2e');
    // Only MindRoom's commands match in any case; a built-in keeps its exact name.
    expect(unknown([line({ text: '/Me waves' })])).toBe('Me');
  });

  it("knows MindRoom's commands in any case, as MindRoom reads them", () => {
    ['/Schedule in 5 min do x', '/LIST_SCHEDULES', '/Reload-Plugins', '/E2ee', '/Compact'].forEach(
      (text) => expect(unknown([line({ text })]), text).toBeUndefined()
    );
  });

  it.each(['/goal review the release notes', '/Goal review the release notes', '/goal'])(
    'leaves %s for MindRoom to handle',
    (text) => {
      const document = [line({ text })];
      expect(unknown(document)).toBeUndefined();
      expect(readActingCommand(document, commands)).toBeUndefined();
    }
  );

  it("knows the other spellings MindRoom reads of its commands' names", () => {
    [
      '/auto-approve off',
      '/autoapprove on',
      '/reload_plugins',
      '/room-model sonnet',
      '/roommodel',
      '/thread-mode room',
      '/reply-mode',
      '/cancel-schedule 1',
      '/edit-schedule 1 in 5 min',
      '/cancel-job 1',
      '/list-schedules',
      '/listschedules',
      '/listschedule',
      '/inspect_schedules',
      '/Inspect-Schedule',
      '/inspectschedules',
    ].forEach((text) => expect(unknown([line({ text })]), text).toBeUndefined());
    // Only `/list_schedules` has other words; a near miss of the others is still no command.
    expect(unknown([line({ text: '/inspect_jobs' })])).toBe('inspect_jobs');
    expect(unknown([line({ text: '/auto-approved' })])).toBe('auto-approved');
    expect(unknown([line({ text: '/list-schedule-all' })])).toBe('list-schedule-all');
  });

  it('uses only the active catalog for MindRoom spellings and aliases', () => {
    const active = [
      {
        name: 'brew',
        syntax: '/brew',
        description: 'Make coffee',
        builtin: false,
        aliases: ['make-coffee'],
      },
    ];
    expect(readUnknownCommand([line({ text: '/Make-Coffee' })], commands, active)).toBeUndefined();
    expect(readUnknownCommand([line({ text: '/Make_Coffee' })], commands, active)).toBe(
      'Make_Coffee'
    );
    expect(readUnknownCommand([line({ text: '/inspectschedule' })], commands, active)).toBe(
      'inspectschedule'
    );
  });

  it('leaves commands, paths, quotes and text that does not start with a slash alone', () => {
    [
      '/me waves',
      '/kick @ada:example.org',
      '/list_schedules',
      '/reload-plugins',
      '/e2ee',
      '//foobar escaped',
      '/2024 was a year',
      '/usr/bin is a path',
      '/ alone',
      ' /foobar after a space',
      'see /foobar',
      '> /foobar',
    ].forEach((text) => expect(unknown([line({ text })]), text).toBeUndefined());
    const codeBlock = {
      type: 'code-block',
      children: [{ type: 'code-line', children: [{ text: '/foobar' }] }],
    };
    expect(unknown([codeBlock as unknown as Descendant])).toBeUndefined();
  });
});

describe('readActingCommand', () => {
  it('runs only commands that act, and leaves the others, MindRoom ones included, to send', () => {
    expect(readActingCommand([line({ text: '/kick @ada:example.org' })], commands)).toMatchObject({
      args: '@ada:example.org',
    });
    ['/me waves', '/list_schedules', '/reload-plugins', '/e2ee now'].forEach((text) =>
      expect(readActingCommand([line({ text })], commands), text).toBeUndefined()
    );
  });
});

describe('getCommandSuggestions', () => {
  it('prefers canonical names and exact aliases over prefixes', () => {
    const substring = { name: 'publish-draft' };
    const prefix = { name: 'draft-status' };
    const alias = { name: 'write-draft', aliases: ['draft'] };
    const exact = { name: 'draft' };
    expect(getCommandSuggestions([substring, prefix, alias], 'DrAfT')).toEqual([alias, prefix]);
    expect(getCommandSuggestions([substring, prefix, alias, exact], 'DrAfT')).toEqual([exact]);
  });

  it('does not suggest /leave for /eave', () => {
    expect(getCommandSuggestions([{ name: 'leave' }], 'eave')).toEqual([]);
  });
});
