import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { IconChevronDown, IconClock } from '@tabler/icons-react';
import { Text } from 'folds';
import type { ThreadTimeFilter as TimeFilter } from '../../event-store/threads/roomThreadOverviewModel';
import {
  isThreadTimeFilterDays,
  THREAD_TIME_FILTER_MAX_DAYS,
  THREAD_TIME_FILTER_MIN_DAYS,
} from '../../event-store/threads/threadTimeFilter';
import { localDigits } from '../../lib/localDigits';
import { iconSizeStyle } from '../../ui/iconSize';
import { ToolbarPopover } from './ToolbarPopover';
import { TightTriggerIcon, TightTriggerLabel } from './RoomThreadOverview.css';
import * as shared from './ThreadFilterDropdown.css';
import * as css from './ThreadTimeFilter.css';

const PRESETS = [
  undefined,
  { kind: 'within', days: 1 },
  { kind: 'within', days: 3 },
  { kind: 'within', days: 7 },
  { kind: 'within', days: 30 },
  { kind: 'olderThan', days: 7 },
] as const;

export function useThreadTimeLabels() {
  const { t, i18n } = useTranslation();
  const number = (days: number) => localDigits(String(days), i18n.language);
  return {
    long: (time: TimeFilter | undefined) => {
      if (!time) return t('threadFilter.anyTime');
      if (time.kind === 'olderThan')
        return t('threadFilter.olderThan', { count: time.days, number: number(time.days) });
      return time.days === 1
        ? t('threadFilter.today24h')
        : t('threadFilter.within', { count: time.days, number: number(time.days) });
    },
    short: (time: TimeFilter | undefined) => {
      if (!time) return t('threadFilter.time');
      if (time.kind === 'olderThan')
        return t('threadFilter.shortOlder', { number: number(time.days) });
      return time.days === 1
        ? t('threadFilter.day24h')
        : t('threadFilter.shortDays', { number: number(time.days) });
    },
  };
}

function TimeOptions({
  value,
  onChange,
}: {
  value?: TimeFilter;
  onChange: (value: TimeFilter | undefined) => void;
}) {
  const { t } = useTranslation();
  const labels = useThreadTimeLabels();
  const [days, setDays] = useState(value?.kind === 'within' ? String(value.days) : '');
  const [invalid, setInvalid] = useState(false);
  const isCurrent = (option: TimeFilter | undefined) =>
    value?.kind === option?.kind && value?.days === option?.days;

  return (
    <div
      className={css.Options}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        if (event.target instanceof HTMLInputElement && event.target.type === 'number') return;
        const stops = [...event.currentTarget.querySelectorAll<HTMLElement>('button, input')];
        const at = stops.indexOf(event.target as HTMLElement);
        event.preventDefault();
        stops[(at + (event.key === 'ArrowDown' ? 1 : stops.length - 1)) % stops.length]?.focus();
      }}
    >
      {PRESETS.map((option, index) => (
        <button
          key={index}
          type="button"
          className={css.Preset}
          aria-pressed={isCurrent(option)}
          data-initial-focus={
            isCurrent(option) || (index === 0 && !PRESETS.some(isCurrent)) ? '' : undefined
          }
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onChange(option)}
        >
          {labels.long(option)}
        </button>
      ))}
      <form
        className={css.Custom}
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          const parsed = Number(days);
          if (!isThreadTimeFilterDays(parsed)) {
            setInvalid(true);
            return;
          }
          onChange({ kind: 'within', days: parsed });
        }}
      >
        <label className={css.Options}>
          {t('threadFilter.customDays')}
          <input
            className={shared.Search}
            type="number"
            inputMode="numeric"
            min={THREAD_TIME_FILTER_MIN_DAYS}
            max={THREAD_TIME_FILTER_MAX_DAYS}
            step={1}
            value={days}
            aria-invalid={invalid}
            onChange={(event) => {
              setDays(event.target.value);
              setInvalid(false);
            }}
          />
        </label>
        <button
          className={shared.Clear}
          type="submit"
          onMouseDown={(event) => event.preventDefault()}
        >
          {t('threadFilter.apply')}
        </button>
      </form>
      {invalid && (
        <Text size="T200" role="alert">
          {t('threadFilter.invalidDays')}
        </Text>
      )}
    </div>
  );
}

export function ThreadTimeFilter({
  value,
  onChange,
}: {
  value?: TimeFilter;
  onChange: (value: TimeFilter | undefined) => void;
}) {
  const { t } = useTranslation();
  const labels = useThreadTimeLabels();
  const label = value
    ? t('threadFilter.timeChip', { value: labels.long(value) })
    : t('threadFilter.time');
  return (
    <ToolbarPopover
      name="time-filter"
      label={label}
      active={Boolean(value)}
      className={css.Popover}
      trigger={
        <>
          <span className={value ? undefined : TightTriggerLabel}>
            <Text as="span" size="T200">
              {labels.short(value)}
            </Text>
          </span>
          <span className={TightTriggerLabel} aria-hidden="true">
            <IconChevronDown style={iconSizeStyle(14)} />
          </span>
          {!value && (
            <span className={TightTriggerIcon} aria-hidden="true">
              <IconClock style={iconSizeStyle(14)} />
            </span>
          )}
        </>
      }
    >
      {(close) => (
        <TimeOptions
          value={value}
          onChange={(next) => {
            onChange(next);
            close();
          }}
        />
      )}
    </ToolbarPopover>
  );
}
