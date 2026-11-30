import {
  lazy,
  Suspense,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import type { RectCords } from 'folds';
import type { ThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import type { CompactThreadCardViewModel } from '../../event-store/threads/types';
import { PowerLevelsContextProvider, usePowerLevels } from '../../matrix/hooks/usePowerLevels';
import type { ThreadActionsMenuProps } from '../ThreadActionsMenu';
import { findCompactCard } from './compactCardKeys';
import { focusBesideHiddenIgnoredCard } from './CompactThreadCardChrome';

const ThreadActionsMenu = lazy(() =>
  import('../ThreadActionsMenu').then((module) => ({ default: module.ThreadActionsMenu }))
);

export function LazyThreadActionsMenu(props: ThreadActionsMenuProps) {
  return (
    <Suspense fallback={null}>
      <ThreadActionsMenu {...props} />
    </Suspense>
  );
}

function ThreadActionsMenuWithPowerLevels(props: ThreadActionsMenuProps) {
  const powerLevels = usePowerLevels(props.room);
  return (
    <PowerLevelsContextProvider value={powerLevels}>
      <LazyThreadActionsMenu {...props} />
    </PowerLevelsContextProvider>
  );
}

export function CompactThreadActionsMenu({
  providePowerLevels,
  ...props
}: ThreadActionsMenuProps & { providePowerLevels?: boolean }) {
  return providePowerLevels ? (
    <ThreadActionsMenuWithPowerLevels {...props} />
  ) : (
    <LazyThreadActionsMenu {...props} />
  );
}

export type ThreadActionsMenuState = {
  roomId: string;
  rootId: string;
  anchor: RectCords;
  trigger?: HTMLElement;
  viewModel: CompactThreadCardViewModel;
  initialDialog?: 'snooze';
};

export function useThreadActionsMenu({
  listRef,
  listSelector,
  ignoredFilter,
  passive = false,
  roomId,
  scopeKey = roomId,
}: {
  listRef: RefObject<HTMLDivElement | null>;
  listSelector: string;
  ignoredFilter?: ThreadFilterState['ignored'];
  passive?: boolean;
  roomId?: string;
  scopeKey?: string;
}) {
  const [menu, setMenu] = useState<ThreadActionsMenuState>();
  const menuRef = useRef<ThreadActionsMenuState>(undefined);
  const openMenu = useCallback((next: ThreadActionsMenuState) => {
    menuRef.current = next;
    setMenu(next);
  }, []);
  const clearMenu = useCallback((selected: ThreadActionsMenuState) => {
    if (menuRef.current !== selected) return false;
    menuRef.current = undefined;
    setMenu(undefined);
    return true;
  }, []);
  useLayoutEffect(() => {
    if (menuRef.current) clearMenu(menuRef.current);
  }, [clearMenu, scopeKey]);

  const closeMenu = (selected: ThreadActionsMenuState, cardKey: string, nextIgnored?: boolean) => {
    if (!clearMenu(selected) || passive) return;
    const list = listRef.current;
    if (
      nextIgnored !== undefined &&
      focusBesideHiddenIgnoredCard(list, cardKey, ignoredFilter, nextIgnored)
    ) {
      return;
    }
    const trigger = selected.trigger?.isConnected
      ? selected.trigger
      : findCompactCard(list, cardKey);
    (trigger ?? list?.querySelector<HTMLElement>(listSelector))?.focus();
  };
  return { menu, openMenu, clearMenu, closeMenu };
}
