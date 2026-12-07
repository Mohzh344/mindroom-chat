import type { TFunction } from 'i18next';

export type AgentCommandItem = {
  name: string;
  syntax: string;
  description: string;
  builtin: boolean;
  aliases?: readonly string[];
};

const legacyCommand = (
  name: string,
  args: string,
  description: string,
  aliases?: readonly string[]
): AgentCommandItem => ({
  name,
  builtin: true,
  syntax: `/${name}${args ? ` ${args}` : ''}`,
  description,
  ...(aliases && { aliases }),
});

// Frozen fallback for rooms without a command catalog (including older MindRoom deployments).
export const LEGACY_MINDROOM_COMMANDS: readonly AgentCommandItem[] = [
  legacyCommand('help', '[topic]', 'Get help about available capabilities or a specific topic.'),
  legacyCommand('reload-plugins', '', 'Reload configured plugins (admin only).'),
  legacyCommand('schedule', '<task>', 'Schedule a task for later execution.'),
  legacyCommand('list_schedules', '', 'List all scheduled tasks.', [
    'listschedule',
    'inspectschedules',
    'inspectschedule',
  ]),
  legacyCommand('cancel_schedule', '<id|all>', 'Cancel one schedule by id or all schedules.'),
  legacyCommand('edit_schedule', '<id> <task>', 'Update an existing schedule task.'),
  legacyCommand('jobs', '', 'List the background jobs running here.'),
  legacyCommand('cancel_job', '<id|all>', 'Cancel one background job by id or all of them here.'),
  legacyCommand('config', '<operation>', 'Manage MindRoom configuration (admin only).'),
  legacyCommand(
    'desktop',
    '[setup|status|confirm|rotate|disconnect]',
    'Manage your Desktop target.'
  ),
  legacyCommand(
    'mode',
    '<agent> minimal|standard|show|reset',
    'Switch one agent between standard tools and a Bash-only interface.'
  ),
  legacyCommand(
    'compact',
    '[agent_or_team]',
    "Compact the agents' context before their next reply in this conversation."
  ),
  legacyCommand(
    'model',
    '[name|list|reset]',
    'Show or switch the model used in the current thread.'
  ),
  legacyCommand(
    'room_model',
    '[name|list|reset]',
    'Show the room model default or switch it (set/reset require a room admin).'
  ),
  legacyCommand(
    'thread_mode',
    '[room|thread|reset|show]',
    'Show or switch the thread mode used in the current room (room admin only).'
  ),
  legacyCommand(
    'reply_mode',
    '[auto|mentions|reset|show]',
    'Show or switch whether agents need a mention to start a conversation here (set/reset require a room admin).'
  ),
  legacyCommand(
    'auto_approve',
    '[<minutes>|<hours>h|off]',
    'Run your tool calls in this thread without approval for a while, or show or end that window.'
  ),
  legacyCommand(
    'encrypt',
    '[confirm]',
    'Review or enable end-to-end encryption for the current room.'
  ),
  legacyCommand('e2ee', '', 'Show encryption diagnostics for the current room.'),
  legacyCommand('hi', '', 'Show welcome information.'),
  legacyCommand('goal', '<task>', 'Keep working on this task until the goal is complete.'),
];

/** Only built-in descriptions have translation keys; backend plugin text is display-only. */
export const agentCommandDescription = (
  t: TFunction,
  { name, description, builtin }: AgentCommandItem
): string =>
  builtin
    ? String(t(`mindroomUi.commands.descriptions.${name}`, { defaultValue: description }))
    : description;

export const mergeRuntimeCommands = (
  catalogs: readonly { runtimeId: string; commands: readonly AgentCommandItem[] }[]
): readonly AgentCommandItem[] => {
  if (!catalogs.length) return LEGACY_MINDROOM_COMMANDS;
  const commands = new Map<string, AgentCommandItem>();
  // Stable runtime order, regardless of reply order. The first entry supplies display text.
  for (const { commands: entries } of [...catalogs].sort((a, b) =>
    a.runtimeId < b.runtimeId ? -1 : a.runtimeId === b.runtimeId ? 0 : 1
  )) {
    for (const entry of entries) {
      const previous = commands.get(entry.name);
      commands.set(
        entry.name,
        previous
          ? {
              ...previous,
              builtin: previous.builtin || entry.builtin,
              aliases: [...new Set([...(previous.aliases ?? []), ...(entry.aliases ?? [])])],
            }
          : entry
      );
    }
  }
  return [...commands.values()];
};
