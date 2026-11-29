import { atom, useAtomValue, type useStore } from 'jotai';
import { selectAtom } from 'jotai/utils';
import { useMemo } from 'react';
import { isRecord } from '../lib/isRecord';
import { getLocalStorageItem, setLocalStorageItem } from '../lib/state/atomWithLocalStorage';
import {
  ignoredThreadsCacheStorageKey,
  ignoredThreadsPendingStorageKey,
} from './accountStorageKeys';

export const IGNORED_THREADS_EVENT_TYPE = 'io.mindroom.client.ignored_threads';
export const IGNORED_THREADS_VERSION = 1;
export const MAX_IGNORED_THREADS = 400;

export type IgnoredThreadEntry = { ignored_at: number; watermark_ts: number };
export type IgnoredThreadsByRoom = Record<string, Record<string, IgnoredThreadEntry>>;
export type IgnoredThreadsContent = { version: 1; rooms: IgnoredThreadsByRoom };
type Edit = IgnoredThreadEntry | null;
export type IgnoredThreadEdits = Record<string, Record<string, Edit>>;
type Store = ReturnType<typeof useStore>;
type Account = { userId: string; rooms: IgnoredThreadsByRoom };
type Pending = { userId: string; deviceId: string; edits: IgnoredThreadEdits };

const EMPTY_ROOM: Readonly<Record<string, IgnoredThreadEntry>> = Object.freeze({});
const EMPTY_ROOMS: IgnoredThreadsByRoom = Object.freeze({});
export const ignoredThreadsAccountAtom = atom<Account | undefined>(undefined);
export const pendingIgnoredThreadsAtom = atom<Pending | undefined>(undefined);

const isTimestamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;
const isEntry = (value: unknown): value is IgnoredThreadEntry =>
  isRecord(value) && isTimestamp(value.ignored_at) && isTimestamp(value.watermark_ts);

export const sameIgnoredThreadEdit = (a: Edit | undefined, b: Edit | undefined): boolean =>
  a === b || (!!a && !!b && a.ignored_at === b.ignored_at && a.watermark_ts === b.watermark_ts);

export const filterIgnoredThreadEdits = (
  edits: IgnoredThreadEdits,
  keep: (edit: Edit, roomId: string, rootId: string) => boolean
): IgnoredThreadEdits => {
  const result: IgnoredThreadEdits = {};
  for (const [roomId, roots] of Object.entries(edits)) {
    const kept = Object.entries(roots).filter(([rootId, edit]) => keep(edit, roomId, rootId));
    if (kept.length) result[roomId] = Object.fromEntries(kept);
  }
  return result;
};

const readEdits = (value: unknown): IgnoredThreadEdits => {
  const edits: IgnoredThreadEdits = {};
  if (!isRecord(value)) return edits;
  for (const [roomId, roots] of Object.entries(value)) {
    if (!roomId.startsWith('!') || !isRecord(roots)) continue;
    for (const [rootId, entry] of Object.entries(roots)) {
      if (!rootId.startsWith('$')) continue;
      if (entry === null) (edits[roomId] ??= {})[rootId] = null;
      else if (isEntry(entry)) {
        (edits[roomId] ??= {})[rootId] = {
          ignored_at: entry.ignored_at,
          watermark_ts: entry.watermark_ts,
        };
      }
    }
  }
  return edits;
};

const applyEdits = (
  base: IgnoredThreadsByRoom,
  edits: IgnoredThreadEdits
): IgnoredThreadsByRoom => {
  const rooms = { ...base };
  for (const [roomId, changes] of Object.entries(edits)) {
    const roots = { ...base[roomId] };
    for (const [rootId, entry] of Object.entries(changes)) {
      if (entry) roots[rootId] = entry;
      else delete roots[rootId];
    }
    if (Object.keys(roots).length) rooms[roomId] = roots;
    else delete rooms[roomId];
  }
  return rooms;
};

const capRooms = (rooms: IgnoredThreadsByRoom): IgnoredThreadsByRoom => {
  const entries = Object.entries(rooms).flatMap(([roomId, roots]) =>
    Object.entries(roots).map(([rootId, entry]) => ({ roomId, rootId, entry }))
  );
  if (entries.length <= MAX_IGNORED_THREADS) return rooms;
  entries.sort(
    (a, b) =>
      b.entry.ignored_at - a.entry.ignored_at ||
      a.roomId.localeCompare(b.roomId) ||
      a.rootId.localeCompare(b.rootId)
  );
  const capped: IgnoredThreadsByRoom = {};
  for (const { roomId, rootId, entry } of entries.slice(0, MAX_IGNORED_THREADS)) {
    (capped[roomId] ??= {})[rootId] = entry;
  }
  return capped;
};

const readRooms = (value: unknown, edits?: IgnoredThreadEdits): IgnoredThreadsByRoom => {
  const rooms = applyEdits(EMPTY_ROOMS, readEdits(value));
  return capRooms(edits ? applyEdits(rooms, edits) : rooms);
};

export const readIgnoredThreads = (content: unknown): IgnoredThreadsByRoom =>
  isRecord(content) && content.version === IGNORED_THREADS_VERSION
    ? readRooms(content.rooms)
    : EMPTY_ROOMS;

