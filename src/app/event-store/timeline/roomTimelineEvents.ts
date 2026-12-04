import { EventTimeline, MatrixEvent, Room } from 'matrix-js-sdk';
import { MessageEvent, StateEvent } from '../../matrix/types/room';
import {
  isHiddenReferenceEvent,
  isMembershipChanged,
  reactionOrEditEvent,
} from '../../matrix/room';
import { MINDROOM_TOOL_APPROVAL_EVENT } from '../../matrix/protocol/toolApproval';
import { isThreadReplyEvent } from '../threads/threadUtils';
import {
  isNestedThreadReplyEvent,
  isZeroReplyStandaloneThreadRootEvent,
} from '../threads/compactThreadRootData';
import { matchesEnum } from '../../lib/matchesEnum';

import {
  isSilentScheduledEvent,
  readSilentRun,
  SILENT_SCHEDULE_RUN_EVENT_TYPE,
  silentRunTargets,
} from '../../matrix/protocol/silentScheduleRun';

export type TimelineEventEntry = {
  event: MatrixEvent;
  absoluteIndex: number;
};

const KNOWN_EVENT_TYPES = new Set<string>([
  // Messages and stickers (spec: Instant Messaging module), including their encrypted form.
  MessageEvent.RoomMessageEncrypted,
  MessageEvent.RoomMessage,
  MessageEvent.Sticker,
  MINDROOM_TOOL_APPROVAL_EVENT,
  SILENT_SCHEDULE_RUN_EVENT_TYPE,
  StateEvent.RoomMember,
  StateEvent.RoomName,
  StateEvent.RoomTopic,
  StateEvent.RoomAvatar,
]);

export const isRenderableEvent = (
  mEvent: MatrixEvent,
  _room: Room,
  threadId: string | undefined,
  ignoredUsersSet: Set<string>,
  showHiddenEvents: boolean,
  hideMembershipEvents: boolean,
  hideNickAvatarEvents: boolean,
  showThreadRepliesInRoom = false
): boolean => {
  const mEventId = mEvent.getId();
  if (!mEventId) return false;
  const eventSender = mEvent.getSender();
  if (eventSender && ignoredUsersSet.has(eventSender)) return false;
  if (!threadId && !showThreadRepliesInRoom && isThreadReplyEvent(mEventId, mEvent.threadRootId)) {
    return false;
  }
  const type = mEvent.getType();
  // Thread audits have their own reference history, not normal reply or Classic-room rows.
  if (type === SILENT_SCHEDULE_RUN_EVENT_TYPE)
    return !threadId && silentRunTargets(mEvent).length === 0 && !!readSilentRun(mEvent);
  if (isSilentScheduledEvent(mEvent)) return false;
  if (mEvent.isRedacted() && !showHiddenEvents) return false;
  if (reactionOrEditEvent(mEvent)) return false;
  if (mEvent.isRedaction()) return false;
  if (isHiddenReferenceEvent(mEvent) && !showHiddenEvents) return false;

  if (matchesEnum(mEvent.getType(), StateEvent.RoomMember)) {
    const membershipChanged = isMembershipChanged(mEvent);
    if (membershipChanged && hideMembershipEvents) return false;
    if (!membershipChanged && hideNickAvatarEvents) return false;
  }

  if (!KNOWN_EVENT_TYPES.has(mEvent.getType()) && !showHiddenEvents) return false;

  if (!KNOWN_EVENT_TYPES.has(mEvent.getType()) && typeof mEvent.getStateKey() !== 'string') {
    if (Object.keys(mEvent.getContent()).length === 0) return false;
    if (mEvent.getRelation()) return false;
  }

  return true;
};

export const getRenderableEventEntries = (
  linkedTimelines: EventTimeline[],
  room: Room,
  threadId: string | undefined,
  ignoredUsersSet: Set<string>,
  showHiddenEvents: boolean,
  hideMembershipEvents: boolean,
  hideNickAvatarEvents: boolean,
  showThreadRepliesInRoom = false
): TimelineEventEntry[] => {
  const entries: TimelineEventEntry[] = [];
  let absoluteIndex = 0;

  linkedTimelines.forEach((timeline) => {
    timeline.getEvents().forEach((mEvent) => {
      if (
        isRenderableEvent(
          mEvent,
          room,
          threadId,
          ignoredUsersSet,
          showHiddenEvents,
          hideMembershipEvents,
          hideNickAvatarEvents,
          showThreadRepliesInRoom
        )
      ) {
        entries.push({ event: mEvent, absoluteIndex });
      }

      absoluteIndex += 1;
    });
  });

  return entries;
};

