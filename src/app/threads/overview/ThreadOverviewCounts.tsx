import { useCallback, useEffect, useRef, useState, type FocusEvent } from 'react';
import { Text, Tooltip, toRem } from 'folds';
import { IconInfoCircle, IconMessages } from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import { TooltipProvider } from '../../ui/directional';
import { Surface } from '../../ui/glass/GlassPrimitives';
import { localDigits } from '../../lib/localDigits';
import {
  hasActiveThreadFilters,
  type StatusCounts,
  type ThreadFilterKey,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import * as css from './RoomThreadOverview.css';
import { useKeepInsideToolbar } from './useKeepInsideToolbar';

type ThreadCounts = { threadCount: number; totalThreadCount: number };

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
  tagCounts,
  threadCount,
  totalThreadCount,
}: ThreadCounts & {
  statusCounts?: StatusCounts;
  tagCounts?: Record<string, number>;
}) {
  const { t, i18n } = useTranslation();
  const digits = (count: number) => localDigits(String(count), i18n.language);
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  useKeepInsideToolbar(panelRef);

  const tooltipText = statusCounts
    ? (Object.keys(STATUS_LABEL_KEYS) as ThreadFilterKey[])
        // Lowercasing works for en/de/nl alike here: the labels read as
        // adjectives in the count summary ("3 gel\u00F6st"), not as nouns.
        .map((key) => `${digits(statusCounts[key])} ${t(STATUS_LABEL_KEYS[key]).toLowerCase()}`)
        .join(' \u00B7 ')
    : t('thread.stats.threadCount', { count: totalThreadCount });

  const handleBlur = useCallback((e: FocusEvent) => {
    if (containerRef.current && !containerRef.current.contains(e.relatedTarget)) {
      setOpen(false);
    }
  }, []);

  const tagEntries = tagCounts ? Object.entries(tagCounts).sort((a, b) => b[1] - a[1]) : [];
  const isFiltered = threadCount !== totalThreadCount;

  return (
    <div
      ref={containerRef}
      className={css.InfoContainer}
      onBlur={handleBlur}
      onKeyDown={(event) => {
        // Escape closes the statistics, as it does the other panels of the bar, and nothing else.
        if (!open || event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        containerRef.current?.querySelector<HTMLElement>('[data-info-button]')?.focus();
      }}
    >
      <TooltipProvider
        position="Bottom"
        align="Center"
        tooltip={
          <Tooltip style={{ maxWidth: toRem(320) }}>
            <Text size="T200">{tooltipText}</Text>
          </Tooltip>
        }
      >
        {(triggerRef) => (
          <button
            ref={triggerRef}
            type="button"
            className={css.InfoButton}
            onClick={() => setOpen((prev) => !prev)}
            aria-label={t('thread.stats.aria')}
            aria-expanded={open}
            aria-haspopup="dialog"
            data-info-button="true"
          >
            <IconInfoCircle size={16} stroke={1.8} aria-hidden="true" />
          </button>
        )}
      </TooltipProvider>
      {open && (
        <Surface
          ref={panelRef}
          level="overlay"
          variant="SurfaceVariant"
          className={css.InfoPopover}
          role="dialog"
          aria-label={t('thread.stats.aria')}
          data-info-popover="true"
        >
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
        </Surface>
      )}
    </div>
  );
}

export function ThreadCountBadge({ threadCount, totalThreadCount }: ThreadCounts) {
  const { t, i18n } = useTranslation();
  return (
    <TooltipProvider
      position="Bottom"
      align="Center"
      tooltip={
        <Tooltip style={{ maxWidth: toRem(200) }}>
          <Text size="T200">
            {t('mindroomUi.threads.roomThreadOverview.threadCount', { count: threadCount })}
          </Text>
        </Tooltip>
      }
    >
      {(triggerRef) => (
        <span ref={triggerRef} className={css.CompactCount} data-thread-count="true">
          <IconMessages size={14} stroke={1.8} aria-hidden="true" />
          <Text
            size="T200"
            className={css.CompactCountValue}
            data-reserve={localDigits(String(totalThreadCount), i18n.language)}
          >
            {localDigits(String(threadCount), i18n.language)}
          </Text>
        </span>
      )}
    </TooltipProvider>
  );
}

// How long a filter change's summary stays in the live region.
const SPOKEN_SUMMARY_MS = 5_000;
const VISUALLY_HIDDEN = {
  position: 'absolute',
  width: 1,
  height: 1,
  overflow: 'hidden',
  clip: 'rect(0,0,0,0)',
} as const;

export function ThreadFilterSummary({
  state,
  threadCount,
  totalThreadCount,
  simpleMode,
  isThreadSortFrozen,
}: ThreadCounts & {
  state: ThreadFilterState;
  simpleMode: boolean;
  isThreadSortFrozen: boolean;
}) {
  const { t } = useTranslation();
  const filtersActive = hasActiveThreadFilters(state);
  const countSummary = filtersActive
    ? t('mindroomUi.threads.roomThreadOverview.showingFilteredThreads', {
        count: threadCount,
        total: totalThreadCount,
      })
    : t('mindroomUi.threads.roomThreadOverview.showingAllThreads', {
        count: threadCount,
      });
  const filterSummary = state.forMe
    ? t('mindroomUi.threads.roomThreadOverview.forMeSummary', { summary: countSummary })
    : countSummary;
  const liveSummary = isThreadSortFrozen
    ? t('mindroomUi.threads.roomThreadOverview.sortLockedSummary', {
        summary: filterSummary,
      })
    : filterSummary;
  // The live region speaks when the person changes the filters or the sort, not each time a
  // message moves the count, and empties again after a while; the summary itself stays readable.
  const filterKey = JSON.stringify([state, isThreadSortFrozen, simpleMode]);
  const spokenFilterKey = useRef(filterKey);
  const [spokenSummary, setSpokenSummary] = useState('');
  useEffect(() => {
    if (spokenFilterKey.current === filterKey) return;
    spokenFilterKey.current = filterKey;
    setSpokenSummary(liveSummary);
  }, [filterKey, liveSummary]);
  useEffect(() => {
    if (!spokenSummary) return undefined;
    const timer = setTimeout(() => setSpokenSummary(''), SPOKEN_SUMMARY_MS);
    return () => clearTimeout(timer);
  }, [spokenSummary]);

  return (
    <>
      <div style={VISUALLY_HIDDEN}>{liveSummary}</div>
      <div aria-live="polite" aria-atomic="true" style={VISUALLY_HIDDEN}>
        {spokenSummary}
      </div>
    </>
  );
}
