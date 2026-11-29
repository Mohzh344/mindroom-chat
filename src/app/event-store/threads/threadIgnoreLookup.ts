import type { MatrixClient, Room } from 'matrix-js-sdk';
import type {
  IgnoredThreadEntry,
  IgnoredThreadsByRoom,
} from '../../preferences/roamingIgnoredThreads';
import { isThreadCurrentlyIgnored } from './threadIgnoreWake';
import type { ThreadRecord } from './types';

/** Use an already resolved room and entry, returning that exact entry if it still applies. */
export const getCurrentThreadIgnoreEntry = (
  room: Room,
  threadRootId: string,
  userId: string | null | undefined,
  entry: IgnoredThreadEntry | undefined,
  record?: ThreadRecord
): IgnoredThreadEntry | undefined =>
  entry && userId && isThreadCurrentlyIgnored({ room, threadRootId, userId, entry, record })
    ? entry
    : undefined;

export const isThreadIgnoredIn = (
  mx: Pick<MatrixClient, 'getRoom' | 'getUserId'>,
  ignoredThreads: IgnoredThreadsByRoom,
  roomId: string,
  threadRootId: string,
  record?: ThreadRecord
): boolean => {
  const entry = ignoredThreads[roomId]?.[threadRootId];
  if (!entry) return false;
  const room = mx.getRoom(roomId);
  return !!room && !!getCurrentThreadIgnoreEntry(room, threadRootId, mx.getUserId(), entry, record);
};
