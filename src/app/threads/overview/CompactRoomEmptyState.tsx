import type React from 'react';
import { useId, useMemo, useState } from 'react';
import { IconArrowDown, IconCheck, IconFilter } from '@tabler/icons-react';
import classNames from 'classnames';
import { Button, Spinner, Text } from 'folds';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import { useTranslation } from 'react-i18next';
import {
  effectiveIgnoredFilter,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { isRestrictedTriState } from '../../event-store/threads/threadCrossRoomFilters';
import { isConfirmedMatrixEventId } from '../../event-store/threads/threadRouteUtils';
import { isSnoozedAt } from '../../event-store/threads/threadSnooze';
import type { ThreadRecord } from '../../event-store/threads/types';
import { useAppLanguageCode } from '../../i18n/useAppLanguageCode';
import { useRelativeTime } from '../../i18n/useRelativeTime';
import { ownDirectionLine } from '../../ui/directional';
import { iconSizeStyle } from '../../ui/iconSize';
import { motionAllowed } from '../../ui/listMotion';
import { getRoomThreadTagSnapshotMap, type ThreadTagSnapshot } from '../tags/threadTagSnapshots';
import * as css from './CompactRoomEmptyState.css';
import {
  COMPACT_THREAD_TITLE_LIMIT,
  getCompactThreadTitleText,
  truncateCompactThreadText,
} from './compactThreadCardUtils';

const MAX_RECENTLY_RESOLVED = 2;

export type CompactRoomEmptyStateConfig = {
  filterState: ThreadFilterState;
  now: number;
  ignoredCount?: number;
  canCompose: boolean;
  onReset: () => void;
  onShowAll?: () => void;
  onToggleForMe?: () => void;
  onShowSnoozed: () => void;
  onShowIgnored?: (() => void) | undefined;
};

export type CompactRoomEmptyStateModel = {
  kind: 'inboxZero' | 'filtered';
  totalCount: number;
  openCount: number;
  resolvedCount: number;
  snoozedCount: number;
  ignoredCount: number;
  recentlyResolved: ThreadRecord[];
};

const hasNonForMeNarrowingFilter = (filterState: ThreadFilterState): boolean =>
  (filterState.freeText ?? '').trim() !== '' ||
  (filterState.unsupportedQuery ?? '').trim() !== '' ||
  filterState.tags.size > 0 ||
  filterState.time !== undefined ||
  isRestrictedTriState(filterState.agent) ||
  (filterState.people?.length ?? 0) > 0 ||
  filterState.streaming !== 'any' ||
  filterState.scheduled !== 'any' ||
  filterState.unread !== 'any' ||
  filterState.idle !== 'any' ||
  effectiveIgnoredFilter(filterState) === 'include';

const hasExtraNarrowingFilter = (filterState: ThreadFilterState): boolean =>
  filterState.forMe === true || hasNonForMeNarrowingFilter(filterState);

const isForMeOnlyOpenFilter = (filterState: ThreadFilterState): boolean =>
  filterState.forMe === true &&
  filterState.resolved !== 'include' &&
  filterState.snoozed !== 'include' &&
  !hasNonForMeNarrowingFilter(filterState);

const isViewingOpenThreads = (filterState: ThreadFilterState): boolean =>
  filterState.resolved === 'exclude' && filterState.snoozed !== 'include';

const isKeyboardActivated = (event: React.MouseEvent<HTMLButtonElement>): boolean => {
  if (event.detail === 0) return true;
  try {
    return event.currentTarget.matches(':focus-visible');
  } catch {
    return false;
  }
};

const readRoomTagSnapshots = (room: Room): ReadonlyMap<string, ThreadTagSnapshot> | undefined =>
  room.getLiveTimeline?.() ? getRoomThreadTagSnapshotMap(room) : undefined;

const getRecentlyResolvedTs = (
  record: ThreadRecord,
  tagSnapshots?: ReadonlyMap<string, Pick<ThreadTagSnapshot, 'resolvedTs'>>
): number | undefined =>
  tagSnapshots?.get(record.threadRootId)?.resolvedTs ??
  record.status.lastActivityTs ??
  record.cache.oldestTs;

export const classifyCompactRoomEmptyState = (
  threadRecordMap: ReadonlyMap<string, ThreadRecord>,
  filterState: ThreadFilterState,
  now: number,
  tagSnapshots?: ReadonlyMap<string, Pick<ThreadTagSnapshot, 'resolvedTs'>>,
  ignoredCount = 0
): CompactRoomEmptyStateModel => {
  const hideIgnored = effectiveIgnoredFilter(filterState) === 'exclude';
  const hiddenIgnoredCount = hideIgnored ? ignoredCount : 0;
  let resolvedCount = 0;
  let snoozedCount = 0;
  const resolvedRecords: ThreadRecord[] = [];

  threadRecordMap.forEach((record) => {
    if (hideIgnored && record.status.isIgnored) return;
    if (record.status.isResolved) {
      resolvedCount += 1;
      resolvedRecords.push(record);
    } else if (isSnoozedAt(record.status.snoozedUntilTs, now)) {
      snoozedCount += 1;
    }
  });

  resolvedRecords.sort((a, b) => {
    const primaryDiff =
      (getRecentlyResolvedTs(b, tagSnapshots) ?? 0) - (getRecentlyResolvedTs(a, tagSnapshots) ?? 0);
    if (primaryDiff !== 0) return primaryDiff;
    const activityDiff = (b.status.lastActivityTs ?? 0) - (a.status.lastActivityTs ?? 0);
    if (activityDiff !== 0) return activityDiff;
    const rootDiff = (b.cache.oldestTs ?? 0) - (a.cache.oldestTs ?? 0);
    if (rootDiff !== 0) return rootDiff;
    return a.threadRootId.localeCompare(b.threadRootId);
  });

  const totalCount = threadRecordMap.size;
  const openCount = totalCount - resolvedCount - snoozedCount - hiddenIgnoredCount;
  const kind =
    totalCount > 0 &&
    openCount === 0 &&
    isViewingOpenThreads(filterState) &&
    !hasExtraNarrowingFilter(filterState)
      ? 'inboxZero'
      : 'filtered';

  return {
    kind,
    totalCount,
    openCount,
    resolvedCount,
    snoozedCount,
    ignoredCount: hiddenIgnoredCount,
    recentlyResolved: resolvedRecords.slice(0, MAX_RECENTLY_RESOLVED),
  };
};

type RecentlyResolvedRowProps = {
  room: Room;
  record: ThreadRecord;
  resolvedDisplayTs: number | undefined;
  canToggle: boolean;
  updating: boolean;
  onThreadClick: (threadRootId: string, summaryText?: string) => void;
  onSetResolved: (threadRootId: string, resolved: boolean) => void;
  onRestoreFocus?: () => void;
};

function RecentlyResolvedRow({
  room,
  record,
  resolvedDisplayTs,
  canToggle,
  updating,
  onThreadClick,
  onSetResolved,
  onRestoreFocus,
}: RecentlyResolvedRowProps) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const displayTitle = truncateCompactThreadText(
    getCompactThreadTitleText(room, record.presentation, t),
    COMPACT_THREAD_TITLE_LIMIT
  );
  const relativeTime = useRelativeTime(resolvedDisplayTs, 'compact');
  const resolvedTimeTitle =
    resolvedDisplayTs !== undefined
      ? new Date(resolvedDisplayTs).toLocaleString(language)
      : undefined;
  const reopenLabel = t('threadActions.reopen');
  const reopenDisabled = updating || !isConfirmedMatrixEventId(record.threadRootId);

  return (
    <li className={css.PeekRow} data-recent-resolved-row={record.threadRootId}>
      <button
        type="button"
        className={css.PeekThreadButton}
        onClick={() =>
          onThreadClick(record.threadRootId, record.presentation.recentThreadSummaryText)
        }
      >
        <span className={css.PeekCheckIcon} aria-hidden="true">
          <IconCheck style={iconSizeStyle(12)} stroke={2.4} />
        </span>
        <Text as="span" size="T200" className={css.PeekTitle} {...ownDirectionLine}>
          {displayTitle}
        </Text>
        {relativeTime && (
          <Text
            as="span"
            size="T200"
            priority="400"
            className={css.PeekTime}
            title={resolvedTimeTitle}
          >
            {relativeTime}
          </Text>
        )}
      </button>
      {canToggle && (
        <button
          type="button"
          className={css.ReopenButton}
          disabled={reopenDisabled}
          aria-label={`${reopenLabel}: ${displayTitle}`}
          onClick={(event) => {
            if (isKeyboardActivated(event)) onRestoreFocus?.();
            onSetResolved(record.threadRootId, false);
          }}
        >
          {reopenLabel}
        </button>
      )}
    </li>
  );
}

