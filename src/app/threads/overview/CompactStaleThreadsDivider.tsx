import { Button, Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import * as css from './CompactRoomView.css';

export type StaleCleanupAction = {
  count: number;
  days: number;
  onOpen: (opener: HTMLElement) => void;
};

export function CompactStaleCleanupButton({
  action,
  trigger,
}: {
  action: StaleCleanupAction;
  trigger: 'quiet-header' | 'quiet-column';
}) {
  const { t, i18n } = useTranslation();
  const { count, onOpen } = action;
  return (
    <Button
      type="button"
      size="300"
      radii="Pill"
      fill="Soft"
      variant="Primary"
      className={css.StaleCleanupAction}
      data-stale-cleanup-trigger={trigger}
      before={<Icon size="50" src={Icons.Check} aria-hidden="true" />}
      onClick={(event) => onOpen(event.currentTarget)}
    >
      <Text as="span" size="T200" className={css.StalePillLabel}>
        {t('staleThreads.cleanUp')} · {new Intl.NumberFormat(i18n.language).format(count)}
      </Text>
    </Button>
  );
}

export function CompactStaleThreadsDivider({ count, days, onOpen }: StaleCleanupAction) {
  const { t } = useTranslation();
  return (
    <div className={css.StaleBandDivider} data-stale-threads-divider="true">
      <span className={css.StaleBandHeading}>
        <Icon size="100" src={Icons.Clock} className={css.StaleBandIcon} aria-hidden="true" />
        <Text as="span" size="T200" className={css.StaleBandLabel}>
          {t('staleThreads.dividerLabel', { count, days })}
        </Text>
      </span>
      <span className={css.StaleBandRule} aria-hidden="true" />
      <Button
        type="button"
        size="300"
        radii="Pill"
        fill="Soft"
        variant="Primary"
        className={css.StaleBandButton}
        data-stale-cleanup-trigger="divider"
        onClick={(event) => onOpen(event.currentTarget)}
      >
        <Text as="span" size="T200" className={css.StalePillLabel}>
          {t('staleThreads.reviewAndResolve')}
        </Text>
      </Button>
    </div>
  );
}