export const getRenderableEvents = (
  linkedTimelines: EventTimeline[],
  room: Room,
  threadId: string | undefined,
  ignoredUsersSet: Set<string>,
  showHiddenEvents: boolean,
  hideMembershipEvents: boolean,
  hideNickAvatarEvents: boolean,
  showThreadRepliesInRoom = false
): MatrixEvent[] =>
  getRenderableEventEntries(
    linkedTimelines,
    room,
    threadId,
    ignoredUsersSet,
    showHiddenEvents,
    hideMembershipEvents,
    hideNickAvatarEvents,
    showThreadRepliesInRoom
  ).map(({ event }) => event);

export const getLinkedTimelineEvents = (linkedTimelines: EventTimeline[]): MatrixEvent[] =>
  linkedTimelines.flatMap((timeline) => timeline.getEvents());

export const isVisibleThreadRootEvent = (
  event: MatrixEvent,
  room: Room,
  threadResolutionMap: Map<string, { isResolved: boolean }>,
  threadReplyCountMap?: Map<string, number>
): boolean => {
  const eventId = event.getId();
  if (!eventId) return false;
  if (event.threadRootId && event.threadRootId !== eventId) return false;
  if (isNestedThreadReplyEvent(event)) return false;

  return (
    event.isThreadRoot ||
    !!room.getThread(eventId) ||
    threadResolutionMap.has(eventId) ||
    (threadReplyCountMap?.get(eventId) ?? 0) > 0 ||
    isZeroReplyStandaloneThreadRootEvent(event)
  );
};

export const buildRoomSurfaceEventEntries = ({
  renderableEventEntries,
  linkedTimelines,
  room,
  ignoredUsersSet,
  showHiddenEvents,
  hideMembershipEvents,
  hideNickAvatarEvents,
  threadReplyCountMap,
  threadResolutionMap,
}: {
  renderableEventEntries: TimelineEventEntry[];
  linkedTimelines: EventTimeline[];
  room: Room;
  ignoredUsersSet: Set<string>;
  readonly hideMembershipEvents: boolean;
  readonly hideNickAvatarEvents: boolean;
  readonly showHiddenEvents: boolean;
  threadReplyCountMap: Map<string, number>;
  threadResolutionMap?: Map<string, { isResolved: boolean }>;
}): TimelineEventEntry[] => {
  const surfaceEntryMap = new Map<string, TimelineEventEntry>();
  renderableEventEntries.forEach((entry) => {
    const eventId = entry.event.getId();
    if (eventId) {
      surfaceEntryMap.set(eventId, entry);
    }
  });

  let absoluteIndex = 0;
  linkedTimelines.forEach((timeline) => {
    timeline.getEvents().forEach((mEvent) => {
      const eventId = mEvent.getId();
      const threadRootId = mEvent.threadRootId;
      if (!eventId || !threadRootId || threadRootId === eventId) {
        absoluteIndex += 1;
        return;
      }

      if (surfaceEntryMap.has(threadRootId)) {
        absoluteIndex += 1;
        return;
      }

      const rootEvent = room.getThread(threadRootId)?.rootEvent ?? room.findEventById(threadRootId);
      if (
        !rootEvent ||
        !isRenderableEvent(
          rootEvent,
          room,
          undefined,
          ignoredUsersSet,
          showHiddenEvents,
          hideMembershipEvents,
          hideNickAvatarEvents
        ) ||
        !isVisibleThreadRootEvent(
          rootEvent,
          room,
          threadResolutionMap ?? new Map<string, { isResolved: boolean }>(),
          threadReplyCountMap
        )
      ) {
        absoluteIndex += 1;
        return;
      }

      surfaceEntryMap.set(threadRootId, {
        event: rootEvent,
        absoluteIndex,
      });

      absoluteIndex += 1;
    });
  });

  return Array.from(surfaceEntryMap.values()).sort((entryA, entryB) => {
    const absoluteIndexDiff = entryA.absoluteIndex - entryB.absoluteIndex;
    if (absoluteIndexDiff !== 0) return absoluteIndexDiff;
    return (entryA.event.getId() ?? '').localeCompare(entryB.event.getId() ?? '');
  });
};
