import { Icon, type IconSrc, Text, Tooltip, toRem } from 'folds';
import { IconSortAscending, IconSortDescending } from '@tabler/icons-react';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import { TooltipProvider } from '../../ui/directional';
import type { ThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import * as css from './RoomThreadOverview.css';

/** A filter-bar toggle that shows only its icon on a narrow bar. */
export function ThreadBarToggle({
  label,
  hint,
  icon,
  on,
  onToggle,
  sections,
  columns,
}: {
  label: string;
  hint: string;
  icon: IconSrc;
  on: boolean;
  onToggle: () => void;
  sections?: boolean;
  columns?: boolean;
}) {
  return (
    <TooltipProvider
      position="Bottom"
      align="Center"
      tooltip={
        <Tooltip style={{ maxWidth: toRem(220) }}>
          <Text size="T200">{hint}</Text>
        </Tooltip>
      }
    >
      {(triggerRef) => (
        <button
          ref={triggerRef}
          type="button"
          className={classNames(css.SortButton, on && css.SortButtonActive)}
          aria-pressed={on}
          onClick={onToggle}
          aria-label={label}
          {...(sections ? { 'data-thread-sections': 'true' } : undefined)}
          {...(columns ? { 'data-thread-columns': 'true' } : undefined)}
        >
          <Icon size="100" src={icon} aria-hidden="true" />
          <Text size="T200" className={css.BarToggleLabel}>
            {label}
          </Text>
        </button>
      )}
    </TooltipProvider>
  );
}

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
          {state.sortBy === 'natural' ? (
            <Text size="T200">{t('mindroomUi.threads.roomThreadOverview.natural')}</Text>
          ) : (
            <>
              <Text size="T200">{t('mindroomUi.threads.roomThreadOverview.lastReply')}</Text>
              {state.sortDirection === 'desc' ? (
                <IconSortDescending size={14} stroke={1.8} aria-hidden="true" />
              ) : (
                <IconSortAscending size={14} stroke={1.8} aria-hidden="true" />
              )}
            </>
          )}
        </button>
      )}
    </TooltipProvider>
  );
}
