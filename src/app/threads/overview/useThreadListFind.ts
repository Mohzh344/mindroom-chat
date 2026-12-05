import { flushSync } from 'react-dom';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useFindTarget } from '../../shortcuts/findTarget';
import { isKeyboardFocus } from './compactCardKeys';
import type { ThreadSearchBarHandle } from './ThreadSearchBar';

export type ThreadListFindHandle = (preferred?: HTMLElement) => void;

/** Routes conversation Find to an existing toolbar, or temporarily exposes a hidden one. */
export function useThreadListFind({
  containerRef,
  fallbackFocusRef = containerRef,
  enabled,
  hidden = false,
  scopeKey,
  flushSearch,
  openFallback,
}: {
  containerRef: RefObject<HTMLElement | null>;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  enabled: boolean;
  hidden?: boolean;
  scopeKey: string;
  flushSearch?: (draft: string, clearFreeText?: boolean) => void;
  openFallback?: ThreadListFindHandle;
}) {
  const invokingFocus = useRef<HTMLElement | null>(null);
  const searchHandleRef = useRef<ThreadSearchBarHandle | null>(null);
  const pendingFocus = useRef(false);
  const searchRef = useCallback((handle: ThreadSearchBarHandle | null) => {
    searchHandleRef.current = handle;
    if (handle && pendingFocus.current) {
      pendingFocus.current = false;
      handle.openAndFocus();
    }
  }, []);
  const listRef = useRef<ThreadListFindHandle>(null);
  const preferred = useRef<HTMLElement>(undefined);
  const [revealedScope, setRevealedScope] = useState<string>();
  const findSearchRevealed = enabled && revealedScope === scopeKey;
  useEffect(() => {
    if (
      !enabled ||
      typeof document === 'undefined' ||
      typeof document.addEventListener !== 'function'
    )
      return undefined;
    const rememberCard = ({ target }: FocusEvent) => {
      if (!(target instanceof HTMLElement) || !containerRef.current?.contains(target)) return;
      const row = target.closest<HTMLElement>('[data-thread-root-id], [data-message-id]');
      if (row && (isKeyboardFocus(row) || isKeyboardFocus(target))) preferred.current = row;
    };
    document.addEventListener('focusin', rememberCard);
    return () => {
      document.removeEventListener('focusin', rememberCard);
      preferred.current = undefined;
    };
  }, [containerRef, enabled, scopeKey]);
  useLayoutEffect(() => {
    setRevealedScope(undefined);
    invokingFocus.current = null;
    pendingFocus.current = false;
    if (!enabled) searchHandleRef.current?.close();
  }, [enabled, scopeKey]);
  useFindTarget({
    containerRef,
    enabled,
    priority: 2,
    handlers: {
      open: () => {
        const search = searchHandleRef.current;
        if (!search && !hidden) {
          invokingFocus.current = null;
          return false;
        }
        const pane = containerRef.current;
        const origin = pane?.ownerDocument.activeElement;
        if (
          origin instanceof HTMLElement &&
          pane?.contains(origin) &&
          !origin.closest('[data-search-bar]')
        ) {
          invokingFocus.current = origin;
        } else if (!invokingFocus.current?.isConnected) invokingFocus.current = null;
        if (search) search.openAndFocus();
        else {
          pendingFocus.current = true;
          setRevealedScope(scopeKey);
        }
        return true;
      },
    },
  });
  const conceal = (restoreVisible: boolean) => {
    pendingFocus.current = false;
    const origin = invokingFocus.current;
    const restoreHidden = hidden && findSearchRevealed;
    if ((restoreHidden || restoreVisible) && origin?.isConnected && !origin.closest('[inert]')) {
      origin.focus({ preventScroll: true });
    }
    if (restoreHidden) {
      const fallback = fallbackFocusRef.current;
      if (fallback && fallback.ownerDocument.activeElement !== origin) {
        fallback.focus({ preventScroll: true });
      }
    }
    invokingFocus.current = null;
    setRevealedScope(undefined);
    preferred.current = undefined;
  };
  return {
    searchRef,
    listRef,
    findSearchRevealed,
    concealSearch: () => conceal(false),
    submitSearch: (draft: string) => {
      if (!flushSearch) return;
      flushSync(() => flushSearch(draft));
      (listRef.current ?? openFallback)?.(preferred.current);
    },
    escapeSearch: (draft: string) => {
      flushSearch?.(draft, true);
      conceal(true);
    },
  };
}
