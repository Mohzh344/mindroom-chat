import { atom, type createStore } from 'jotai';
import type { TagMetadata } from '../../event-store/threads/threadTags';

type Store = ReturnType<typeof createStore>;

export type ThreadResolveUndoEntry = Readonly<{
  roomId: string;
  threadRootId: string;
  title?: string;
  snooze?: Readonly<{ metadata: TagMetadata; clearing: Promise<void> }>;
}>;

/** Successful resolves, oldest first. Undo pops the last entry. */
export const threadResolveUndoStackAtom = atom<readonly ThreadResolveUndoEntry[]>([]);

const accountsLeft = new WeakMap<Store, number>();

export const threadResolveUndoAccountGuard = (store: Store): (() => boolean) => {
  const left = accountsLeft.get(store);
  return () => accountsLeft.get(store) === left;
};

export const clearThreadResolveUndo = (store: Store): void => {
  accountsLeft.set(store, (accountsLeft.get(store) ?? 0) + 1);
  store.set(threadResolveUndoStackAtom, threadResolveUndoStackAtom.init);
};
