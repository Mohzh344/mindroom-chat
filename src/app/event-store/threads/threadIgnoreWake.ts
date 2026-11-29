import { RelationType, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { isRecord } from '../../lib/isRecord';
import { findReply } from '../../matrix/client/unopenedThreadEdits';
import { getShallowSerializedReplacementEvent } from '../../matrix/editEvent';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { parseMatrixToUser } from '../../matrix/matrix-to';
import { isPendingLocalEchoEvent } from '../../matrix/protocol/pendingLocalEcho';
import { isThreadSummaryContent } from '../../matrix/protocol/threadSummary';
import { getLatestEdit, trimReplyFromBody } from '../../matrix/room';
import type { IgnoredThreadEntry } from '../../preferences/roamingIgnoredThreads';
import { getPendingThreadEvents } from '../cache/pendingThreadEvents';
import { getBundledThreadPreviews } from './threadBundledPreviews';
import type { ThreadRecord } from './types';

const matchesName = (body: string, name: string): boolean => {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\p{L}\\p{N}_])${escaped}(?=$|[^\\p{L}\\p{N}_])`, 'iu').test(body);
};

const mentionsUser = (room: Room, content: Record<string, unknown>, userId: string): boolean => {
  if (userId === '@room' || isThreadSummaryContent(content)) return false;
  const mentions = content['m.mentions'];
  if (mentions !== undefined) {
    return (
      isRecord(mentions) && Array.isArray(mentions.user_ids) && mentions.user_ids.includes(userId)
    );
  }
  const body = typeof content.body === 'string' ? trimReplyFromBody(content.body) : '';
  const html =
    typeof content.formatted_body === 'string'
      ? content.formatted_body.replace(/<mx-reply>[\s\S]*?<\/mx-reply>/gi, '')
      : '';
  const links = `${body}\n${html}`.matchAll(
    /(?:^|[\s("'=<>])(https:\/\/matrix\.to\/#\/[^\s"'<>)]+)/gi
  );
  for (const link of links) {
    if (link[1] && parseMatrixToUser(link[1]) === userId) return true;
  }
  if (matchesName(body, userId)) return true;
  const member = room.getMember(userId);
  const name = member?.rawDisplayName ?? member?.name;
  const withoutRoomMention = body.replace(/(^|[^\p{L}\p{N}_])@room(?=$|[^\p{L}\p{N}_])/giu, '$1');
  return !!name && name.length >= 2 && matchesName(withoutRoomMention, name);
};

const canWake = (room: Room, event: MatrixEvent): boolean => {
  const id = event.getId();
  const type = event.getType();
  return (
    (type === 'm.room.message' || type === 'm.sticker' || type === 'm.room.encrypted') &&
    !event.isState() &&
    !event.isRedacted() &&
    !event.isDecryptionFailure() &&
    !(id && isKnownRedactedEventId(room, id)) &&
    !isThreadSummaryContent(event.getOriginalContent())
  );
};

const editContent = (event: MatrixEvent): Record<string, unknown> | undefined => {
  const content: unknown = event.getOriginalContent()['m.new_content'];
  return isRecord(content) ? content : undefined;
};

export const eventDirectlyMentionsUser = (
  room: Room,
  event: MatrixEvent,
  userId: string
): boolean => {
  if (!canWake(room, event) || event.getType() === 'm.room.encrypted') return false;
  const content = event.isRelation(RelationType.Replace) ? editContent(event) : event.getContent();
  return !!content && mentionsUser(room, content, userId);
};

const knownEdits = (room: Room, target: MatrixEvent, received?: MatrixEvent): MatrixEvent[] => {
  const id = target.getId();
  if (!id) return [];
  const type = target.getType();
  const relations = room.relations?.getChildEventsForEvent(id, RelationType.Replace, type);
  return [
    received,
    target.replacingEvent(),
    getShallowSerializedReplacementEvent(target),
    ...(relations?.getRelations() ?? []),
  ].filter(
    (edit): edit is MatrixEvent =>
      !!edit &&
      edit.getType() === type &&
      edit.isRelation(RelationType.Replace) &&
      edit.getRelation()?.event_id === id &&
      canWake(room, edit) &&
      editContent(edit) !== undefined
  );
};

const threadEvents = (room: Room, threadRootId: string) => {
  const thread = room.getThread(threadRootId);
  const root = thread?.rootEvent ?? room.findEventById(threadRootId);
  const bundle = getBundledThreadPreviews(room, root);
  return {
    root,
    bundle,
    replies: [
      ...(thread?.events ?? []),
      ...getPendingThreadEvents(room, threadRootId),
      thread?.replyToEvent,
      bundle.reply,
    ],
  };
};

export const findThreadIgnoreEditTarget = (
  room: Room,
  event: MatrixEvent
): MatrixEvent | undefined => {
  const id = event.getRelation()?.event_id;
  if (!id) return undefined;
  const thread = event.threadRootId ? room.getThread(event.threadRootId) : undefined;
  return room.findEventById(id) ?? (thread ? findReply(thread, id) : undefined);
};

export const getThreadIgnoreEventRootId = (room: Room, event: MatrixEvent): string | undefined => {
  if (!event.isRelation(RelationType.Replace)) return event.threadRootId ?? event.getId();
  const target = findThreadIgnoreEditTarget(room, event);
  return target
    ? (target.threadRootId ?? target.getId())
    : (event.threadRootId ?? event.getRelation()?.event_id);
};

const confirmed = (event: MatrixEvent): boolean =>
  event.status == null && !event.getId()?.startsWith('~');

const positiveTs = (value: number | undefined): number =>
  value !== undefined && Number.isFinite(value) && value > 0 ? value : 0;

type ThreadScope = { room: Room; threadRootId: string; record?: ThreadRecord | undefined };

const getLatestConfirmedThreadEventTs = ({ room, threadRootId, record }: ThreadScope): number => {
  const { root, bundle, replies } = threadEvents(room, threadRootId);
  const unconfirmedTimes = new Set<number>();
  let newest = positiveTs(bundle.latest?.ts);
  const take = (event: MatrixEvent | null | undefined) => {
    if (!event) return;
    const ts = positiveTs(event.getTs());
    if (confirmed(event)) newest = Math.max(newest, ts);
    else unconfirmedTimes.add(ts);
  };
  const takeEvent = (event: MatrixEvent | null | undefined) => {
    if (!event) return;
    take(event);
    // A locally applied edit can hide a still-confirmed bundled revision.
    take(event.replacingEvent());
    const bundledEdit = getShallowSerializedReplacementEvent(event);
    if (bundledEdit?.getSender() === event.getSender()) take(bundledEdit);
  };
  takeEvent(root);
  replies.forEach(takeEvent);
  const loadedIds = new Set([threadRootId, ...replies.map((event) => event?.getId())]);
  for (const event of room.getLiveTimeline().getEvents()) {
    const relation = event.getRelation();
    if (
      event.threadRootId === threadRootId ||
      event.getId() === threadRootId ||
      (relation?.rel_type === RelationType.Replace &&
        relation.event_id &&
        loadedIds.has(relation.event_id))
    )
      takeEvent(event);
  }
  // Overview timestamps can include the send-start clock of a local reply or edit.
  for (const ts of [
    record?.status.lastActivityTs,
    record?.presentation.latestReplyTs,
    record?.cache.newestTs,
  ]) {
    if (!unconfirmedTimes.has(ts ?? 0)) newest = Math.max(newest, positiveTs(ts));
  }
  return newest;
};

export const computeThreadIgnoreWatermarkTs = (
  scope: ThreadScope & { now: number }
): IgnoredThreadEntry => ({
  ignored_at: scope.now,
  watermark_ts: getLatestConfirmedThreadEventTs(scope) || scope.now,
});

const eventWakes = (
  room: Room,
  target: MatrixEvent,
  userId: string,
  watermark: number,
  isReply: boolean,
  receivedEdit?: MatrixEvent
): boolean => {
  if (
    !canWake(room, target) ||
    target.isRelation(RelationType.Replace) ||
    isThreadSummaryContent(target.getContent())
  )
    return false;
  const sender = target.getSender();
  if (sender === userId) {
    return (
      isReply &&
      (isPendingLocalEchoEvent(target) || (confirmed(target) && target.getTs() > watermark))
    );
  }
  if (!sender || !confirmed(target) || target.getType() === 'm.room.encrypted') return false;
  const original = target.getOriginalContent();
  const targetTs = target.getTs();
  if (isReply && targetTs > watermark && mentionsUser(room, original, userId)) return true;
  const edits = knownEdits(room, target, receivedEdit);
  const edit = getLatestEdit(target, edits);
  const newlyMentioned =
    edit &&
    confirmed(edit) &&
    Math.max(targetTs, edit.getTs()) > watermark &&
    eventDirectlyMentionsUser(room, edit, userId) &&
    !mentionsUser(room, original, userId);
  if (!newlyMentioned) return false;
  // When the SDK still holds it, compare against the revision visible at ignore time.
  const before = getLatestEdit(
    target,
    edits.filter(
      (revision) => confirmed(revision) && Math.max(targetTs, revision.getTs()) <= watermark
    )
  );
  return !before || !eventDirectlyMentionsUser(room, before, userId);
};

export const isThreadCurrentlyIgnored = ({
  room,
  threadRootId,
  userId,
  entry,
  record,
}: ThreadScope & {
  userId: string;
  entry?: IgnoredThreadEntry | undefined;
}): boolean => {
  if (!entry) return false;
  const watermark = entry.watermark_ts;
  const { root, replies } = threadEvents(room, threadRootId);
  if (root && eventWakes(room, root, userId, watermark, false)) return false;
  let latestLoadedOwnReplyTs = 0;
  for (const reply of replies) {
    if (!reply || reply.getId() === threadRootId) continue;
    if (shouldEventWakeIgnoredThread({ room, event: reply, userId, entry })) return false;
    if (reply.getSender() === userId) {
      latestLoadedOwnReplyTs = Math.max(
        latestLoadedOwnReplyTs,
        reply.getTs(),
        getLatestEdit(reply, knownEdits(room, reply))?.getTs() ?? 0
      );
    }
  }
  const latestReplyTs = record?.presentation.latestReplyTs ?? 0;
  return !(
    record?.presentation.lastSenderId === userId &&
    !record.status.hasFailedSend &&
    latestReplyTs > Math.max(watermark, latestLoadedOwnReplyTs)
  );
};

export const shouldEventWakeIgnoredThread = ({
  room,
  event,
  userId,
  entry,
  original,
  toStartOfTimeline,
}: {
  room: Room;
  event: MatrixEvent;
  userId: string;
  entry?: IgnoredThreadEntry | undefined;
  original?: MatrixEvent | undefined;
  toStartOfTimeline?: boolean | undefined;
}): boolean => {
  if (!entry || toStartOfTimeline) return false;
  const isEdit = event.isRelation(RelationType.Replace);
  if (
    original &&
    (!isEdit ||
      original.getId() !== event.getRelation()?.event_id ||
      original.getSender() !== event.getSender())
  )
    return false;
  const target = isEdit ? (original ?? findThreadIgnoreEditTarget(room, event)) : event;
  if (!target) return false;
  const isReply = !!target.threadRootId && target.threadRootId !== target.getId();
  return eventWakes(room, target, userId, entry.watermark_ts, isReply, isEdit ? event : undefined);
};
