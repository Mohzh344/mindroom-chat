import {
  EventType,
  RelationType,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { isRecord } from '../../lib/isRecord';
import { matchesEnum } from '../../lib/matchesEnum';
import { isMindroomAgentUserIdForViewer } from '../../matrix/protocol/agentIdentity';

const MAX_RELOAD_AGE = 60_000;
const MAX_RECENT_RELOADS = 64;

const repliesTo = (content: Record<string, unknown>, eventId: string | undefined): boolean => {
  const relation = content['m.relates_to'];
  if (!eventId || !isRecord(relation) || relation.is_falling_back === true) return false;
  // MindRoom sends an unquoted reply outside threads, and a standard reply inside threads.
  const reply = relation['m.in_reply_to'] ?? relation['io.mindroom.in_reply_to'];
  return isRecord(reply) && reply.event_id === eventId;
};

/** Track the latest reload with its Matrix room, independently of composer subscriptions. */
export const createPluginReloadObserver = (mx: MatrixClient) => {
  const reloads = new WeakMap<Room, { command: MatrixEvent; seen: Set<string>; replied?: true }>();
  return (event: MatrixEvent) => {
    const roomId = event.getRoomId();
    const sender = event.getSender();
    if (
      !roomId ||
      !sender ||
      event.status ||
      !matchesEnum(event.getType(), EventType.RoomMessage) ||
      event.isRedacted() ||
      event.getRelation()?.rel_type === RelationType.Replace
    )
      return undefined;
    const room = mx.getRoom(roomId);
    if (room?.getMember(sender)?.membership !== 'join') return undefined;

    const reload = reloads.get(room);
    const content = event.getOriginalContent<Record<string, unknown>>();
    const { msgtype, body } = content;
    if (
      msgtype === 'm.text' &&
      typeof body === 'string' &&
      /^[!/]reload[-_]plugins$/i.test(body.trim())
    ) {
      // Sync, decryption and the confirmed local echo can all report the same command.
      const eventId = event.getId();
      if (!eventId || reload?.seen.has(eventId) || event.getLocalAge() >= MAX_RELOAD_AGE)
        return undefined;
      const seen = reload?.seen ?? new Set<string>();
      seen.add(eventId);
      if (seen.size > MAX_RECENT_RELOADS) seen.delete(seen.values().next().value!);
      reloads.set(room, { command: event, seen });
      return { room, isCommand: true };
    }
    if (
      reload &&
      !reload.replied &&
      reload.command.getLocalAge() < MAX_RELOAD_AGE &&
      isMindroomAgentUserIdForViewer(sender, mx.getUserId()) &&
      repliesTo(content, reload.command.getId())
    ) {
      reload.replied = true;
      return { room, isCommand: false };
    }
    return undefined;
  };
};
