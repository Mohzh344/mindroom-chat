import { atom } from 'jotai';

/** `spaceId` is the parent space; `navigateOnCreate` defaults to true for top-level spaces. */
export type CreateSpaceModalState = {
  spaceId?: string;
  navigateOnCreate?: boolean;
  onCreated?: (spaceId: string) => void;
};

/** The open "create Space" dialog, if any. */
export const createSpaceModalAtom = atom<CreateSpaceModalState | undefined>(undefined);
