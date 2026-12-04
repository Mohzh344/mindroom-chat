import { useRef, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { IconList } from '@tabler/icons-react';
import { Icon, Text, Tooltip } from 'folds';
import { TooltipProvider } from '../../ui/directional';
import { iconSizeStyle } from '../../ui/iconSize';
import type { CompactThreadLayout } from './compactRoomSections';
import { ColumnsThreadsIcon } from './ColumnsThreadsIcon';
import { GroupThreadsIcon } from './GroupThreadsIcon';
import { useSlidingPill } from './useSlidingPill';
import * as css from './ThreadLayoutPill.css';

export function ThreadLayoutPill({
  layout,
  showColumns,
  onSelect,
}: {
  layout: CompactThreadLayout;
  showColumns: boolean;
  onSelect: (layout: CompactThreadLayout) => void;
}) {
  const { t } = useTranslation();
  const group = useRef<HTMLDivElement>(null);
  const pill = useRef<HTMLSpanElement>(null);
  useSlidingPill(group, pill, layout);
  const options = [
    {
      id: 'list',
      label: t('threadFilter.list'),
      icon: <IconList style={iconSizeStyle(14)} stroke={1.8} />,
    },
    {
      id: 'group',
      label: t('threadNav.group'),
      icon: <Icon size="Inherit" src={GroupThreadsIcon} style={iconSizeStyle(14)} />,
    },
    ...(showColumns
      ? [
          {
            id: 'columns' as const,
            label: t('threadNav.columns'),
            icon: <Icon size="Inherit" src={ColumnsThreadsIcon} style={iconSizeStyle(14)} />,
          },
        ]
      : []),
  ] as const;

  const navigate = (event: KeyboardEvent<HTMLButtonElement>) => {
    const buttons = [...(group.current?.querySelectorAll('button') ?? [])];
    const at = buttons.indexOf(event.currentTarget);
    if (at < 0) return;
    const rtl = getComputedStyle(event.currentTarget).direction === 'rtl';
    const step =
      event.key === 'ArrowRight' ? (rtl ? -1 : 1) : event.key === 'ArrowLeft' ? (rtl ? 1 : -1) : 0;
    const next =
      event.key === 'Home'
        ? buttons[0]
        : event.key === 'End'
          ? buttons.at(-1)
          : step === 0
            ? undefined
            : buttons[(at + step + buttons.length) % buttons.length];
    if (next) {
      event.preventDefault();
      next.focus();
    }
  };

  return (
    <div ref={group} className={css.Track} role="group" aria-label={t('threadFilter.layout')}>
      <span ref={pill} className={css.Pill} aria-hidden="true" />
      {options.map(({ id, label, icon }) => (
        <TooltipProvider
          key={id}
          position="Bottom"
          align="Center"
          tooltip={
            <Tooltip>
              <Text size="T200">{label}</Text>
            </Tooltip>
          }
        >
          {(ref) => (
            <button
              ref={ref}
              type="button"
              className={css.Option}
              aria-label={label}
              aria-pressed={layout === id}
              data-layout-option={id}
              onKeyDown={navigate}
              onClick={() => onSelect(id)}
            >
              <span className={css.Glyph} aria-hidden="true">
                {icon}
              </span>
              <Text as="span" size="T200" className={css.Label}>
                {label}
              </Text>
            </button>
          )}
        </TooltipProvider>
      ))}
    </div>
  );
}
