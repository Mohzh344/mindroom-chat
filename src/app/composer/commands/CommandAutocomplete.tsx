import { Fragment, useCallback, useId, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Editor, Transforms } from 'slate';
import { config, Line, Text } from 'folds';
import { AutocompleteMenu } from '../../editor/autocomplete/AutocompleteMenu';
import {
  AutocompletePrefix,
  type AutocompleteQuery,
} from '../../editor/autocomplete/autocompleteQuery';
import { pickOnTab, useAutocompletePick } from '../../editor/autocomplete/useAutocompletePick';
import { MenuItem } from '../../ui/glass/GlassPrimitives';
import { getCommandSuggestions } from '../slashCommandQuery';
import { agentCommandDescription, type AgentCommandItem } from './agentCommands';

/** Who implements a command: this app, or MindRoom, whose agents answer it in the room. */
export type CommandSource = 'app' | 'mindroom';

/** Source order for equal-ranked matches; commands without a source have no section label. */
const SECTIONS = [undefined, 'mindroom', 'app'] as const;

const SECTION_LABELS = {
  app: 'featureUi.room.commandAutocomplete.thisApp',
  mindroom: 'featureUi.room.commandAutocomplete.mindroomAgents',
} as const;

/** A command the menu can offer. */
export type CommandMenuItem = {
  name: string;
  /** Which section lists it; the `!` menu's commands have none. */
  source?: CommandSource;
  /** What the command does, in the person's language. */
  description: string;
  /** How to call it, with its arguments; without one the row shows the prefix and the name. */
  syntax?: string;
  aliases?: readonly string[];
};

type CommandAutocompleteProps = {
  editor: Editor;
  query: AutocompleteQuery<string>;
  /** The menu's heading. */
  title: string;
  /** Every command the menu can offer, in display order for equally ranked matches. */
  commands: readonly CommandMenuItem[];
  requestClose: () => void;
};

// A button centers its text; the command starts at the reading edge like other menus, and keeps
// its width on narrow screens, where the description is cut instead (a longer one than the row
// is cut too).
const labelStyle = {
  flexGrow: 1,
  flexShrink: 0,
  maxWidth: '100%',
  fontFamily: 'var(--font-mono)',
  textAlign: 'start',
} as const;

// The label lines up with the commands under it.
const sectionLabelStyle = {
  paddingInline: config.space.S400,
  paddingBlock: config.space.S100,
} as const;

const separatorStyle = { marginBlock: config.space.S100 } as const;

/**
 * The command menu, open while the message's first word starts with a command prefix (`/` or
 * `!`). Picking a match (click, Tab or Enter) writes the prefix and name into the composer.
 * Better matches go first, with MindRoom ahead of app commands of the same rank.
 */
export function CommandAutocomplete({
  editor,
  query,
  title,
  commands,
  requestClose,
}: CommandAutocompleteProps) {
  const { t } = useTranslation();
  const sectionId = useId();
  const { matching, sections } = useMemo(() => {
    const bySource = SECTIONS.flatMap((source) =>
      commands.filter((item) => item.source === source)
    );
    const matching = getCommandSuggestions(bySource, query.text);
    const sections: CommandMenuItem[][] = [];
    for (const item of matching) {
      const previous = sections.at(-1);
      if (previous && previous[0]?.source === item.source) previous.push(item);
      else sections.push([item]);
    }
    return { matching, sections };
  }, [commands, query.text]);

  const pick = useCallback(
    ({ name }: CommandMenuItem) => {
      Transforms.select(editor, query.range);
      Editor.insertText(editor, `${query.prefix}${name} `);
      requestClose();
    },
    [editor, query.prefix, query.range, requestClose]
  );

  // The caret stays in the composer, so Tab and Enter there take the first command.
  const hasSuggestions = useAutocompletePick(matching, pick);
  if (!hasSuggestions) return null;

  // Slash command rows carry their name for the browser tests.
  const isSlash = query.prefix === AutocompletePrefix.Command;
  const renderRow = (command: CommandMenuItem) => (
    <MenuItem
      key={command.name}
      as="button"
      type="button"
      radii="300"
      data-slash-command={isSlash ? command.name : undefined}
      onKeyDown={pickOnTab(() => pick(command))}
      onClick={() => pick(command)}
      after={
        <Text size="T200" priority="300" truncate>
          {command.description}
        </Text>
      }
    >
      <Text style={labelStyle} size="B400" truncate>
        {command.syntax ?? `${query.prefix}${command.name}`}
      </Text>
    </MenuItem>
  );
  return (
    <AutocompleteMenu requestClose={requestClose} headerContent={<Text size="L400">{title}</Text>}>
      {sections.map((items, index) => {
        const source = items[0]?.source;
        const rows = items.map(renderRow);
        if (!source) return <Fragment key="all">{rows}</Fragment>;
        const labelId = `${sectionId}-${index}`;
        return (
          <Fragment key={items[0]?.name}>
            {index > 0 && <Line variant="Surface" size="300" style={separatorStyle} />}
            <div role="group" aria-labelledby={labelId}>
              <Text id={labelId} size="L400" priority="300" style={sectionLabelStyle}>
                {t(SECTION_LABELS[source])}
              </Text>
              {rows}
            </div>
          </Fragment>
        );
      })}
    </AutocompleteMenu>
  );
}

type AgentCommandAutocompleteProps = Pick<
  CommandAutocompleteProps,
  'editor' | 'query' | 'requestClose'
> & {
  catalog: readonly AgentCommandItem[];
};

/** The command menu for MindRoom's `!` commands, which the room's agents answer. */
export function AgentCommandAutocomplete({ catalog, ...props }: AgentCommandAutocompleteProps) {
  const { t } = useTranslation();
  const commands = useMemo(
    () =>
      catalog.map((entry) => ({
        name: entry.name,
        aliases: entry.aliases,
        syntax: `!${entry.syntax.slice(1)}`,
        description: agentCommandDescription(t, entry),
      })),
    [catalog, t]
  );
  return (
    <CommandAutocomplete
      {...props}
      title={t('mindroomUi.commands.mindroomCommandAutocomplete.mindroomCommands')}
      commands={commands}
    />
  );
}
