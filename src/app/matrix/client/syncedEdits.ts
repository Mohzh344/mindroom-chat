import {
  ClientEvent,
  MatrixEventEvent,
  RelationType,
  type MatrixClient,
  type MatrixEvent,
} from 'matrix-js-sdk';
import {
  getStreamStatusFromContent,
  hasTerminalStreamMetadata,
  readOwnReplyPhase,
  readReplyPhase,
  TERMINAL_STREAM_STATUSES,
  type ReplyPhase,
} from '../protocol/aiRun';
import { isEventOrderedAfter, isEventOrderedAfterKey } from '../editEvent';
import { canReadAgentWireMetadata } from '../protocol/untrustedContent';
import { isRecord } from '../../lib/isRecord';

// The SDK puts an edit on its message, and among the message's relations, only once it decrypted
// the edit, and never one it cannot decrypt. So a device without the key of an edit never learned
// of it: a row showed no note on an edit it could not read until a reload brought the server's
// bundled copy (P2-e2ee-F006), a device without the room's keys showed a stopped reply as
// streaming for good (P2-e2ee-F002), and unread counts depended on the order things decrypted in
// (P2-lane2-F005). This keeps, per message, the newest edit the sync brought and the edit that
// finished an agent's streamed reply, readable or not: the relation and MindRoom's stream status
// stay outside the encrypted payload.

/**
 * Messages each map keeps. A full map drops the message it heard of longest ago, and no more:
 * what the readers read of every other message stays as it was, and they are told of the dropped
 * one (`onSyncedEditForgotten`).
 */
const REMEMBERED_LIMIT = 5000;

const forgottenListeners = new Set<(messageId: string) => void>();

/**
 * Calls `listener` with each message a full map drops: what this module says of that message may
 * differ from then on, and no event of a room tells so. Returns a function that stops it.
 */
export const onSyncedEditForgotten = (listener: (messageId: string) => void): (() => void) => {
  forgottenListeners.add(listener);
  return () => {
    forgottenListeners.delete(listener);
  };
};

/** Keeps `value` as the map's newest entry; a `Map` lists its entries oldest first. */
const keepNewest = <Value>(
  map: Map<string, Value>,
  key: string,
  value: Value,
  messageIdOf = (key: string) => key
) => {
  map.delete(key);
  if (map.size >= REMEMBERED_LIMIT) {
    const [oldest] = map.keys();
    if (oldest !== undefined) {
      map.delete(oldest);
      forgottenListeners.forEach((listener) => listener(messageIdOf(oldest)));
    }
  }
  map.set(key, value);
};

// By message ID, which no two rooms or accounts share for different events.
const newestEdits = new Map<string, MatrixEvent>();
const finishingEdits = new Map<string, MatrixEvent>();
// Keep a finish even after the edit is redacted. A wrong-sender edit must not overwrite it.
const finishKey = (messageId: string, sender: string) => `${messageId}\0${sender}`;
type EventOrderKey = { ts: number; id: string };
const finishes = new Map<string, EventOrderKey>();
let client: MatrixClient | undefined;

/**
 * Whether the room of `edit` took a redaction of it while it knew the edit only from its message's
 * bundle (eventRevision.ts), whichever way the redaction came: synced or paginated back.
 */
const isRedactedBundledEdit = (edit: MatrixEvent): boolean => {
  const editId = edit.getId();
  return !!editId && !!client?.getRoom(edit.getRoomId())?.redactedBundledEdits.has(editId);
};

/** For presentation, read through the guard; encrypted envelopes are a trusted fallback only. */
const readSynced = <T>(
  event: MatrixEvent,
  read: (content: Record<string, unknown>) => T | undefined
): T | undefined =>
  (isReadable(event) ? read(event.getContent()) : undefined) ??
  (event.isEncrypted?.() && canReadAgentWireMetadata(event.getSender())
    ? read(event.getWireContent())
    : undefined);

/** Unread accounting follows the server's wire status regardless of the sender's UI trust. */
const isFinishingEdit = (edit: MatrixEvent): boolean => {
  const wire = edit.getWireContent?.() ?? {};
  const status = getStreamStatusFromContent(wire);
  if (status) {
    return TERMINAL_STREAM_STATUSES.has(status) && readOwnReplyPhase(wire) === 'ended';
  }
  if (edit.isDecryptionFailure?.()) return false;
  const content = edit.getContent();
  return hasTerminalStreamMetadata(content) && readOwnReplyPhase(content) === 'ended';
};

/** Lifecycle evidence from the decoded revision, then the trusted encrypted envelope. */
export const getSyncedReplyPhase = (event: MatrixEvent): ReplyPhase | undefined =>
  readSynced(event, readReplyPhase);

/**
 * The newest edit of the message `eventId` the sync brought, readable or not, unless the room took
 * its redaction while it knew the edit only from the message's bundle.
 */
export const getSyncedEdit = (eventId: string): MatrixEvent | undefined => {
  const edit = newestEdits.get(eventId);
  return edit && !edit.isRedacted() && !isRedactedBundledEdit(edit) ? edit : undefined;
};

/** Whether the client can read `edit`: sent in the clear, or decrypted. */
const isReadable = (edit: MatrixEvent): boolean =>
  !edit.isEncrypted?.() || (!!edit.getClearContent?.() && !edit.isDecryptionFailure?.());

const isNewerEditCopy = (edit: MatrixEvent, known: MatrixEvent): boolean =>
  isEventOrderedAfter(edit, known) ||
  (edit.getId() === known.getId() && isReadable(edit) && !isReadable(known));

