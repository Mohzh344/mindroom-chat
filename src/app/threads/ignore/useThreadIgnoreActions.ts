import { useCallback } from 'react';
import { useStore } from 'jotai';
import type { Room } from 'matrix-js-sdk';
import {
  computeThreadIgnoreWatermarkTs,
  isThreadCurrentlyIgnored,
} from '../../event-store/threads/threadIgnoreWake';
import type { ThreadRecord } from '../../event-store/threads/types';
import {
  effectiveIgnoredThreadsAtom,
  ignoreThread,
  unignoreThread,
} from '../../preferences/roamingIgnoredThreads';
import { showThreadIgnoreUndo } from './threadIgnoreUndo';

/** Reads current state at selection time. The caller can transfer focus before the list changes. */
export const useToggleThreadIgnore = (room: Room, threadRootId: string, record?: ThreadRecord) => {
  const store = useStore();
  return useCallback(
    (beforeChange?: (nextIgnored: boolean) => void) => {
      const { roomId, myUserId: userId } = room;
      const entry = store.get(effectiveIgnoredThreadsAtom)[roomId]?.[threadRootId];
      const ignored = isThreadCurrentlyIgnored({ room, threadRootId, userId, entry, record });
      beforeChange?.(!ignored);
      if (ignored) {
        unignoreThread(store, roomId, threadRootId);
      } else if (
        ignoreThread(
          store,
          roomId,
          threadRootId,
          computeThreadIgnoreWatermarkTs({ room, threadRootId, record, now: Date.now() })
        )
      ) {
        showThreadIgnoreUndo(store, roomId, threadRootId);
      }
    },
    [record, room, store, threadRootId]
  );
};
