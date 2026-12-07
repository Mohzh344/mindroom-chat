import { isRecord } from './isRecord';
import {
  getSafeLocalStorage,
  getStorageItemSafe,
  removeStorageItemSafe,
  setStorageItemSafe,
} from './safeLocalStorage';

export const ROOM_STORAGE_LIMIT = 64;
const ENTRY_LIMIT = 256;
const VERSION = 1;
// At most 512 KiB as UTF-16, leaving most of the shared origin quota for other features.
const CHAR_LIMIT = 256 * 1024;
const HEADER = `{"version":${VERSION},"rooms":{`;

const decodeFields = (raw: string | null): [string, unknown][] => {
  if (!raw || raw.length > CHAR_LIMIT) return [];
  try {
    const stored: unknown = JSON.parse(raw);
    if (isRecord(stored) && stored.version === VERSION && isRecord(stored.rooms))
      return Object.entries(stored.rooms);
  } catch {
    // An unreadable cache is equivalent to no cache.
  }
  return [];
};

const encodeField = (id: string, entries: unknown[]): string =>
  `${JSON.stringify(id)}:${JSON.stringify(entries)}`;

/** Read once per lifetime. Tabs keep independent display seeds; the last writer wins. */
export const loadBoundedRoomStorage = <T>(
  key: string | undefined,
  parseEntry: (value: unknown) => T | undefined,
  entryId: (entry: T) => string
) => {
  const storage = key ? getSafeLocalStorage() : undefined;
  let saved = key ? getStorageItemSafe(storage, key) : null;
  const fields = decodeFields(saved);
  const dedupe = (entries: (T | undefined)[]): T[] => {
    const byId = new Map<string, T>();
    for (const entry of entries) if (entry !== undefined) byId.set(entryId(entry), entry);
    return [...byId.values()];
  };
  const rooms = new Map<string, T[]>();
  for (const [id, values] of fields.slice(-ROOM_STORAGE_LIMIT)) {
    if (!id.startsWith('!') || id.length > 1024 || !Array.isArray(values)) continue;
    const entries = dedupe(values.slice(0, ENTRY_LIMIT).map(parseEntry));
    if (entries.length) rooms.set(id, entries);
  }
  const encoded = new Map([...rooms].map(([id, entries]) => [id, encodeField(id, entries)]));
  let persistedRooms = new Set(fields.map(([id]) => id));
  let retryWrite = false;

  // Callers editing the map directly must name each changed or deleted room.
  const persist = (changedRoomIds: string | Iterable<string> = []) => {
    if (!storage || !key) return;
    let changed = retryWrite;
    for (const id of typeof changedRoomIds === 'string' ? [changedRoomIds] : changedRoomIds) {
      const entries = rooms.get(id);
      if (!entries) {
        changed = encoded.delete(id) || changed;
        continue;
      }
      const field = encodeField(id, entries);
      // An unchanged room can still have moved to the tail and back into the disk budget.
      if (field !== encoded.get(id) || !persistedRooms.has(id)) changed = true;
      encoded.set(id, field);
    }
    if (!changed) return;

    const budget = CHAR_LIMIT - HEADER.length - 2;
    let remaining = budget;
    const selected = new Map<string, string>();
    for (const id of [...rooms.keys()].reverse()) {
      const field = encoded.get(id);
      if (!field || field.length > budget) continue;
      if (field.length > remaining) break;
      selected.set(id, field);
      // Reserve the comma for the next room, not for the first one.
      remaining -= field.length + 1;
    }
    const payload = selected.size
      ? `${HEADER}${[...selected.values()].reverse().join(',')}}}`
      : null;
    retryWrite = false;
    if (payload === saved) return;
    if (payload !== null && setStorageItemSafe(storage, key, payload)) {
      saved = payload;
      persistedRooms = new Set(selected.keys());
      return;
    }
    // A failed rewrite must not leave a possibly invalidated blob in place.
    if (removeStorageItemSafe(storage, key)) {
      saved = null;
      persistedRooms.clear();
    }
    retryWrite = saved !== payload;
  };

  return {
    rooms,
    persist,
    save: (roomId: string, entries: T[], moveToTail = true) => {
      if (moveToTail || !entries.length) rooms.delete(roomId);
      if (entries.length) rooms.set(roomId, dedupe(entries));
      if (rooms.size > ROOM_STORAGE_LIMIT) {
        const oldest = rooms.keys().next().value!;
        rooms.delete(oldest);
        persist([roomId, oldest]);
      } else persist(roomId);
    },
  };
};
