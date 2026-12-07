import type { TFunction } from 'i18next';
import { type Descendant, Editor, Range, Text } from 'slate';
import {
  AutocompletePrefix,
  type AutocompleteQuery,
} from '../editor/autocomplete/autocompleteQuery';
import { BlockType } from '../editor/types';
import { LEGACY_MINDROOM_COMMANDS, type AgentCommandItem } from './commands/agentCommands';
import type { CommandRefusal } from './commands/commandRefusal';
import type { SlashCommand } from './commands/useCommands';
import { readableReason } from '../lib/errorReason';
import type { MidTurnMode } from '../preferences/midTurnModes';

type CommandPrefix = typeof AutocompletePrefix.Command;

/** A `/` word opens the command menu only as the message's first word, where commands go. */
export const isSlashCommandQuery = (
  editor: Editor,
  query: AutocompleteQuery<string> | undefined
): query is AutocompleteQuery<CommandPrefix> => {
  if (query?.prefix !== AutocompletePrefix.Command) return false;
  const before = Editor.string(editor, {
    anchor: Editor.start(editor, []),
    focus: Range.start(query.range),
  });
  return before.trim() === '';
};

/** A complete canonical name stands alone; otherwise rank exact aliases ahead of prefixes. */
export const getCommandSuggestions = <T extends { name: string; aliases?: readonly string[] }>(
  commands: readonly T[],
  typed: string
): T[] => {
  const start = typed.toLowerCase();
  const exactAliases: T[] = [];
  const prefixes: T[] = [];
  for (const command of commands) {
    const name = command.name.toLowerCase();
    if (name === start) return [command];
    const aliases = command.aliases?.map((alias) => alias.toLowerCase()) ?? [];
    if (aliases.includes(start)) exactAliases.push(command);
    else if (name.startsWith(start) || aliases.some((alias) => alias.startsWith(start))) {
      prefixes.push(command);
    }
  }
  return [...exactAliases, ...prefixes];
};

/** The composer's text for a command's arguments: a mention pill reads as its Matrix ID. */
const argumentText = (nodes: Descendant[]): string =>
  nodes
    .map((node) => {
      if (Text.isText(node)) return node.text;
      if (node.type === BlockType.Mention) return node.id;
      const inner = argumentText(node.children);
      return node.type === BlockType.Paragraph ? `${inner}\n` : inner;
    })
    .join('');

export type CommandProblem = {
  message: string;
  allowSendAnyway?: true;
  explicitMode?: MidTurnMode;
};

export const unknownCommandProblem = (
  t: TFunction,
  name: string,
  explicitMode?: MidTurnMode
): CommandProblem => ({
  message: t('featureUi.room.commandAutocomplete.unknown', { command: `/${name}` }),
  allowSendAnyway: true,
  ...(explicitMode !== undefined && { explicitMode }),
});

export type ActingCommand = {
  command: SlashCommand;
  run: (args: string) => Promise<void>;
  args: string;
  inThread?: true;
};

/**
 * The command the composer holds when it is one that acts (`/invite`, `/join`, ...) instead of
 * sending a message, with the text after its name.
 */
export const readActingCommand = (
  document: Descendant[],
  commands: Record<string, SlashCommand>
): ActingCommand | undefined => {
  // A name is a letter, then letters, digits, `_` and `-`, as MindRoom's `/list_schedules`,
  // `/reload-plugins` and `/e2ee` are.
  const match = /^\/([a-z][a-z0-9_-]*)(?:\s+([\s\S]*))?$/.exec(argumentText(document).trim());
  const command = match?.[1] === undefined ? undefined : commands[match[1]];
  if (!match || !command) return undefined;
  const args = match[2] ?? '';
  if (args === '' && command.runBare) return { command, run: command.runBare, args };
  return command.run ? { command, run: command.run, args, inThread: command.inThread } : undefined;
};

/**
 * The name of a `/word` the message starts with that is no command, such as `/foobar` or a typo
 * of one; undefined when the message starts with a command or with anything else. As with the
 * commands themselves, only plain text at the start of the first line counts, and a slash
 * followed by more of a path (`/usr/bin`) is no command at all.
 */
export const readUnknownCommand = (
  document: Descendant[],
  commands: Record<string, SlashCommand>,
  mindroomCommands: readonly AgentCommandItem[]
): string | undefined => {
  const [first] = document;
  if (!first || !('type' in first) || first.type !== BlockType.Paragraph) return undefined;
  const [run] = first.children;
  if (!run || !Text.isText(run)) return undefined;
  const name = /^\/([a-z][a-z0-9_-]*)(?:\s|$)/i.exec(run.text)?.[1];
  if (name === undefined || Object.hasOwn(commands, name)) return undefined;
  // Only the static pre-discovery list needs its old punctuation leniency. The runtime
  // catalog lists accepted aliases explicitly; different punctuation may be conversation.
  const normalize = (word: string) =>
    mindroomCommands === LEGACY_MINDROOM_COMMANDS
      ? word.toLowerCase().replace(/[-_]/g, '')
      : word.toLowerCase();
  const spelling = normalize(name);
  return mindroomCommands.some(
    (command) =>
      normalize(command.name) === spelling ||
      command.aliases?.some((alias) => normalize(alias) === spelling)
  )
    ? undefined
    : name;
};

/** What the composer says when a command did not run: its usage, or the server's reason. */
export const describeCommandFailure = (
  t: TFunction,
  { command }: ActingCommand,
  error: unknown
): string => {
  const name = `/${command.name}`;
  const refusal = (error as { refusal?: CommandRefusal } | undefined)?.refusal;
  if (refusal?.code === 'usage') {
    return t('featureUi.room.commandAutocomplete.usage', {
      command: name,
      usage: command.description,
    });
  }
  return t('featureUi.room.commandAutocomplete.failed', {
    command: name,
    reason: readableReason(error),
  });
};
