import {
  ClientEvent,
  MatrixEventEvent,
  RelationType,
  type MatrixClient,
  type MatrixEvent,
} from 'matrix-js-sdk';
import {
  ACTIVE_STREAM_STATUSES,
  getStreamStatusFromContent,
  hasTerminalStreamMetadata,
  readLiveReplyStatus,
  TERMINAL_STREAM_STATUSES,
} from '../protocol/aiRun';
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
const finishes = new Map<string, number>();
let client: MatrixClient | undefined;

/**
 * Whether the room of `edit` took a redaction of it while it knew the edit only from its message's
 * bundle (eventRevision.ts), whichever way the redaction came: synced or paginated back.
 */
const isRedactedBundledEdit = (edit: MatrixEvent): boolean => {
  const editId = edit.getId();
  return !!editId && !!client?.getRoom(edit.getRoomId())?.redactedBundledEdits.has(editId);
};

const readSynced = (
  event: MatrixEvent,
  read: (content: Record<string, unknown>) => string | undefined
): string | undefined =>
  // Optional calls: thread tests pass edit stand-ins without wire content or decryption state.
  read(event.getWireContent?.() ?? {}) ??
  (event.isDecryptionFailure?.() ? undefined : read(event.getContent()));

/** A finishing edit requires the durable wire status or recognized terminal metadata. */
const isFinishingEdit = (edit: MatrixEvent): boolean => {
  const status = readSynced(edit, getStreamStatusFromContent);
  const terminal = status
    ? TERMINAL_STREAM_STATUSES.has(status)
    : !edit.isDecryptionFailure?.() && hasTerminalStreamMetadata(edit.getContent());
  // A retry can borrow the previous finish, but its own active status wins.
  return terminal && !ACTIVE_STREAM_STATUSES.has(getSyncedStreamStatus(edit) ?? '');
};

/** Live status read from the clear envelope, then the decoded revision. */
export const getSyncedStreamStatus = (event: MatrixEvent): string | undefined =>
  readSynced(event, readLiveReplyStatus);

/**
 * The newest edit of the message `eventId` the sync brought, readable or not, unless the room took
 * its redaction while it knew the edit only from the message's bundle.
 */
export const getSyncedEdit = (eventId: string): MatrixEvent | undefined => {
  const edit = newestEdits.get(eventId);
  return edit && !isRedactedBundledEdit(edit) ? edit : undefined;
};

/** Whether the client can read `edit`: sent in the clear, or decrypted. */
const isReadable = (edit: MatrixEvent): boolean =>
  !edit.isEncrypted?.() || (!!edit.getClearContent?.() && !edit.isDecryptionFailure?.());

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
    if (!newest || edit.getTs() > newest.getTs()) return edit;
    return edit.getTs() === newest.getTs() && isReadable(edit) && !isReadable(newest)
      ? edit
      : newest;
  }, undefined);
};

/**
 * Whether the agent's reply `reply` still streams by the server's word: the stream status that its
 * newest edit the client has, or the reply itself before any edit, carries in the clear. A device
 * that signed in after the reply started cannot decrypt the reply, and may hold none of its edits
 * but those since; it reads the state here (P2-e2ee-F009). Undefined when they say neither.
 */
export const isStreamingByServer = (reply: MatrixEvent): boolean | undefined => {
  if (getFinishingEdit(reply)) return false;
  const replyId = reply.getId();
  const edit = replyId ? getSyncedEdit(replyId) : undefined;
  const newest = edit && edit.getSender() === reply.getSender() ? edit : reply;
  const status = getStreamStatusFromContent(newest.getWireContent?.() ?? {});
  if (!status || TERMINAL_STREAM_STATUSES.has(status)) return status ? false : undefined;
  return ACTIVE_STREAM_STATUSES.has(status) ? true : undefined;
};

/**
 * Whether the reply's stream ended: an edit by its sender finished it, and the reply shows no
 * revision since. Redacting that edit takes the reply back to the one before, which still says it
 * streams, but the stream is over all the same (P3-webkit-cards-F004).
 */
export const hasStreamEnded = (reply: MatrixEvent): boolean => {
  const replyId = reply.getId();
  const sender = reply.getSender();
  return (
    !!replyId &&
    !!sender &&
    finishedAtOrAfter(replyId, sender, (reply.replacingEvent?.() ?? reply).getTs())
  );
};

const finishedAtOrAfter = (replyId: string, sender: string, ts: number): boolean => {
  const finish = finishes.get(finishKey(replyId, sender));
  return finish !== undefined && finish >= ts;
};

/** A synced finish by this client and sender, even if the original reply is off-page. */
export const hasSyncedStreamEnded = (
  mx: MatrixClient,
  replyId: string,
  sender: string,
  latestActiveTs = -Infinity
): boolean => mx === client && finishedAtOrAfter(replyId, sender, latestActiveTs);

const keepNewer = (edits: Map<string, MatrixEvent>, eventId: string, edit: MatrixEvent) => {
  const known = edits.get(eventId);
  if (known && known.getTs() >= edit.getTs() && !isRedactedBundledEdit(known)) return;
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
    const ts = event.getTs();
    if (!sender || finishedAtOrAfter(relation.event_id, sender, ts)) return;
    keepNewest(
      finishes,
      finishKey(relation.event_id, sender),
      ts,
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
