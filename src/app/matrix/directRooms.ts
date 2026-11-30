import { isRecord } from '../lib/isRecord';

/** IDs listed in `m.direct`, a dictionary from user IDs to arrays of room IDs. */
export const parseDirectRoomIds = (content: unknown): Set<string> => {
  const rooms = new Set<string>();
  if (isRecord(content)) {
    for (const ids of Object.values(content)) {
      if (!Array.isArray(ids)) continue;
      for (const id of ids) if (typeof id === 'string') rooms.add(id);
    }
  }
  return rooms;
};
