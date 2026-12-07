import { loadBoundedRoomStorage } from '../../lib/boundedRoomStorage';
import { isRecord } from '../../lib/isRecord';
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
  const { rooms, save, persist } = loadBoundedRoomStorage(
    userId ? commandCatalogStorageKey(userId) : undefined,
    parseEntry,
    ({ runtimeId }) => runtimeId
  );
  return {
    rooms,
    save,
    // Keep display seeds and their eviction order, but persist expiry in one write.
    markStale: (
      matches: (roomId: string, catalogs: readonly RuntimeCommandCatalog[]) => boolean
    ) => {
      const staleRooms: string[] = [];
      for (const [roomId, catalogs] of rooms) {
        if (!matches(roomId, catalogs) || catalogs.every(({ updatedAt }) => updatedAt === 0))
          continue;
        rooms.set(
          roomId,
          catalogs.map((entry) => ({ ...entry, updatedAt: 0 }))
        );
        staleRooms.push(roomId);
      }
      if (staleRooms.length) persist(staleRooms);
    },
  };
};
