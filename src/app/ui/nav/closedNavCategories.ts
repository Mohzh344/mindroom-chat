/**
 * Collapsed sidebar categories, per user: pending edits override account choices and defaults.
 */
import { atom, type WritableAtom } from 'jotai';
import {
  clearLegacySidebarFoldsLocalStorage,
  clearSidebarFoldsLocalStorage,
  normalizeSidebarFoldId,
  pendingSidebarFoldsAtom,
  sidebarFoldsAccountAtom,
  sidebarFoldsHomeDefaultsAtom,
} from '../../preferences/roamingSidebarFolds';

export type ClosedNavCategoriesAction =
  | { type: 'PUT'; categoryId: string }
  | { type: 'DELETE'; categoryId: string }
  | { type: 'INIT_CLOSED'; categoryIds: readonly string[] };

export type ClosedNavCategoriesAtom = WritableAtom<Set<string>, [ClosedNavCategoriesAction], void>;

/** A category ID from its parts, for example `makeNavCategoryId('home', 'rooms')`. */
export const makeNavCategoryId = (...parts: string[]): string => parts.join('|');

export const makeClosedNavCategoriesAtom = (
  userId: string,
  initiallyClosedCategoryIds: readonly string[] = []
): ClosedNavCategoriesAtom => {
  const defaults = new Set(initiallyClosedCategoryIds.map(normalizeSidebarFoldId));

  return atom<Set<string>, [ClosedNavCategoriesAction], void>(
    (get) => {
      const account = get(sidebarFoldsAccountAtom);
      if (account?.userId !== userId) return defaults;

      const home = get(sidebarFoldsHomeDefaultsAtom);
      const pending = get(pendingSidebarFoldsAtom);
      const closed = new Set(defaults);
      if (home?.userId === userId) home.ids.forEach((id) => closed.add(id));
      const folds = {
        ...account.legacyFolds,
        ...account.folds,
        ...(pending?.userId === userId ? pending.folds : {}),
      };
      for (const [id, folded] of Object.entries(folds)) {
        if (folded) closed.add(id);
        else closed.delete(id);
      }
      return closed;
    },
    (get, set, action) => {
      const account = get(sidebarFoldsAccountAtom);
      if (account?.userId !== userId) return;
      if (action.type === 'INIT_CLOSED') {
        const home = get(sidebarFoldsHomeDefaultsAtom);
        const previous = home?.userId === userId ? home.ids : undefined;
        const ids = new Set([
          ...(previous ?? []),
          ...action.categoryIds.map(normalizeSidebarFoldId),
        ]);
        if (previous?.size !== ids.size) set(sidebarFoldsHomeDefaultsAtom, { userId, ids });
        return;
      }
      const pending = get(pendingSidebarFoldsAtom);
      if (pending?.userId !== userId) return;
      const id = normalizeSidebarFoldId(action.categoryId);
      const closed = action.type === 'PUT';
      if (pending.folds[id] !== closed) {
        set(pendingSidebarFoldsAtom, { ...pending, folds: { ...pending.folds, [id]: closed } });
      }
    }
  );
};

/** Forgets a user's collapsed categories, for when the account leaves this browser. */
export const clearClosedNavCategoriesStore = (
  userId: string,
  keepPendingKeys?: readonly string[]
): void => {
  clearLegacySidebarFoldsLocalStorage(userId);
  clearSidebarFoldsLocalStorage(userId, keepPendingKeys);
};
