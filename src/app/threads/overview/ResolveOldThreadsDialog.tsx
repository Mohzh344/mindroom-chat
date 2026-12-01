import { useId, useMemo, useRef, useState } from 'react';
import { useStore } from 'jotai';
import classNames from 'classnames';
import { Box, Button, Checkbox, Icon, Icons, Text, type IconSrc } from 'folds';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import {
  DEFAULT_STALE_THREAD_DAYS,
  STALE_THREAD_CUTOFF_OPTIONS,
  type classifyStaleThreads,
  type StaleThreadCutoffDays,
  type StaleThreadSkipReason,
} from '../../event-store/threads/staleThreads';
import { markOverlayDismissed } from '../../lib/overlayFocus';
import { formatRelativeTime } from '../../lib/time';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { SheetScrollArea } from '../../ui/DialogChrome';
import { SheetFooter } from '../../ui/DialogChrome.css';
import { Modal500 } from '../../ui/Modal500';
import { resolveThreadsBatch } from '../tags/useMutateThreadTags';
import { getCompactThreadTitleText } from './compactThreadCardUtils';
import { getCompactThreadMessageCountLabel } from './compactThreadCardViewModel';
import * as css from './ResolveOldThreadsDialog.css';
import { StaleDialogHeader } from './StaleDialogHeader';

const REASON_ICONS: Record<StaleThreadSkipReason, IconSrc> = {
  pinned: Icons.Pin,
  snoozed: Icons.Clock,
  trigger: Icons.BellRing,
  scheduled: Icons.RecentClock,
  active: Icons.Play,
  waiting: Icons.Message,
  unread: Icons.ThreadUnread,
};

type Props = {
  room: Room;
  classifyForDays: (days: StaleThreadCutoffDays) => ReturnType<typeof classifyStaleThreads>;
  now: number;
  refreshNow: () => void;
  opener: HTMLElement;
  canSubmit: boolean;
  onClose: () => void;
};

