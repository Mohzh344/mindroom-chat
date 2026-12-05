import {
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type Ref,
} from 'react';
import { IconSearch } from '@tabler/icons-react';
import { Text, Tooltip, toRem } from 'folds';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import { useComposingCheck } from '../../lib/hooks/useComposingCheck';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { hasOpenOverlay } from '../../lib/openOverlay';
import { TooltipProvider } from '../../ui/directional';
import { iconSizeStyle } from '../../ui/iconSize';
import { threadFilterFreeTextSpan } from '../../event-store/threads/threadFilterDsl';
import { isComposingKey } from '../../shortcuts/shortcuts';
import * as css from './RoomThreadOverview.css';

export type ThreadSearchBarHandle = {
  openAndFocus: () => void;
  close: () => void;
};

export function ThreadSearchBar({
  ref,
  crossRoomDsl,
  hasMindroomAgents,
  searchQuery,
  filtering,
  onSearchQueryChange,
  onSubmit,
  onEscape,
  onToggleCollapse,
}: {
  ref?: Ref<ThreadSearchBarHandle>;
  onSubmit?: (draft: string) => void;
  onEscape?: (draft: string) => void;
  onToggleCollapse?: () => void;
  crossRoomDsl: boolean;
  hasMindroomAgents?: boolean;
  searchQuery: string;
  /** The query filters by something no other control shows, so the button lights up. */
  filtering: boolean;
  onSearchQueryChange: (query: string) => void;
}) {
  const { t } = useTranslation();
  const composing = useComposingCheck();
  // Collapsed until asked for, even while a query filters; the button then shows that it does.
  const [expanded, setExpanded] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const selectOnMount = useRef(false);
  const focusDraft = useCallback(
    (input: HTMLInputElement) => {
      input.focus();
      if (!crossRoomDsl && !hasMindroomAgents) {
        input.select();
        return;
      }
      const { value } = input;
      const span = threadFilterFreeTextSpan(value, {
        crossRoom: crossRoomDsl,
        agentFilters: hasMindroomAgents,
      });
      if (span) input.setSelectionRange(...span);
      else if (value && /\S$/.test(value)) {
        onSearchQueryChange(`${value} `);
        input.setRangeText(' ', value.length, value.length, 'end');
      } else input.setSelectionRange(value.length, value.length);
    },
    [crossRoomDsl, hasMindroomAgents, onSearchQueryChange]
  );
  const openAndFocus = useCallback(() => {
    if (inputRef.current) {
      focusDraft(inputRef.current);
    } else {
      selectOnMount.current = true;
      setExpanded(true);
    }
  }, [focusDraft]);
  useImperativeHandle(ref, () => ({ openAndFocus, close: () => setExpanded(false) }), [
    openAndFocus,
  ]);
  const focusDraftRef = useLatestRef(focusDraft);
  useLayoutEffect(() => {
    if (!expanded || !inputRef.current) return;
    if (selectOnMount.current) focusDraftRef.current(inputRef.current);
    else inputRef.current.focus();
    selectOnMount.current = false;
  }, [expanded, focusDraftRef]);

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.defaultPrevented || isComposingKey(e.nativeEvent)) return;
    if (e.key === 'Enter') {
      if (composing(e.nativeEvent)) return;
      e.preventDefault();
      onSubmit?.(e.currentTarget.value);
    } else if (e.key === 'Escape' && !hasOpenOverlay()) {
      e.preventDefault();
      e.stopPropagation();
      e.nativeEvent.stopImmediatePropagation();
      const draft = e.currentTarget.value;
      setExpanded(false);
      onEscape?.(draft);
      if (e.currentTarget === e.currentTarget.ownerDocument.activeElement) {
        containerRef.current?.querySelector('button')?.focus({ preventScroll: true });
      }
    }
  };

  return (
    <div ref={containerRef} className={css.SearchContainer} data-search-bar="true">
      <TooltipProvider
        position="Bottom"
        align="Center"
        tooltip={
          <Tooltip style={{ maxWidth: toRem(160) }}>
            <Text size="T200">{t('mindroomUi.threads.roomThreadOverview.searchThreads')}</Text>
          </Tooltip>
        }
      >
        {(triggerRef) => (
          <button
            ref={triggerRef}
            type="button"
            className={classNames(css.InfoButton, filtering && css.SearchButtonFiltering)}
            onClick={() => {
              setExpanded(!expanded);
              if (expanded) onToggleCollapse?.();
            }}
            aria-label={t('mindroomUi.threads.roomThreadOverview.searchThreads')}
            aria-expanded={expanded}
            data-search-toggle="true"
          >
            <IconSearch style={iconSizeStyle(14)} stroke={1.8} aria-hidden="true" />
          </button>
        )}
      </TooltipProvider>
      {expanded && (
        <input
          ref={inputRef}
          type="text"
          className={css.SearchInput}
          value={searchQuery}
          onChange={(e) => onSearchQueryChange(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={
            crossRoomDsl
              ? t('allThreads.searchPlaceholder')
              : t('mindroomUi.threads.roomThreadOverview.searchThreads2')
          }
          aria-label={t('mindroomUi.threads.roomThreadOverview.searchThreads')}
          data-search-input="true"
        />
      )}
    </div>
  );
}
