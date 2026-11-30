import { IconList, IconSortAscending, IconSortDescending } from '@tabler/icons-react';
import { Text, Tooltip, toRem } from 'folds';
import { useTranslation } from 'react-i18next';
import type { ThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import { TooltipProvider } from '../../ui/directional';
import { iconSizeStyle } from '../../ui/iconSize';
import * as css from './RoomThreadOverview.css';

export function ThreadSortControl({
  state,
  onChange,
}: {
  state: ThreadFilterState;
  onChange: () => void;
}) {
  const { t } = useTranslation();
  const sortLabel =
    state.sortBy === 'natural'
      ? t('mindroomUi.threads.roomThreadOverview.natural')
      : t('mindroomUi.threads.roomThreadOverview.lastReply');

  return (
    <TooltipProvider
      position="Bottom"
      align="Center"
      tooltip={
        <Tooltip style={{ maxWidth: toRem(220) }}>
          <Text size="T200">{sortLabel}</Text>
        </Tooltip>
      }
    >
      {(triggerRef) => (
        <button
          ref={triggerRef}
          type="button"
          className={css.SortButton}
          onClick={onChange}
          aria-label={sortLabel}
          data-sort-by={state.sortBy}
          data-sort-direction={state.sortDirection}
        >
          <span className={css.TightTriggerLabel}>
            <Text as="span" size="T200">
              {sortLabel}
            </Text>
          </span>
          {state.sortBy === 'natural' ? (
            <span className={css.TightTriggerIcon} aria-hidden="true">
              <IconList style={iconSizeStyle(14)} stroke={1.8} />
            </span>
          ) : state.sortDirection === 'asc' ? (
            <IconSortAscending style={iconSizeStyle(14)} stroke={1.8} aria-hidden="true" />
          ) : (
            <IconSortDescending style={iconSizeStyle(14)} stroke={1.8} aria-hidden="true" />
          )}
        </button>
      )}
    </TooltipProvider>
  );
}
