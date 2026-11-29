import { ReactNode, useMemo } from 'react';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { ClosedNavCategoriesProvider } from '../ui/nav/useClosedNavCategories';
import { NavToActivePathProvider } from '../routes/useNavToActivePath';
import { makeClosedNavCategoriesAtom } from '../ui/nav/closedNavCategories';
import { makeNavToActivePathAtom } from '../routes/navToActivePath';
import { RECENTLY_OPENED_NAV_CATEGORY_ID } from '../sidebar/threads/recentlyOpenedCategory';
import {
  THREAD_NAV_CATEGORY_ID,
  threadNavSectionCategoryId,
} from '../sidebar/threads/ThreadNavCategory';

export const STATIC_SIDEBAR_FOLD_DEFAULTS = [
  RECENTLY_OPENED_NAV_CATEGORY_ID,
  THREAD_NAV_CATEGORY_ID,
  threadNavSectionCategoryId('quiet'),
  threadNavSectionCategoryId('resolved'),
] as const;

/**
 * The account's stored navigation state on this device: which sidebar categories are collapsed
 * (THREADS, its Quiet and Resolved sections and Recently Opened start collapsed until the person
 * opens them)
 * and the last page of each section.
 */
export function ClientInitStorageAtom({ children }: { children: ReactNode }) {
  const userId = useMatrixClient().getSafeUserId();
  const stored = useMemo(
    () => ({
      closedCategories: makeClosedNavCategoriesAtom(userId, STATIC_SIDEBAR_FOLD_DEFAULTS),
      lastPaths: makeNavToActivePathAtom(userId),
    }),
    [userId]
  );

  return (
    <ClosedNavCategoriesProvider value={stored.closedCategories}>
      <NavToActivePathProvider value={stored.lastPaths}>{children}</NavToActivePathProvider>
    </ClosedNavCategoriesProvider>
  );
}
