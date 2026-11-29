import { isRecord } from '../lib/isRecord';
import {
  getSafeLocalStorage,
  getStorageItemSafe,
  removeStorageItemSafe,
  setStorageItemSafe,
} from '../lib/safeLocalStorage';
import { modelCatalogStorageKey } from '../preferences/accountStorageKeys';
import type { ModelRuntime } from '../matrix/runtimeDeviceTrust';
import { parseModelCatalogPayload, type ModelCatalogResponse } from './modelProtocol';

/** Display data only. A thread's own verified answer supplies the runtime for commands. */
export type RoomCatalog = {
  runtime: ModelRuntime;
  models: ModelCatalogResponse['models'];
  agentUserIds: string[];
  supportsRootModel?: true;
  inherited: ModelCatalogResponse['selection']['inherited'];
};
export const ROOM_CATALOG_LIMIT = 64;
const STORAGE_VERSION = 1;
// At most 512 KiB as UTF-16, leaving most of the shared origin quota for other features.
const STORAGE_CHAR_LIMIT = 256 * 1024;

const parseRoomCatalog = (value: unknown): RoomCatalog | undefined => {
  if (!isRecord(value) || !isRecord(value.runtime)) return undefined;
  const { userId, deviceId, curveKey } = value.runtime;
  if (typeof userId !== 'string' || typeof deviceId !== 'string' || typeof curveKey !== 'string')
    return undefined;
  if (!userId.startsWith('@') || userId.length > 1024) return undefined;
  if (!deviceId || deviceId.length > 255 || !curveKey || curveKey.length > 1024) return undefined;
  const payload = parseModelCatalogPayload(value.agentUserIds, value.models, {
    override: null,
    inherited: value.inherited,
  });
  if (!payload) return undefined;
  return {
    runtime: { id: JSON.stringify([userId, deviceId, curveKey]), userId, deviceId, curveKey },
    models: payload.models,
    agentUserIds: payload.agent_user_ids,
    ...(value.supportsRootModel === true && { supportsRootModel: true }),
    inherited: payload.selection.inherited,
  };
};

const decodeRoomCatalogs = (raw: string | null | undefined) => {
  const rooms = new Map<string, RoomCatalog[]>();
  const persistedRooms = new Set<string>();
  const decoded = { rooms, persistedRooms };
  if (!raw) return decoded;
  let stored: unknown;
  try {
    stored = JSON.parse(raw);
  } catch {
    return decoded;
  }
  if (!isRecord(stored) || stored.version !== STORAGE_VERSION || !isRecord(stored.rooms))
    return decoded;
  const entries = Object.entries(stored.rooms);
  entries.forEach(([id]) => persistedRooms.add(id));
  for (const [roomId, rawCatalogs] of entries.slice(-ROOM_CATALOG_LIMIT)) {
    if (!roomId.startsWith('!') || !Array.isArray(rawCatalogs)) continue;
    const catalogs = new Map<string, RoomCatalog>();
    for (const value of rawCatalogs.slice(0, 256) as unknown[]) {
      const catalog = parseRoomCatalog(value);
      if (catalog) catalogs.set(catalog.runtime.id, catalog);
    }
    if (catalogs.size) rooms.set(roomId, [...catalogs.values()]);
  }
  return decoded;
};

const encodeRoomCatalog = (roomId: string, catalogs: RoomCatalog[]): string =>
  `${JSON.stringify(roomId)}:${JSON.stringify(catalogs)}`;

const encodeRoomCatalogs = (
  orderedRoomIds: Iterable<string>,
  encoded: ReadonlyMap<string, string>
): { payload: string | null; roomIds: Set<string> } => {
  const start = `{"version":${STORAGE_VERSION},"rooms":{`;
  const budget = STORAGE_CHAR_LIMIT - start.length - 2;
  const entries: string[] = [];
  const roomIds = new Set<string>();
  let remaining = budget;
  for (const roomId of [...orderedRoomIds].reverse()) {
    const entry = encoded.get(roomId);
    if (!entry || entry.length > budget) continue;
    if (entry.length > remaining) break;
    entries.push(entry);
    roomIds.add(roomId);
    remaining -= entry.length + 1;
  }
  return { payload: entries.length ? `${start}${entries.reverse().join(',')}}}` : null, roomIds };
};

/** Read once per lifetime. Tabs keep independent display seeds; the last writer wins. */
export const loadRoomCatalogs = (userId: string | null) => {
  const key = userId ? modelCatalogStorageKey(userId) : undefined;
  const storage = key ? getSafeLocalStorage() : undefined;
  const raw = key ? getStorageItemSafe(storage, key) : null;
  let saved = raw && raw.length > STORAGE_CHAR_LIMIT ? undefined : raw;
  const decoded = decodeRoomCatalogs(saved);
  const { rooms } = decoded;
  let { persistedRooms } = decoded;
  const encoded = new Map(
    [...rooms].map(([id, catalogs]) => [id, encodeRoomCatalog(id, catalogs)])
  );
  let retryWrite = false;
  return {
    rooms,
    save: (roomId?: string) => {
      if (!storage || !key) return;
      let changed = false;
      const catalogs = roomId === undefined ? undefined : rooms.get(roomId);
      if (roomId !== undefined && catalogs) {
        const entry = encodeRoomCatalog(roomId, catalogs);
        if (entry !== encoded.get(roomId)) {
          encoded.set(roomId, entry);
          changed = true;
        }
      }
      if (encoded.size !== rooms.size) {
        encoded.forEach((_entry, id) => {
          if (!rooms.has(id)) changed = encoded.delete(id) || changed;
        });
      }
      // An unchanged query still moves the room to the tail in memory. Write it if the
      // previous payload had no room for it, even though its entry is still encoded here.
      const missingOnDisk = roomId !== undefined && catalogs && !persistedRooms.has(roomId);
      if (!changed && !missingOnDisk && !retryWrite) return;
      const { payload, roomIds } = encodeRoomCatalogs(rooms.keys(), encoded);
      retryWrite = false;
      if (payload === saved) return;
      if (payload && setStorageItemSafe(storage, key, payload)) {
        saved = payload;
        persistedRooms = roomIds;
      } else {
        // A failed rewrite must not leave a possibly invalidated blob in place.
        if (removeStorageItemSafe(storage, key)) {
          saved = null;
          persistedRooms.clear();
        }
        retryWrite = saved !== payload;
      }
    },
  };
};
