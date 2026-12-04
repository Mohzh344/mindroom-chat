import type { ScopedDesktopAccess } from './desktopAccessStatus';
import { tryDesktopAccountKey } from './desktopAccountKey';

export const withTestAccount = (
  snapshot: Omit<ScopedDesktopAccess, 'accounts'>
): ScopedDesktopAccess => {
  const { status, consent } = snapshot;
  const homeserver = status?.pairing.homeserver ?? null;
  const userId = status?.pairing.user_id ?? null;
  const accountKey = tryDesktopAccountKey(homeserver, userId);
  return {
    ...snapshot,
    accounts:
      accountKey && status
        ? { [accountKey]: { accountKey, homeserver, userId, status, consent } }
        : {},
  };
};
