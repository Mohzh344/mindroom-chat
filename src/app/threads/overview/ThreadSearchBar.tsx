import { useCallback, useRef, useState, type KeyboardEvent } from 'react';
import { IconSearch } from '@tabler/icons-react';
import { Text, Tooltip, toRem } from 'folds';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import { TooltipProvider } from '../../ui/directional';
import { iconSizeStyle } from '../../ui/iconSize';
import * as css from './RoomThreadOverview.css';

export function ThreadSearchBar({
  crossRoomDsl,
  searchQuery,
  filtering,
  onSearchQueryChange,
}: {
  crossRoomDsl: boolean;
  searchQuery: string;
  /** The query filters by something no other control shows, so the button lights up. */
  filtering: boolean;
  onSearchQueryChange: (query: string) => void;
}) {
  const { t } = useTranslation();
  // Collapsed until asked for, even while a query filters; the button then shows that it does.
  const [expanded, setExpanded] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const handleToggle = useCallback(() => {
    setExpanded((prev) => {
      if (!prev) {
        setTimeout(() => inputRef.current?.focus(), 0);
      }
      return !prev;
    });
  }, []);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (searchQuery.length === 0) {
          setExpanded(false);
        }
      }
    },
    [searchQuery]
  );

  return (
    <div className={css.SearchContainer} data-search-bar="true">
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
            onClick={handleToggle}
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
