import { MatrixEvent, Room } from 'matrix-js-sdk';
import type { Relations } from 'matrix-js-sdk/lib/models/relations';
import { STOP_REACTION_KEYS } from '../../matrix/protocol/stopReaction';
import {
  getShallowSerializedReplacementEvent,
  isSameSenderEditEvent,
} from '../../matrix/editEvent';
import { useRoomActiveRuns } from '../../matrix/hooks/useRoomActiveRuns';
import { roomActiveRuns } from '../../matrix/protocol/activeRunsContract';
import { getActiveAnnotationsByKey } from '../../matrix/protocol/reactionAnnotations';
import { canReadAgentWireMetadata } from '../../matrix/protocol/untrustedContent';
import { getEditedEvent, getEventReactions } from '../../matrix/room';
import { DEFAULT_THREAD_TAIL_EVENT_COUNT, getThreadTailEvents } from '../../matrix/thread';
import { getCurrentReplyPhase } from '../../matrix/client/syncedEdits';

const getPreferredEdit = (
  mEvent: MatrixEvent,
  timelineSet?: ReturnType<Room['getUnfilteredTimelineSet']>
): MatrixEvent | undefined => {
  const replacingEventCandidate = mEvent.replacingEvent() ?? undefined;
  // Every record rebuild checks the tail of every thread, so copy only what
  // getEditedEvent writes to instead of deep-copying each bundled edit.
  const serializedReplacementCandidate = getShallowSerializedReplacementEvent(mEvent);
  const hasResolvableReplacement =
    isSameSenderEditEvent(mEvent, replacingEventCandidate) ||
    isSameSenderEditEvent(mEvent, serializedReplacementCandidate);

  const eventId = mEvent.getId();
  // Reuse the detached bundle from the eligibility check. The shared resolver
  // still owns ordering, sender validation and metadata fallbacks.
  return eventId && hasResolvableReplacement && timelineSet
    ? getEditedEvent(eventId, mEvent, timelineSet, serializedReplacementCandidate)
    : undefined;
};

const hasStopReaction = (relations: Relations | undefined): boolean =>
  getActiveAnnotationsByKey(relations).some(
    ([key, events]) => STOP_REACTION_KEYS.has(key) && events.size > 0
  );

export const getThreadStreamingEvents = (
  room: Room | undefined,
  threadRootId: string | undefined
): MatrixEvent[] => {
  if (!room || !threadRootId) return [];

  const thread = room.getThread(threadRootId);
  return getThreadTailEvents(thread, DEFAULT_THREAD_TAIL_EVENT_COUNT);
};

export const isEventStreaming = (
  mEvent: MatrixEvent,
  relations: Relations | undefined,
  timelineSet: ReturnType<Room['getUnfilteredTimelineSet']>
): boolean => {
  const phase = getCurrentReplyPhase(mEvent, getPreferredEdit(mEvent, timelineSet));
  return (
    phase === 'live' ||
    (phase === undefined &&
      canReadAgentWireMetadata(mEvent.getSender()) &&
      hasStopReaction(relations))
  );
};

/** Whether any agent reports an active run for `threadRootId` in `io.mindroom.active_runs`. */
export const getThreadStreamingState = (
  room: Room | undefined,
  threadRootId: string | undefined
): boolean => !!room && !!threadRootId && roomActiveRuns(room).threads.has(threadRootId);

/** The replies of the thread's tail that stream now, whose tool traces say what they run. */
export const getThreadStreamingReplies = (
  room: Room | undefined,
  threadRootId: string | undefined
): MatrixEvent[] => {
  const trackedEvents = getThreadStreamingEvents(room, threadRootId);
  if (!room || !threadRootId || trackedEvents.length === 0) return [];
  const thread = room.getThread(threadRootId);
  const timelineSet = thread?.getUnfilteredTimelineSet?.() ?? room.getUnfilteredTimelineSet();
  return trackedEvents.filter((mEvent) => {
    const eventId = mEvent.getId();
    const relations = eventId ? getEventReactions(timelineSet, eventId) : undefined;
    return isEventStreaming(mEvent, relations, timelineSet);
  });
};

/** Live thread-level working state from `io.mindroom.active_runs`. */
export const useThreadStreamingState = (
  room: Room | undefined,
  threadRootId: string | undefined
): boolean => {
  const { threads } = useRoomActiveRuns(room ?? null);
  return !!threadRootId && threads.has(threadRootId);
};
