import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { IconChevronDown } from '@tabler/icons-react';
import { Text, type RectCords } from 'folds';
import type { ThreadRecencyWindow } from '../../event-store/threads/roomThreadOverviewModel';
import { ChoiceMenu } from '../../ui/ChoiceMenu';
import { PopOut } from '../../ui/directional';
import * as overviewCss from '../overview/RoomThreadOverview.css';
import * as dropdownCss from '../overview/ThreadFilterDropdown.css';

type RecencyFilterProps = {
  value?: ThreadRecencyWindow;
  onChange: (value: ThreadRecencyWindow | undefined) => void;
};

export function RecencyFilter({ value, onChange }: RecencyFilterProps) {
  const { t } = useTranslation();
  const [anchor, setAnchor] = useState<RectCords>();
  const label = t('allThreads.recency.label');
  const choices = [
    { value: undefined, name: t('allThreads.recency.anyTime') },
    { value: 'today', name: t('allThreads.recency.today') },
    { value: '7d', name: t('allThreads.recency.last7Days') },
    { value: '30d', name: t('allThreads.recency.last30Days') },
  ] satisfies ReadonlyArray<{ value: ThreadRecencyWindow | undefined; name: string }>;
  const current = choices.findIndex((choice) => choice.value === value);
  const close = () => setAnchor(undefined);

  return (
    <>
      <button
        type="button"
        className={classNames(overviewCss.FilterButton, value && dropdownCss.TriggerActive)}
        aria-label={label}
        aria-description={choices[current]?.name}
        aria-haspopup="menu"
        aria-expanded={anchor !== undefined}
        data-recency-filter-button="true"
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          setAnchor(anchor ? undefined : event.currentTarget.getBoundingClientRect());
        }}
      >
        <Text size="T200" truncate className={dropdownCss.TriggerValue}>
          {value ? choices[current]?.name : t('thread.filters.activity')}
        </Text>
        <IconChevronDown size={14} stroke={1.8} aria-hidden="true" />
      </button>
      <PopOut
        anchor={anchor}
        position="Bottom"
        align="Start"
        offset={4}
        content={
          <ChoiceMenu
            label={label}
            choices={choices}
            current={current}
            onChoose={(index) => {
              const choice = choices[index];
              if (!choice) return;
              close();
              onChange(choice.value);
            }}
            onDismiss={close}
          />
        }
      />
    </>
  );
}
