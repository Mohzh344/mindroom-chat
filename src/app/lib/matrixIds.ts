// Matrix identifiers (client-server specification, "Identifier Grammar"): a sigil, a localpart
// without colons, then the server name, which may carry a port.
// eslint-disable-next-line no-control-regex
const ASCII_CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const USER_ID = /^@[^:\s]+:\S+$/;
const ROOM_ID = /^![^:\s]+(?::\S+)?$/;
const ROOM_ALIAS = /^#[^:\s]+:\S+$/;
const EVENT_ID = /^\$\S+$/;
const SERVER_NAME = /^(\[[0-9a-f:.]+\]|[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})*)(?::(\d{1,5}))?$/i;

export const isUserId = (id: unknown): boolean => typeof id === 'string' && USER_ID.test(id);

/** Validates a user ID at a trust boundary, including its Matrix server name (not a URL). */
export const isStrictMatrixUserId = (id: unknown): boolean => {
  if (typeof id !== 'string' || !isUserId(id) || ASCII_CONTROL_CHARS.test(id)) return false;
  if (new TextEncoder().encode(id).length > 255) return false;
  const match = SERVER_NAME.exec(id.slice(id.indexOf(':') + 1));
  if (!match) return false;
  const [, host, port] = match;
  if (!host || (port !== undefined && Number(port) > 65535)) return false;
  if (host.startsWith('[')) return URL.canParse(`http://${host}`);
  return !/^\d+(?:\.\d+){3}$/.test(host) || host.split('.').every((part) => Number(part) <= 255);
};

export const isRoomId = (id: unknown): boolean => typeof id === 'string' && ROOM_ID.test(id);
export const isRoomAlias = (id: unknown): boolean => typeof id === 'string' && ROOM_ALIAS.test(id);
export const isEventId = (id: unknown): id is string =>
  typeof id === 'string' && !ASCII_CONTROL_CHARS.test(id) && EVENT_ID.test(id);