/** The latest known replacement by the reply's sender, including edits still encrypted. */
export const getLatestSyncedReplyRevision = (
  roomId: string | undefined,
  replyId: string | undefined,
  sender: string | undefined,
  reply?: MatrixEvent,
  shown?: MatrixEvent
): MatrixEvent | undefined => {
  const applied = shown ?? reply?.replacingEvent?.();
  const current =
    applied && applied.getSender() === sender && !applied.isRedacted?.() ? applied : reply;
  const edit = replyId ? getSyncedEdit(replyId) : undefined;
  return edit &&
    edit.getSender() === sender &&
    edit.getRoomId() === roomId &&
    (!current || current === reply || isNewerEditCopy(edit, current))
    ? edit
    : current;
};

/**
 * The edit of `reply` by its sender that finished its stream, if the client has one. Of two copies
 * of one edit, the readable one: the server's copy bundled with the reply stays encrypted until the
 * reply is shown, while the SDK decrypts the copy the sync brought.
 */
export const getFinishingEdit = (reply: MatrixEvent): MatrixEvent | undefined => {
  const replyId = reply.getId();
  const candidates = [reply.replacingEvent?.(), replyId ? finishingEdits.get(replyId) : undefined];
  return candidates.reduce<MatrixEvent | undefined>((newest, edit) => {
    if (!edit || edit.getSender() !== reply.getSender() || !isFinishingEdit(edit)) return newest;
    return !newest || isNewerEditCopy(edit, newest) ? edit : newest;
  }, undefined);
};

/** Phase of the latest known revision, falling back to any shown or remembered finish. */
export const getCurrentReplyPhase = (
  reply: MatrixEvent,
  shown?: MatrixEvent
): ReplyPhase | undefined => {
  const latest = latestRevision(reply, shown);
  return canReadAgentWireMetadata(reply.getSender()) && hasStreamEnded(reply, latest)
    ? 'ended'
    : getSyncedReplyPhase(latest);
};

const latestRevision = (reply: MatrixEvent, shown?: MatrixEvent): MatrixEvent =>
  getLatestSyncedReplyRevision(
    reply.getRoomId?.(),
    reply.getId(),
    reply.getSender(),
    reply,
    shown
  ) ?? reply;

/** A durable finish still counts after redaction, but not after a newer revision resumes. */
export const hasStreamEnded = (reply: MatrixEvent, latest = latestRevision(reply)): boolean => {
  const id = reply.getId();
  const sender = reply.getSender();
  const phase = readSynced(latest, readOwnReplyPhase);
  const resumed = phase === 'live' || phase === 'paused' ? latest : undefined;
  if (id && sender && finishedAtOrAfter(id, sender, resumed)) return true;
  const finish = getFinishingEdit(reply);
  return !!finish && (!resumed || !isEventOrderedAfter(resumed, finish));
};

const finishedAtOrAfter = (replyId: string, sender: string, revision?: MatrixEvent): boolean => {
  const finish = finishes.get(finishKey(replyId, sender));
  return !!finish && (!revision || !isEventOrderedAfterKey(revision, finish.ts, finish.id));
};

/** A synced finish by this client and sender, even if the original reply is off-page. */
export const hasSyncedStreamEnded = (
  mx: MatrixClient,
  replyId: string,
  sender: string,
  latestActive?: MatrixEvent
): boolean => mx === client && finishedAtOrAfter(replyId, sender, latestActive);

const keepNewer = (edits: Map<string, MatrixEvent>, eventId: string, edit: MatrixEvent) => {
  const known = edits.get(eventId);
  if (known && !isNewerEditCopy(edit, known) && !isRedactedBundledEdit(known)) return;
  keepNewest(edits, eventId, edit);
};

/**
 * Keeps the edits the client's sync brings, in place of another client's; call it before the
 * client starts.
 */
export const keepSyncedEdits = (mx: MatrixClient): (() => void) => {
  newestEdits.clear();
  finishingEdits.clear();
  finishes.clear();
  client = mx;
  const remember = (event: MatrixEvent) => {
    const relation: unknown = event.getWireContent()['m.relates_to'];
    if (!isRecord(relation) || relation.rel_type !== RelationType.Replace) return;
    if (typeof relation.event_id !== 'string' || event.isRedacted()) return;
    if (!isRedactedBundledEdit(event)) keepNewer(newestEdits, relation.event_id, event);
    if (!isFinishingEdit(event)) return;
    keepNewer(finishingEdits, relation.event_id, event);
    const sender = event.getSender();
    if (!sender || finishedAtOrAfter(relation.event_id, sender, event)) return;
    keepNewest(
      finishes,
      finishKey(relation.event_id, sender),
      { ts: event.getTs(), id: event.getId() ?? '' },
      (key) => key.split('\0')[0] ?? key
    );
  };
  // A room the account forgets goes with its record of redacted edits, so its newest kept edits
  // go too.
  const forgetRoom = (roomId: string) => {
    newestEdits.forEach((edit, messageId) => {
      if (edit.getRoomId() === roomId) newestEdits.delete(messageId);
    });
  };
  mx.on(ClientEvent.Event, remember);
  mx.on(MatrixEventEvent.Decrypted, remember);
  mx.on(ClientEvent.DeleteRoom, forgetRoom);
  return () => {
    mx.removeListener(ClientEvent.Event, remember);
    mx.removeListener(MatrixEventEvent.Decrypted, remember);
    mx.removeListener(ClientEvent.DeleteRoom, forgetRoom);
  };
};
