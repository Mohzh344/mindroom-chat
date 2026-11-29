import type { createStore } from 'jotai';
import {
  type SidebarFoldsMap,
  pendingSidebarFoldsAtom,
  sidebarFoldsAccountAtom,
} from '../../app/preferences/roamingSidebarFolds';

/** Seed the sidebar state normally bound by ClientBindAtoms before the shell mounts. */
export const seedSidebarFolds = (
  store: ReturnType<typeof createStore>,
  userId: string,
  folds: SidebarFoldsMap = {}
): void => {
  store.set(sidebarFoldsAccountAtom, { userId, folds });
  store.set(pendingSidebarFoldsAtom, { userId, deviceId: 'TEST', folds: {} });
};
