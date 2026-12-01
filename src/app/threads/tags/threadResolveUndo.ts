import { atom, type createStore } from 'jotai';
import type { TagMetadata } from '../../event-store/threads/threadTags';

type Store = ReturnType<typeof createStore>;

export type ThreadResolveUndoItem = Readonly<{
  threadRootId: string;
  title?: string;
  snooze?: Readonly<{ metadata: TagMetadata; clearing: Promise<void> }>;
}>;

export type ThreadResolveUndoEntry = ThreadResolveUndoItem &
  Readonly<{
    roomId: string;
    batch?: readonly ThreadResolveUndoItem[];
  }>;

export class BatchUndoError extends Error {
  readonly roomId: string;
  readonly failedItems: readonly ThreadResolveUndoItem[];

  constructor(firstError: unknown, roomId: string, failedItems: readonly ThreadResolveUndoItem[]) {
    super('Failed to undo one or more thread resolves.', { cause: firstError });
    this.name = 'BatchUndoError';
    this.roomId = roomId;
    this.failedItems = failedItems;
  }
}

export function makeThreadResolveUndoEntry(
  roomId: string,
  items: readonly ThreadResolveUndoItem[]
): ThreadResolveUndoEntry | undefined {
  const [first] = items;
  if (!first) return undefined;
  return items.length === 1
    ? { roomId, ...first }
    : { roomId, threadRootId: first.threadRootId, batch: items };
}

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
