import { IconCheck, IconMessages } from '@tabler/icons-react';
import { Box, Text, toRem } from 'folds';
import { useTranslation } from 'react-i18next';
import type {
  StatusCounts,
  ThreadFilterKey,
} from '../../event-store/threads/roomThreadOverviewModel';
import { localDigits } from '../../lib/localDigits';
import { iconSizeStyle } from '../../ui/iconSize';
import type { StaleCleanupAction } from './CompactStaleThreadsDivider';
import { ToolbarPopover } from './ToolbarPopover';
import * as css from './RoomThreadOverview.css';

const STATUS_LABEL_KEYS = {
  resolved: 'thread.status.resolved',
  snoozed: 'thread.status.snoozed',
  streaming: 'thread.status.streaming',
  scheduled: 'thread.status.scheduled',
  unread: 'thread.status.unread',
  idle: 'thread.status.idle',
} as const satisfies Record<ThreadFilterKey, string>;

export function ThreadInfoPopover({
  statusCounts,
  ignoredCount,
  tagCounts,
  threadCount,
  totalThreadCount,
  staleCleanup,
}: {
  statusCounts?: StatusCounts;
  ignoredCount: number;
  tagCounts?: Record<string, number>;
  threadCount: number;
  totalThreadCount: number;
  staleCleanup?: StaleCleanupAction | undefined;
}) {
  const { t, i18n } = useTranslation();
  const digits = (count: number) => localDigits(String(count), i18n.language);
  const tagEntries = tagCounts ? Object.entries(tagCounts).sort((a, b) => b[1] - a[1]) : [];
  const isFiltered = threadCount !== totalThreadCount;

  return (
    <ToolbarPopover
      name="info"
      label={`${t('thread.stats.aria')}: ${t('thread.stats.threadCount', { count: threadCount })}`}
      className={css.InfoPopover}
      buttonData={{ 'data-thread-count': 'true' }}
      trigger={
        <>
          <IconMessages style={iconSizeStyle(14)} stroke={1.8} aria-hidden="true" />
          <Text
            size="T200"
            className={css.CompactCountValue}
            data-reserve={digits(totalThreadCount)}
          >
            {digits(threadCount)}
          </Text>
        </>
      }
    >
      {(close, getTrigger) => (
        <>
          <Text size="T200" style={{ fontWeight: 600, marginBottom: toRem(4) }}>
            {isFiltered
              ? t('thread.stats.showing', { shown: threadCount, total: totalThreadCount })
              : t('thread.stats.threadCount', { count: totalThreadCount })}
          </Text>
          {statusCounts &&
            (Object.keys(STATUS_LABEL_KEYS) as ThreadFilterKey[]).map((key) => (
              <div key={key} className={css.InfoStatRow}>
                <Text size="T200">{t(STATUS_LABEL_KEYS[key])}</Text>
                <Text size="T200">{digits(statusCounts[key])}</Text>
              </div>
            ))}
          {ignoredCount > 0 && (
            <div className={css.InfoStatRow}>
              <Text size="T200">{t('threadFilters.ignored')}</Text>
              <Text size="T200">{digits(ignoredCount)}</Text>
            </div>
          )}
          {tagEntries.length > 0 && (
            <>
              <div className={css.InfoSectionDivider} />
              <Text size="T200" style={{ fontWeight: 600, marginBottom: toRem(2) }}>
                {t('thread.stats.tags')}
              </Text>
              {tagEntries.map(([tag, count]) => (
                <div key={tag} className={css.InfoStatRow}>
                  <Text size="T200">{tag}</Text>
                  <Text size="T200">{digits(count)}</Text>
                </div>
              ))}
            </>
          )}
          {staleCleanup && (
            <>
              <div className={css.InfoSectionDivider} />
              <button
                type="button"
                className={css.InfoCleanupAction}
                data-stale-cleanup-trigger="info-popover"
                // Keep focus inside the popover until click, including on Safari.
                onMouseDown={(event) => event.preventDefault()}
                onClick={(event) => {
                  close();
                  staleCleanup.onOpen(getTrigger() ?? event.currentTarget);
                }}
              >
                <Box as="span" alignItems="Center" gap="100">
                  <IconCheck
                    style={iconSizeStyle(14)}
                    stroke={1.8}
                    className={css.CleanUpIcon}
                    aria-hidden="true"
                  />
                  <Text size="T200">{t('staleThreads.cleanUp')}</Text>
                </Box>
                <Text size="T200">{digits(staleCleanup.count)}</Text>
              </button>
            </>
          )}
        </>
      )}
    </ToolbarPopover>
  );
}