export default function ResolveOldThreadsDialog({
  room,
  classifyForDays,
  now,
  refreshNow,
  opener,
  canSubmit,
  onClose,
}: Props) {
  const { t, i18n } = useTranslation();
  const language = i18n.language;
  const mx = useMatrixClient();
  const store = useStore();
  const [days, setDays] = useState<StaleThreadCutoffDays>(DEFAULT_STALE_THREAD_DAYS);
  const [initialIds] = useState<ReadonlySet<string>>(() => {
    const widestCutoff = Math.min(...STALE_THREAD_CUTOFF_OPTIONS) as StaleThreadCutoffDays;
    return new Set(classifyForDays(widestCutoff).eligibleIds);
  });
  const [choices, setChoices] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const [submitting, setSubmitting] = useState(false);
  const [failureCount, setFailureCount] = useState(0);
  const inFlight = useRef(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const rowPrefix = useId();
  const { eligible, eligibleIds, skipped, skippedCounts } = useMemo(
    () => classifyForDays(days),
    [classifyForDays, days]
  );
  const isSelected = (id: string) => choices.get(id) ?? initialIds.has(id);
  const selectedIds = [...eligibleIds].filter(isSelected);
  const setEligibleChoices = (selected: boolean) =>
    setChoices((current) => {
      const next = new Map(current);
      for (const id of eligibleIds) next.set(id, selected);
      return next;
    });
  const requestClose = () => {
    if (inFlight.current) return;
    markOverlayDismissed(closeRef.current);
    onClose();
  };
  const reasonLabel = (reason: StaleThreadSkipReason) => t(`staleThreads.reasons.${reason}`);
  const number = new Intl.NumberFormat(language);
  const breakdown = (Object.keys(skippedCounts) as StaleThreadSkipReason[])
    .filter((reason) => skippedCounts[reason] > 0)
    .map((reason) => `${number.format(skippedCounts[reason])} ${reasonLabel(reason)}`)
    .join(' · ');

  const submit = async () => {
    if (!canSubmit || inFlight.current) return;
    // Signal updates are coalesced for the list. Read the SDK again before writing.
    const live = classifyForDays(days);
    const targetIds = selectedIds.filter((id) => live.eligibleIds.has(id));
    if (!targetIds.length) return;
    inFlight.current = true;
    setSubmitting(true);
    setFailureCount(0);
    let failedCount = targetIds.length;
    try {
      const { failedIds } = await resolveThreadsBatch(mx, room, targetIds, store);
      failedCount = failedIds.length;
    } catch {
      // An unexpected batch error can be retried from the dialog too.
    } finally {
      inFlight.current = false;
      setSubmitting(false);
      setFailureCount(failedCount);
    }
    if (failedCount === 0) requestClose();
  };

  return (
    <Modal500
      narrow
      fitContent
      fillPhoneScreen
      opener={opener}
      requestClose={requestClose}
      closeDisabled={submitting}
    >
      <StaleDialogHeader ref={closeRef} onClick={requestClose} disabled={submitting} />
      <SheetScrollArea tabIndex={0}>
        <div className={css.Content}>
          <div role="group" aria-label={t('staleThreads.cutoffLabel')} className={css.Cutoff}>
            {STALE_THREAD_CUTOFF_OPTIONS.map((count) => (
              <button
                key={count}
                type="button"
                className={css.CutoffOption}
                aria-pressed={days === count}
                disabled={submitting}
                onClick={() => {
                  if (count === days) return;
                  refreshNow();
                  setDays(count);
                }}
              >
                {t('staleThreads.cutoffDays', { count })}
              </button>
            ))}
          </div>
          <div className={css.Info}>
            <Icon size="100" src={Icons.Info} className={css.InfoIcon} aria-hidden="true" />
            <Text size="T200">{t('staleThreads.reassurance')}</Text>
          </div>
          {failureCount > 0 && (
            <div className={css.Error}>
              <Icon size="100" src={Icons.Warning} className={css.CalloutIcon} aria-hidden="true" />
              <Text size="T200" role="alert">
                {t('staleThreads.partialFailure', { count: failureCount })}
              </Text>
            </div>
          )}
          <div className={css.Selection}>
            <Text size="T200" priority="400" role="status" className={css.SelectedCount}>
              {t('staleThreads.selectedCount', {
                selected: selectedIds.length,
                total: eligible.length,
              })}
            </Text>
            <div className={css.SelectionActions}>
              <Button
                size="300"
                radii="300"
                variant="Primary"
                fill="None"
                type="button"
                className={css.SelectionButton}
                disabled={submitting || !eligible.length}
                onClick={() => setEligibleChoices(true)}
              >
                <Text as="span" size="T200">
                  {t('staleThreads.selectAll')}
                </Text>
              </Button>
              <Button
                size="300"
                radii="300"
                variant="Primary"
                fill="None"
                type="button"
                className={css.SelectionButton}
                disabled={submitting || !eligible.length}
                onClick={() => setEligibleChoices(false)}
              >
                <Text as="span" size="T200">
                  {t('staleThreads.none')}
                </Text>
              </Button>
            </div>
          </div>
          <div className={css.Card}>
            {eligible.length === 0 && (
              <Text size="T200" className={css.Empty}>
                {t('staleThreads.empty')}
              </Text>
            )}
            {eligible.map(({ record, lastActivityTs }) => {
              const id = record.threadRootId;
              const titleId = `${rowPrefix}-${id}-title`;
              const metaId = `${rowPrefix}-${id}-meta`;
              const checkboxId = `${rowPrefix}-${id}-checkbox`;
              const checked = isSelected(id);
              return (
                <label
                  key={id}
                  htmlFor={checkboxId}
                  className={classNames(css.Row, submitting && css.RowDisabled)}
                >
                  <Checkbox
                    id={checkboxId}
                    variant="Primary"
                    size="200"
                    aria-labelledby={titleId}
                    aria-describedby={metaId}
                    checked={checked}
                    disabled={submitting}
                    // folds leaves onChange out of its Checkbox type; the click toggles the choice.
                    readOnly
                    onClick={() =>
                      setChoices((current) =>
                        new Map(current).set(id, !(current.get(id) ?? initialIds.has(id)))
                      )
                    }
                  />
                  <span className={css.Thread}>
                    <Text as="span" size="T300" id={titleId} className={css.ThreadTitle}>
                      <bdi>{getCompactThreadTitleText(room, record.presentation, t)}</bdi>
                    </Text>
                    <Text
                      as="span"
                      size="T200"
                      priority="400"
                      id={metaId}
                      className={css.ThreadMeta}
                    >
                      {formatRelativeTime(lastActivityTs, language, 'short', now)} ·{' '}
                      {getCompactThreadMessageCountLabel(
                        record.presentation.messageCount,
                        t,
                        language
                      )}
                    </Text>
                  </span>
                </label>
              );
            })}
          </div>
          {skipped.length > 0 && (
            <details className={css.Skipped}>
              <summary className={css.Summary}>
                <Icon
                  size="100"
                  src={Icons.ChevronRight}
                  className={css.Chevron}
                  aria-hidden="true"
                />
                <Text as="span" size="T200" className={css.SummaryTitle}>
                  {t('staleThreads.skippedSummary', { count: skipped.length })}
                </Text>
                <Text as="span" size="T200" priority="400" className={css.Breakdown}>
                  {breakdown}
                </Text>
              </summary>
              {skipped.map(({ record, reason }) => (
                <div key={record.threadRootId} className={css.SkippedRow}>
                  <Text size="T200" priority="400" className={css.SkippedTitle}>
                    <bdi>{getCompactThreadTitleText(room, record.presentation, t)}</bdi>
                  </Text>
                  <span className={css.Badge}>
                    <Icon size="50" src={REASON_ICONS[reason]} aria-hidden="true" />
                    <Text as="span" size="T200" className={css.BadgeLabel}>
                      {reasonLabel(reason)}
                    </Text>
                  </span>
                </div>
              ))}
            </details>
          )}
        </div>
      </SheetScrollArea>
      <Box className={SheetFooter} gap="200" justifyContent="End" wrap="Wrap">
        <Button
          size="400"
          type="button"
          variant="Secondary"
          fill="Soft"
          disabled={submitting}
          onClick={requestClose}
        >
          <Text as="span" size="B400">
            {t('threadActions.cancel')}
          </Text>
        </Button>
        <Button
          size="400"
          type="button"
          variant="Primary"
          disabled={!canSubmit || selectedIds.length === 0 || submitting}
          onClick={() => {
            void submit();
          }}
        >
          <Text as="span" size="B400">
            {submitting
              ? t('staleThreads.resolving')
              : t('staleThreads.resolve', { count: selectedIds.length })}
          </Text>
        </Button>
      </Box>
    </Modal500>
  );
}
