import { useCallback } from 'react';
import {
  storeThreadSummaryInState,
  type ThreadSummaryWriter,
  useThreadSummaryStateMap,
} from './threadSummaryState';

type UseRoomThreadSummaryStateOptions = {
  roomId: string;
  sessionId: string;
};

export const useRoomThreadSummaryState = ({
  roomId,
  sessionId,
}: UseRoomThreadSummaryStateOptions) => {
  const summaryMap = useThreadSummaryStateMap({ roomId, sessionId });

  const storeThreadSummary = useCallback<ThreadSummaryWriter>(
    (threadRootId, ...infos) => {
      storeThreadSummaryInState(sessionId, roomId, threadRootId, ...infos);
    },
    [roomId, sessionId]
  );

  return {
    summaryMap,
    storeThreadSummary,
  };
};
