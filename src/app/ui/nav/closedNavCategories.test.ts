import { createStore } from 'jotai';
import { describe, expect, it } from 'vitest';
import { RECENTLY_OPENED_NAV_CATEGORY_ID } from '../../sidebar/threads/recentlyOpenedCategory';
import {
  pendingSidebarFoldsAtom,
  sidebarFoldsAccountAtom,
} from '../../preferences/roamingSidebarFolds';
import { seedSidebarFolds } from '../../../test/utils/sidebarFolds';
import { makeClosedNavCategoriesAtom } from './closedNavCategories';

const USER_ID = '@alice:example.org';

describe('closed navigation categories', () => {
  it('ranks pending and account choices above legacy folds and defaults', () => {
    const store = createStore();
    const work = 'home|space|!work';
    const account = {
      userId: USER_ID,
      folds: { [work]: true, [RECENTLY_OPENED_NAV_CATEGORY_ID]: true },
      legacyFolds: { [work]: true, [RECENTLY_OPENED_NAV_CATEGORY_ID]: false },
    };
    const pending = { userId: USER_ID, deviceId: 'A', folds: { [work]: false } };
    store.set(sidebarFoldsAccountAtom, account);
    store.set(pendingSidebarFoldsAtom, pending);
    const categories = makeClosedNavCategoriesAtom(USER_ID, [RECENTLY_OPENED_NAV_CATEGORY_ID]);
    store.set(categories, { type: 'INIT_CLOSED', categoryIds: [work] });
    expect(store.get(categories)).toEqual(new Set([RECENTLY_OPENED_NAV_CATEGORY_ID]));
    expect(store.get(pendingSidebarFoldsAtom)).toBe(pending);
    expect(store.get(sidebarFoldsAccountAtom)).toBe(account);
  });

  it('keeps an explicit toggle when Home adds another default-closed space', () => {
    const store = createStore();
    seedSidebarFolds(store, USER_ID);
    const categories = makeClosedNavCategoriesAtom(USER_ID);
    const work = 'home|space|!work';
    const garden = 'home|space|!garden';
    store.set(categories, { type: 'INIT_CLOSED', categoryIds: [work] });
    expect(store.get(categories)).toEqual(new Set([work]));

    store.set(categories, { type: 'DELETE', categoryId: work });
    store.set(categories, { type: 'INIT_CLOSED', categoryIds: [work, garden] });
    expect(store.get(categories)).toEqual(new Set([garden]));
  });
});
