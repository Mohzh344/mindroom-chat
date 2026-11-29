import { useEffect } from 'react';
import type { MatrixEvent, Room, Thread } from 'matrix-js-sdk';
import {
  getThreadSummaryInfosFromEventSources,
  type ThreadSummaryInfo,
} from '../../matrix/protocol/threadSummary';
import { isConfirmedMatrixEventId } from '../../event-store/threads/threadRouteUtils';
import {
  runThreadSummaryBatch,
  type ThreadSummaryWriter,
} from '../../event-store/threads/threadSummaryState';

const EMPTY_EVENTS: MatrixEvent[] = [];
const EMPTY_SUMMARY_MAP = new Map<string, ThreadSummaryInfo>();

export const useThreadSummaryPublishController = ({
  onStoreThreadSummary,
  room,
  sessionId,
  thread = null,
  threadEvents = EMPTY_EVENTS,
  threadId,
  threadSummaryInfoMap = EMPTY_SUMMARY_MAP,
}: {
  onStoreThreadSummary: ThreadSummaryWriter;
  room: Pick<Room, 'getThread' | 'roomId'>;
  sessionId: string;
  thread?: Pick<Thread, 'events' | 'timeline'> | null;
  threadEvents?: MatrixEvent[];
  threadId?: string;
  threadSummaryInfoMap?: Map<string, ThreadSummaryInfo>;
}) => {
  useEffect(() => {
    if (threadId || threadSummaryInfoMap.size === 0) return;
    runThreadSummaryBatch(sessionId, room.roomId, () => {
      threadSummaryInfoMap.forEach((info, threadRootId) => {
        const knownThread = room.getThread(threadRootId);
        onStoreThreadSummary(
          threadRootId,
          info,
          ...getThreadSummaryInfosFromEventSources(knownThread?.events, knownThread?.timeline)
        );
      });
    });
  }, [onStoreThreadSummary, room, sessionId, threadId, threadSummaryInfoMap]);

  useEffect(() => {
    if (!isConfirmedMatrixEventId(threadId)) return;
    onStoreThreadSummary(
      threadId,
      ...getThreadSummaryInfosFromEventSources(threadEvents, thread?.events, thread?.timeline)
    );
  }, [onStoreThreadSummary, thread, threadEvents, threadId]);
};
