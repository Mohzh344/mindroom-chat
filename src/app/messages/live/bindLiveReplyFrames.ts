import { useEffect } from 'react';
import {
  ClientEvent,
  EventType,
  MatrixEvent,
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  type MatrixClient,
} from 'matrix-js-sdk';
import { isRecord } from '../../lib/isRecord';
import { matchesEnum } from '../../lib/matchesEnum';
import {
  getSyncedEdit,
  getSyncedStreamStatus,
  hasSyncedStreamEnded,
} from '../../matrix/client/syncedEdits';
import { isMindroomAgentUserIdForViewer } from '../../matrix/protocol/agentIdentity';
import {
  isLiveReplyStatus,
  LIVE_FRAME_EVENT_TYPE,
  parseLiveFrame,
} from '../../matrix/protocol/liveFrame';
import { isEventOrderedAfter } from '../../matrix/room';
import { getLiveReplyStore, type LiveReplyStore } from './liveReplyStore';

/** The patched SDK keeps decryption failures with this id prefix out of its key retries. */
export const SYNTHETIC_EVENT_ID_PREFIX = '$io.mindroom.live.';

/**
 * Hands the content of each `eventType` frame the client syncs to `receive` until the returned
 * function runs. Room and sender come from the sync section that delivered a frame, never from
 * its content, and only MindRoom's own accounts may send frames. In an encrypted room only
 * encrypted frames count, each decrypted as a room event whose id starts with `idPrefix`.
 * One queue keeps frames in arrival order across asynchronous decryption.
 */
export const bindLiveFrames = (
  mx: MatrixClient,
  eventType: string,
  idPrefix: string,
  receive: (roomId: string, sender: string, content: unknown) => void
): (() => void) => {
  let queue = Promise.resolve();
  let syntheticEvents = 0;
  let bound = true;

  const decryptFrame = async (
    roomId: string,
    sender: string,
    encrypted: Record<string, unknown>,
    ts: number
  ): Promise<unknown> => {
    syntheticEvents += 1;
    const event = new MatrixEvent({
      type: 'm.room.encrypted',
      content: encrypted,
      sender,
      room_id: roomId,
      event_id: `${idPrefix}${syntheticEvents}`,
      origin_server_ts: ts,
    });
    await mx.decryptEventIfNeeded(event);
    if (event.isDecryptionFailure() || event.getType() !== eventType) return undefined;
    return event.getContent();
  };

  const onEvent = (event: MatrixEvent) => {
    if (event.getType() !== eventType) return;
    const roomId = event.getRoomId();
    const sender = event.getSender();
    const room = roomId ? mx.getRoom(roomId) : null;
    if (!roomId || !sender || !room) return;
    if (!isMindroomAgentUserIdForViewer(sender, mx.getUserId() ?? undefined)) return;
    const content = event.getContent();
    const encrypted = room.hasEncryptionStateEvent();
    // An encrypted room accepts only encrypted frames.
    if (encrypted && !isRecord(content.encrypted)) return;
    const ts = event.getTs();
    queue = queue
      .then(async () => {
        const frameContent = encrypted
          ? await decryptFrame(roomId, sender, content.encrypted, ts)
          : content;
        if (bound && frameContent !== undefined) receive(roomId, sender, frameContent);
      })
      // A frame that cannot be read is lost like any other; the queue must keep going.
      .catch(() => undefined);
  };

  mx.on(ClientEvent.Event, onEvent);
  return () => {
    bound = false;
    mx.removeListener(ClientEvent.Event, onEvent);
  };
};

const endsLiveReply = (event: MatrixEvent, status = getSyncedStreamStatus(event)): boolean => {
  if (status !== undefined) return !isLiveReplyStatus(status);
  // An unreadable edit without clear stream status says nothing until it decrypts.
  return event.isRelation(RelationType.Replace) && isRecord(event.getContent()['m.new_content']);
};

const latestReplyRevision = (
  roomId: string,
  replyId: string,
  sender: string,
  reply?: MatrixEvent
): MatrixEvent | undefined => {
  const current = reply?.replacingEvent() ?? reply;
  const edit = getSyncedEdit(replyId);
  return edit?.getSender() === sender &&
    edit.getRoomId() === roomId &&
    (!current || isEventOrderedAfter(edit, current))
    ? edit
    : current;
};

