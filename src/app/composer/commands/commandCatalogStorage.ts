import { isRecord } from '../../lib/isRecord';
import {
  getSafeLocalStorage,
  getStorageItemSafe,
  removeStorageItemSafe,
  setStorageItemSafe,
} from '../../lib/safeLocalStorage';
import { parseStoredModelRuntime } from '../../matrix/runtimeDeviceTrust';
import { commandCatalogStorageKey } from '../../preferences/accountStorageKeys';
import type { AgentCommandItem } from './agentCommands';
import { parseCommandCatalog } from './commandCatalogProtocol';

export type RuntimeCommandCatalog = {
  runtimeId: string;
  userId: string;
  deviceId: string;
  curveKey: string;
  revision: string;
  commands: readonly AgentCommandItem[];
  updatedAt: number;
};

const ROOM_LIMIT = 64;
const CHAR_LIMIT = 256 * 1024;

const parseEntry = (value: unknown): RuntimeCommandCatalog | undefined => {
  if (!isRecord(value)) return undefined;
  const runtime = parseStoredModelRuntime(value);
  const { updatedAt } = value;
  if (
    !runtime ||
    runtime.id !== value.runtimeId ||
    typeof updatedAt !== 'number' ||
    !Number.isFinite(updatedAt) ||
    updatedAt < 0 ||
    updatedAt > Date.now()
  )
    return undefined;
  const { id: runtimeId, ...identity } = runtime;
  const catalog = parseCommandCatalog(value.commands, value.revision);
  // Disk data can seed the menu, but this client may have missed a reload during startup sync.
  return catalog && { runtimeId, ...identity, updatedAt: 0, ...catalog };
};

/** Persist display seeds, not trust decisions. The controller checks current room membership. */
export const loadCommandCatalogStorage = (userId: string | null) => {
  const storage = getSafeLocalStorage();
  const key = userId ? commandCatalogStorageKey(userId) : undefined;
  const rooms = new Map<string, RuntimeCommandCatalog[]>();
  const raw = key && getStorageItemSafe(storage, key);
  if (raw && raw.length <= CHAR_LIMIT) {
    try {
      const value: unknown = JSON.parse(raw);
      if (isRecord(value) && value.version === 1 && isRecord(value.rooms)) {
        for (const [roomId, entries] of Object.entries(value.rooms).slice(-ROOM_LIMIT)) {
          if (!roomId.startsWith('!') || roomId.length > 1024 || !Array.isArray(entries)) continue;
          const valid = (entries.slice(0, 256) as unknown[])
            .map(parseEntry)
            .filter((entry) => entry !== undefined);
          if (valid.length) rooms.set(roomId, valid);
        }
      }
    } catch {
      // An unreadable cache is equivalent to no catalog.
    }
  }
  const persist = () => {
    if (!key || !storage) return;
    const header = '{"version":1,"rooms":{';
    let remaining = CHAR_LIMIT - header.length - 2;
    const serialized: string[] = [];
    for (const [id, entries] of [...rooms].reverse()) {
      const field = `${JSON.stringify(id)}:${JSON.stringify(entries)}`;
      if (field.length + 1 > remaining) continue;
      serialized.push(field);
      remaining -= field.length + 1;
    }
    if (!setStorageItemSafe(storage, key, `${header}${serialized.reverse().join(',')}}}`)) {
      removeStorageItemSafe(storage, key);
    }
  };
  return {
    rooms,
    save: (roomId: string, catalogs: RuntimeCommandCatalog[]) => {
      rooms.delete(roomId);
      if (catalogs.length) rooms.set(roomId, catalogs);
      if (rooms.size > ROOM_LIMIT) rooms.delete(rooms.keys().next().value!);
      persist();
    },
    // Keep display seeds and their eviction order, but persist expiry in one write.
    markStale: (
      matches: (roomId: string, catalogs: readonly RuntimeCommandCatalog[]) => boolean
    ) => {
      let changed = false;
      for (const [roomId, catalogs] of rooms) {
        if (!matches(roomId, catalogs) || catalogs.every(({ updatedAt }) => updatedAt === 0))
          continue;
        rooms.set(
          roomId,
          catalogs.map((entry) => ({ ...entry, updatedAt: 0 }))
        );
        changed = true;
      }
      if (changed) persist();
    },
  };
};
