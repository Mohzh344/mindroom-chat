import { atom, type createStore } from 'jotai';

type Store = ReturnType<typeof createStore>;

type ThreadIgnoreUndo = { roomId: string; threadRootId: string };

export const threadIgnoreUndoAtom = atom<ThreadIgnoreUndo | undefined>(undefined);

export const showThreadIgnoreUndo = (store: Store, roomId: string, threadRootId: string): void => {
  store.set(threadIgnoreUndoAtom, { roomId, threadRootId });
};