export const mergeIgnoredThreads = (
  content: unknown,
  edits: IgnoredThreadEdits
): (IgnoredThreadsContent & Record<string, unknown>) | undefined => {
  const stored = isRecord(content) ? content : {};
  if (typeof stored.version === 'number' && stored.version > IGNORED_THREADS_VERSION)
    return undefined;
  return {
    ...stored,
    version: IGNORED_THREADS_VERSION,
    rooms: readRooms(
      stored.version === IGNORED_THREADS_VERSION ? stored.rooms : undefined,
      readEdits(edits)
    ),
  };
};

const ignoredThreadsOverlayAtom = atom((get) => {
  const account = get(ignoredThreadsAccountAtom);
  const pending = get(pendingIgnoredThreadsAtom);
  if (!account) return EMPTY_ROOMS;
  return pending?.userId === account.userId && Object.keys(pending.edits).length
    ? capRooms(applyEdits(account.rooms, pending.edits))
    : account.rooms;
});

export const effectiveIgnoredThreadsAtom = selectAtom<IgnoredThreadsByRoom, IgnoredThreadsByRoom>(
  ignoredThreadsOverlayAtom,
  (rooms, previous) => {
    if (!previous) return rooms;
    const entries = Object.entries(rooms);
    let changed = entries.length !== Object.keys(previous).length;
    const shared: IgnoredThreadsByRoom = {};
    for (const [roomId, roots] of entries) {
      const held = previous[roomId];
      if (
        held &&
        (roots === held ||
          (Object.keys(roots).length === Object.keys(held).length &&
            Object.entries(roots).every(([rootId, entry]) =>
              sameIgnoredThreadEdit(entry, held[rootId])
            )))
      )
        shared[roomId] = held;
      else {
        shared[roomId] = roots;
        changed = true;
      }
    }
    return changed ? shared : previous;
  }
);

export const useRoomIgnoredThreads = (
  roomId: string
): Readonly<Record<string, IgnoredThreadEntry>> => {
  const roomAtom = useMemo(
    () => selectAtom(effectiveIgnoredThreadsAtom, (rooms) => rooms[roomId] ?? EMPTY_ROOM),
    [roomId]
  );
  return useAtomValue(roomAtom);
};

export const loadIgnoredThreadsCache = (userId: string): IgnoredThreadsByRoom =>
  readRooms(getLocalStorageItem<unknown>(ignoredThreadsCacheStorageKey(userId), null));

export const saveIgnoredThreadsCache = (userId: string, rooms: IgnoredThreadsByRoom): void => {
  setLocalStorageItem(
    ignoredThreadsCacheStorageKey(userId),
    Object.keys(rooms).length ? rooms : undefined
  );
};

export const loadPendingIgnoredThreads = (userId: string, deviceId: string): IgnoredThreadEdits =>
  readEdits(getLocalStorageItem<unknown>(ignoredThreadsPendingStorageKey(userId, deviceId), null));

export const savePendingIgnoredThreads = (
  userId: string,
  deviceId: string,
  edits: IgnoredThreadEdits
): void => {
  setLocalStorageItem(
    ignoredThreadsPendingStorageKey(userId, deviceId),
    Object.keys(edits).length ? edits : undefined
  );
};

// A reversal matching the old account copy is still an edit once an opposing PUT has started.
// The binding owns this transient baseline; only the pending edits are stored on disk.
const awaitingEcho = new WeakMap<Store, IgnoredThreadEdits>();
export const setIgnoredThreadsAwaitingEcho = (store: Store, edits?: IgnoredThreadEdits): void => {
  if (edits && Object.keys(edits).length) awaitingEcho.set(store, edits);
  else awaitingEcho.delete(store);
};

const editIgnoredThread = (store: Store, roomId: string, rootId: string, entry: Edit): boolean => {
  const account = store.get(ignoredThreadsAccountAtom);
  const pending = store.get(pendingIgnoredThreadsAtom);
  if (
    !account ||
    pending?.userId !== account.userId ||
    !roomId.startsWith('!') ||
    !rootId.startsWith('$') ||
    (entry !== null && !isEntry(entry))
  )
    return false;
  const inFlight = awaitingEcho.get(store)?.[roomId]?.[rootId];
  const synced = account.rooms[roomId]?.[rootId] ?? null;
  const minimal =
    sameIgnoredThreadEdit(entry, synced) &&
    (inFlight === undefined || sameIgnoredThreadEdit(entry, inFlight))
      ? undefined
      : entry;
  if (sameIgnoredThreadEdit(minimal, pending.edits[roomId]?.[rootId])) return false;
  const edits = { ...pending.edits };
  const roots = { ...edits[roomId] };
  if (minimal === undefined) delete roots[rootId];
  else roots[rootId] = minimal;
  if (Object.keys(roots).length) edits[roomId] = roots;
  else delete edits[roomId];
  store.set(pendingIgnoredThreadsAtom, { ...pending, edits });
  return true;
};

export const ignoreThread = (
  store: Store,
  roomId: string,
  threadRootId: string,
  entry: IgnoredThreadEntry
): boolean => editIgnoredThread(store, roomId, threadRootId, entry);

export const unignoreThread = (store: Store, roomId: string, threadRootId: string): void => {
  editIgnoredThread(store, roomId, threadRootId, null);
};
