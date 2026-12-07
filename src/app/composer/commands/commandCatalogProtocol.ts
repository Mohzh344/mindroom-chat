import { isRecord } from '../../lib/isRecord';
import type { AgentCommandItem } from './agentCommands';

export const COMMAND_CATALOG_REQUEST = 'io.mindroom.commands.request';
export const COMMAND_CATALOG_RESPONSE = 'io.mindroom.commands.response';

export const commandCatalogRequest = (requestId: string, roomId: string) => ({
  version: 1 as const,
  request_id: requestId,
  room_id: roomId,
});

const MAX_ALIASES = 16;
const MAX_SYNTAX_LENGTH = 160;
const MAX_DESCRIPTION_LENGTH = 300;
const MAX_RESPONSE_BYTES = 64 * 1024;

const validName = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(value);
const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max;
// The backend counts Python string length (Unicode code points, not UTF-16 code units).
const displayText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && [...value].length <= max;
const onlyKeys = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).every((key) => keys.includes(key));

/** Display metadata only. No response can install a client action. */
export const parseCommandCatalog = (entries: unknown, revision: unknown) => {
  if (!text(revision, 128) || !Array.isArray(entries) || entries.length > 256) return undefined;
  const commands: AgentCommandItem[] = [];
  for (const entry of entries as unknown[]) {
    if (
      !isRecord(entry) ||
      !onlyKeys(entry, ['name', 'syntax', 'description', 'builtin', 'aliases'])
    )
      return undefined;
    const { name, syntax, description, builtin, aliases } = entry;
    if (
      !validName(name) ||
      !displayText(syntax, MAX_SYNTAX_LENGTH) ||
      !syntax.startsWith('/') ||
      !displayText(description, MAX_DESCRIPTION_LENGTH) ||
      typeof builtin !== 'boolean' ||
      !Array.isArray(aliases) ||
      aliases.length > MAX_ALIASES
    )
      return undefined;
    const names: string[] = [];
    for (const alias of aliases as unknown[]) {
      if (!validName(alias)) return undefined;
      names.push(alias);
    }
    commands.push({ name, syntax, description, builtin, aliases: names });
  }
  return { revision, commands };
};

export const parseCommandCatalogResponse = (value: unknown) => {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !onlyKeys(value, ['version', 'request_id', 'room_id', 'revision', 'commands']) ||
    !text(value.request_id, 128) ||
    !value.request_id ||
    !text(value.room_id, 1024) ||
    !value.room_id
  )
    return undefined;
  const catalog = parseCommandCatalog(value.commands, value.revision);
  if (!catalog) return undefined;
  const response = { ...commandCatalogRequest(value.request_id, value.room_id), ...catalog };
  // Match Python's json.dumps: escape non-ASCII code units and space separators outside strings.
  const bytes = JSON.stringify(response)
    .replace(/[^\x20-\x7e]/g, '\\u0000')
    .replace(/"(?:[^"\\]|\\.)*"|[:,]/g, (token) =>
      token.length === 1 ? `${token} ` : token
    ).length;
  return bytes <= MAX_RESPONSE_BYTES ? response : undefined;
};
