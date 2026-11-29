import { atom, type Atom } from 'jotai';
import { selectAtom } from 'jotai/utils';
import { crossRoomThreadIndexAtom, type CrossRoomThreadIndexEntry } from './crossRoomThreadIndex';

type RoomEntries = ReadonlyMap<string, CrossRoomThreadIndexEntry>;

const NO_ENTRIES: RoomEntries = new Map();
// Read-only, so it holds nothing an account could leave behind.
export const noEntriesAtom = atom(() => NO_ENTRIES);
const sameEntries = (left: RoomEntries, right: RoomEntries): boolean =>
  left.size === right.size && [...left].every(([rootId, entry]) => right.get(rootId) === entry);

const roomEntriesAtoms = new Map<string, Atom<RoomEntries>>();

/** The index entries of one room's threads by root ID, new only when one of them changed. */
export const roomEntriesAtom = (roomId: string): Atom<RoomEntries> => {
  let entriesAtom = roomEntriesAtoms.get(roomId);
  if (!entriesAtom) {
    entriesAtom = selectAtom(
      crossRoomThreadIndexAtom,
      (snapshot): RoomEntries => {
        const entries = new Map<string, CrossRoomThreadIndexEntry>();
        snapshot.entries.forEach((entry) => {
          if (entry.roomId === roomId) entries.set(entry.threadRootId, entry);
        });
        return entries;
      },
      sameEntries
    );
    roomEntriesAtoms.set(roomId, entriesAtom);
  }
  return entriesAtom;
};