/**
 * Feeds the client's `io.mindroom.live` frames into its live reply store until the returned
 * function runs, which also clears the store.
 */
export const bindLiveReplyFrames = (
  mx: MatrixClient,
  store: LiveReplyStore = getLiveReplyStore(mx)
): (() => void) => {
  const replyEnded = (
    roomId: string,
    replyId: string,
    sender: string,
    reply?: MatrixEvent
  ): boolean => {
    if (reply && (reply.isRedacted() || reply.getSender() !== sender)) return true;
    const latest = latestReplyRevision(roomId, replyId, sender, reply);
    const status = latest && getSyncedStreamStatus(latest);
    if (latest && endsLiveReply(latest, status)) return true;
    const activeTs = latest && isLiveReplyStatus(status) ? latest.getTs() : undefined;
    return hasSyncedStreamEnded(mx, replyId, sender, activeTs);
  };
  const onReplyRevision = (reply: MatrixEvent) => {
    const roomId = reply.getRoomId();
    const replyId = reply.getId();
    if (!roomId || !replyId) return;
    const sender = store.get(roomId, replyId)?.sender;
    if (sender && replyEnded(roomId, replyId, sender, reply)) store.drop(roomId, replyId);
  };
  const onRedaction = (event: MatrixEvent) => {
    // Only a server redaction can end another sender's reply.
    if (event.status || !matchesEnum(event.getWireType(), EventType.RoomRedaction)) return;
    const roomId = event.getRoomId();
    const target: unknown = event.event.redacts ?? event.getWireContent().redacts;
    if (roomId && typeof target === 'string') store.drop(roomId, target);
  };
  const onDurableEvent = (event: MatrixEvent) => {
    const roomId = event.getRoomId();
    if (!roomId) return;
    onReplyRevision(event);
    if (event.isRedacted()) return;
    const relation = event.getRelation();
    if (relation?.rel_type !== RelationType.Replace || typeof relation.event_id !== 'string')
      return;
    const replyId = relation.event_id;
    const sender = store.get(roomId, replyId)?.sender;
    if (!sender || sender !== event.getSender() || !endsLiveReply(event)) return;
    // A late decryption of an older finish does not stop a reply that has since resumed.
    const reply = mx.getRoom(roomId)?.findEventById(replyId);
    const latest = latestReplyRevision(roomId, replyId, sender, reply);
    if (
      latest &&
      isEventOrderedAfter(latest, event) &&
      isLiveReplyStatus(getSyncedStreamStatus(latest))
    ) {
      return;
    }
    store.drop(roomId, replyId);
  };
  const onEvent = (event: MatrixEvent) => {
    onRedaction(event);
    onDurableEvent(event);
  };
  mx.on(ClientEvent.Event, onEvent);
  mx.on(MatrixEventEvent.Decrypted, onDurableEvent);
  mx.on(RoomEvent.Redaction, onRedaction);
  // The mapper applies a first bundled replacement before it forwards Replaced on that event.
  mx.on(RoomEvent.Timeline, onReplyRevision);
  mx.on(MatrixEventEvent.Replaced, onReplyRevision);
  const unbind = bindLiveFrames(
    mx,
    LIVE_FRAME_EVENT_TYPE,
    SYNTHETIC_EVENT_ID_PREFIX,
    (roomId, sender, content) => {
      const frame = parseLiveFrame(content);
      if (!frame) return;
      const room = mx.getRoom(roomId);
      if (!room) return;
      if (replyEnded(roomId, frame.reply, sender, room.findEventById(frame.reply))) {
        if (store.get(roomId, frame.reply)?.sender === sender) store.drop(roomId, frame.reply);
        return;
      }
      store.ingest(roomId, sender, frame, Date.now());
    }
  );
  return () => {
    unbind();
    mx.removeListener(ClientEvent.Event, onEvent);
    mx.removeListener(MatrixEventEvent.Decrypted, onDurableEvent);
    mx.removeListener(RoomEvent.Redaction, onRedaction);
    mx.removeListener(RoomEvent.Timeline, onReplyRevision);
    mx.removeListener(MatrixEventEvent.Replaced, onReplyRevision);
    store.clear();
  };
};

/** Keeps the client's live reply store fed while the client is active. */
export const useBindLiveReplyFrames = (mx: MatrixClient) => {
  useEffect(() => bindLiveReplyFrames(mx), [mx]);
};