export type CompactRoomEmptyStateProps = CompactRoomEmptyStateConfig & {
  room: Room;
  threadRecordMap: ReadonlyMap<string, ThreadRecord>;
  indexPending?: boolean;
  canToggle: boolean;
  updatingThreadRootIds: ReadonlySet<string>;
  onThreadClick: (threadRootId: string, summaryText?: string) => void;
  onSetResolved: (threadRootId: string, resolved: boolean) => void;
  onRestoreFocus?: () => void;
};

export function CompactRoomEmptyState({
  room,
  threadRecordMap,
  filterState,
  now,
  ignoredCount,
  canCompose,
  indexPending = false,
  canToggle,
  updatingThreadRootIds,
  onThreadClick,
  onSetResolved,
  onReset,
  onShowAll = onReset,
  onToggleForMe,
  onShowSnoozed,
  onShowIgnored,
  onRestoreFocus,
}: CompactRoomEmptyStateProps) {
  const { t } = useTranslation();
  const recentlyResolvedHeadingId = useId();
  const tagSnapshots = readRoomTagSnapshots(room);
  const [loadState, setLoadState] = useState(() => ({
    roomId: room.roomId,
    settled: !indexPending,
  }));
  const settled =
    loadState.roomId === room.roomId ? loadState.settled || !indexPending : !indexPending;
  if (loadState.roomId !== room.roomId || loadState.settled !== settled) {
    setLoadState({ roomId: room.roomId, settled });
  }
  const initialPending = indexPending && !settled;
  const model = useMemo(
    () =>
      classifyCompactRoomEmptyState(threadRecordMap, filterState, now, tagSnapshots, ignoredCount),
    [threadRecordMap, filterState, now, tagSnapshots, ignoredCount]
  );

  const activateWithFocusRestore = (
    event: React.MouseEvent<HTMLButtonElement>,
    action: () => void
  ) => {
    if (isKeyboardActivated(event)) onRestoreFocus?.();
    action();
  };

  if (model.kind === 'inboxZero') {
    if (initialPending) {
      return (
        <div key="loading" className={css.Root} data-compact-room-empty-state="loading">
          <div className={css.LoadingState} role="status">
            <Spinner size="400" variant="Secondary" />
            <Text as="span" size="T200" priority="400">
              {t('sharedUi.threadsView.loadingThreads')}
            </Text>
          </div>
          {model.totalCount > 0 && (
            <div className={css.SummaryRow}>
              <button
                type="button"
                className={css.InlineLink}
                onClick={(event) => activateWithFocusRestore(event, onShowAll)}
              >
                {t('mindroomUi.threads.compactRoomEmptyState.showAll')}
              </button>
            </div>
          )}
        </div>
      );
    }
    const animateRing = motionAllowed();
    const showAll = model.resolvedCount > 0 || model.snoozedCount > 0 || !onShowIgnored;

    return (
      <div key="inboxZero" className={css.Root} data-compact-room-empty-state="inboxZero">
        <div
          className={classNames(
            css.IconRing,
            css.IconRingSuccess,
            animateRing && css.IconRingSuccessAnimated
          )}
          data-empty-state-ring="success"
          aria-hidden="true"
        >
          <IconCheck style={iconSizeStyle(20)} stroke={2.1} />
        </div>
        <Text as="h2" size="H4" className={css.Heading}>
          {t('mindroomUi.threads.compactRoomEmptyState.allCaughtUp')}
        </Text>
        <div className={css.SummaryRow}>
          {model.resolvedCount > 0 && (
            <>
              <Text as="span" size="T300" priority="400">
                {t('mindroomUi.threads.compactRoomEmptyState.resolvedCount', {
                  count: model.resolvedCount,
                })}
              </Text>
              <span className={css.Separator} aria-hidden="true">
                ·
              </span>
            </>
          )}
          {model.snoozedCount > 0 && (
            <>
              <button
                type="button"
                className={css.InlineLink}
                onClick={(event) => activateWithFocusRestore(event, onShowSnoozed)}
              >
                {t('mindroomUi.threads.compactRoomEmptyState.snoozedCount', {
                  count: model.snoozedCount,
                })}
              </button>
              <span className={css.Separator} aria-hidden="true">
                ·
              </span>
            </>
          )}
          {model.ignoredCount > 0 && onShowIgnored && (
            <>
              <button
                type="button"
                className={css.InlineLink}
                onClick={(event) => activateWithFocusRestore(event, onShowIgnored)}
              >
                {t('compactRoom.ignoredCount', { count: model.ignoredCount })}
              </button>
              {showAll && (
                <span className={css.Separator} aria-hidden="true">
                  ·
                </span>
              )}
            </>
          )}
          {showAll && (
            <button
              type="button"
              className={css.InlineLink}
              onClick={(event) => activateWithFocusRestore(event, onShowAll)}
            >
              {t('mindroomUi.threads.compactRoomEmptyState.showAll')}
            </button>
          )}
        </div>
        {model.resolvedCount > 0 && model.recentlyResolved.length > 0 && (
          <section className={css.PeekSection} aria-labelledby={recentlyResolvedHeadingId}>
            <div className={css.PeekHeader}>
              <Text
                id={recentlyResolvedHeadingId}
                as="h3"
                size="L400"
                priority="400"
                className={css.PeekLabel}
              >
                {t('mindroomUi.threads.compactRoomEmptyState.recentlyResolved')}
              </Text>
            </div>
            <ul className={css.PeekList}>
              {model.recentlyResolved.map((record) => (
                <RecentlyResolvedRow
                  key={record.threadRootId}
                  room={room}
                  record={record}
                  resolvedDisplayTs={getRecentlyResolvedTs(record, tagSnapshots)}
                  canToggle={canToggle}
                  updating={updatingThreadRootIds.has(record.threadRootId)}
                  onThreadClick={onThreadClick}
                  onSetResolved={onSetResolved}
                  onRestoreFocus={onRestoreFocus}
                />
              ))}
            </ul>
          </section>
        )}
        {canCompose && (
          <div className={css.WhisperRow}>
            <IconArrowDown
              style={iconSizeStyle(14)}
              stroke={1.8}
              className={css.WhisperIcon}
              aria-hidden="true"
            />
            <Text as="span" size="T200" priority="400">
              {t('mindroomUi.threads.compactRoomEmptyState.startNewThreadBelow')}
            </Text>
          </div>
        )}
      </div>
    );
  }

  const subtitle =
    model.openCount > 0 && isForMeOnlyOpenFilter(filterState)
      ? t('mindroomUi.threads.compactRoomEmptyState.hiddenByForMe', { count: model.openCount })
      : model.openCount > 0 &&
          filterState.resolved !== 'include' &&
          filterState.snoozed !== 'include'
        ? t('mindroomUi.threads.compactRoomEmptyState.hiddenByFilters', {
            count: model.openCount,
          })
        : t('mindroomUi.threads.compactRoomEmptyState.adjustOrResetFilters');

  return (
    <div key="filtered" className={css.Root} data-compact-room-empty-state="filtered">
      <div className={css.IconRing} data-empty-state-ring="neutral" aria-hidden="true">
        <IconFilter style={iconSizeStyle(19)} stroke={1.8} />
      </div>
      <Text as="h2" size="H4" className={css.Heading}>
        {t('mindroomUi.threads.compactRoomEmptyState.noMatchHeading')}
      </Text>
      <Text as="p" size="T300" priority="400" className={css.Subtitle}>
        {subtitle}
      </Text>
      <div className={css.Actions}>
        {filterState.forMe && onToggleForMe ? (
          <>
            <Button
              type="button"
              size="300"
              radii="300"
              variant="Primary"
              fill="Soft"
              outlined
              onClick={(event) => activateWithFocusRestore(event, onToggleForMe)}
            >
              <Text as="span" size="B300">
                {t('mindroomUi.threads.compactRoomEmptyState.turnOffForMe')}
              </Text>
            </Button>
            <Button
              type="button"
              size="300"
              radii="300"
              variant="Secondary"
              fill="None"
              outlined
              className={css.SecondaryActionButton}
              onClick={(event) => activateWithFocusRestore(event, onReset)}
            >
              <Text as="span" size="B300">
                {t('mindroomUi.threads.compactRoomEmptyState.resetAll')}
              </Text>
            </Button>
          </>
        ) : (
          <Button
            type="button"
            size="300"
            radii="300"
            variant="Primary"
            fill="Soft"
            outlined
            onClick={(event) => activateWithFocusRestore(event, onReset)}
          >
            <Text as="span" size="B300">
              {t('mindroomUi.threads.compactRoomEmptyState.resetFilters')}
            </Text>
          </Button>
        )}
      </div>
    </div>
  );
}
