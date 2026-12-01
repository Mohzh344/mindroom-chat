import type { Room } from 'matrix-js-sdk';
import { Icon, Icons, Spinner, Text } from 'folds';
import { IconPlayerStopFilled } from '@tabler/icons-react';
import classNames from 'classnames';
import React, {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from 'jotai';
import { isConfirmedMatrixEventId } from '../event-store/threads/threadRouteUtils';
import { usePaneCollapsed } from '../lib/hooks/usePaneCollapsed';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { openSubagentsPanel } from '../navigation/subagentsPanel';
import { useRoomNavigate } from '../navigation/useRoomNavigate';
import { openWorkflowRunPanel } from '../navigation/workflowPanel';
import { settingsAtom } from '../preferences/settings';
import { useSettingValue } from '../preferences/useSettingValue';
import { glassDenseOverBackdrop } from '../ui/styles/Glass.css';
import * as css from './BackgroundJobsBar.css';
import { jobsInView } from '../matrix/protocol/backgroundJobsContract';
import { type BackgroundJobsBarItem, presentBackgroundJobs } from './backgroundJobsPresentation';
import {
  BackgroundJobGroupHeading,
  BackgroundJobRow,
  BackgroundJobsTitle,
} from './BackgroundJobRow';
import { VisuallyHidden } from './InlineTyping.css';
import { InlineTyping } from './InlineTyping';
import {
  type BackgroundJobCancelRequest,
  stopBackgroundJobs,
} from '../matrix/send/cancelBackgroundJob';
import { keepCancelsOf, useSentCancels } from '../matrix/state/sentCancels';
import { useRoomBackgroundJobs } from '../matrix/hooks/useRoomBackgroundJobs';
import { useJobsHeldBetweenCalls } from './useJobsHeldBetweenCalls';
import { useJobLookups } from './useJobLookups';
import { JobApprovalDialog, useJobApprovalReview } from './JobApprovalDialog';

type BackgroundJobsBarProps = {
  room: Room;
  threadId: string | null;
  // Whether the viewer may send the cancel event here; without it the jobs show without controls.
  canCancel: boolean;
  // A read-only view (such as a fork draft) has no wait actions.
  readOnly?: boolean;
  // Restores focus to the conversation when a closed approval dialog's trigger and bar are gone.
  focusConversation?: () => void;
  typingNames?: readonly string[];
};

// The last failed cancel of a job, with the view it was sent from, where it shows.
type Failure = { view: string | null; text: string };

// A mouse resting on the title lists the jobs while it stays in the bar; pressing the title keeps them listed.
type OpenMode = 'hover' | 'pinned';

/**
 * The view's background jobs above the composer, on one line: one job as its row, with Open and
 * Stop, or several with Stop all. Their title lists each job with its own Stop on hover or when
 * pressed, one job too.
 */
export function BackgroundJobsBar(props: BackgroundJobsBarProps) {
  if (usePaneCollapsed()) return null;
  return <BackgroundJobsBarActive {...props} />;
}

function BackgroundJobsBarActive({
  room,
  threadId,
  canCancel,
  readOnly = false,
  focusConversation,
  typingNames,
}: BackgroundJobsBarProps) {
  const { t } = useTranslation();
  const details = useSettingValue(settingsAtom, 'showUsageDetails');
  const mx = useMatrixClient();
  const { navigateRoomThread } = useRoomNavigate();
  const store = useStore();
  const { jobs: roomJobs, total: roomTotal } = useRoomBackgroundJobs(room);
  const sent = useSentCancels(room.roomId);
  const viewJobs = useMemo(() => jobsInView(roomJobs, threadId), [roomJobs, threadId]);
  const jobs = useJobsHeldBetweenCalls(viewJobs, threadId, (jobId) => sent.has(jobId), room);
  const [failures, setFailures] = useState<ReadonlyMap<string, Failure>>(new Map());
  const bar = useRef<HTMLDivElement>(null);
  // The title that lists the jobs: several jobs' title line, or the folded bar's one job.
  const toggle = useRef<HTMLButtonElement>(null);
  const several = jobs.length > 1;
  // Focus was in the bar and did not move elsewhere, also when its focused control unmounted.
  const focused = useRef(false);
  // One job's title changes place as it lists and folds; focus follows it there.
  const toggled = useRef(false);
  // A job that ends, or one job turning into several, takes its focused control away; focus stays in the bar.
  // A bar that went away with its last job forgets it had focus, so a later job does not take it.
  useLayoutEffect(() => {
    if (!bar.current) {
      focused.current = false;
      return;
    }
    const active = document.activeElement;
    const lost = !active || active === document.body;
    if (toggled.current && toggle.current && (lost || bar.current === active)) {
      toggle.current.focus();
    } else if (focused.current && lost) bar.current.focus();
    toggled.current = false;
  });

  const [open, setOpen] = useState<OpenMode>();
  const expanded = !!open;
  // Only rows on show follow the jobs' calls (a tool job's in its reply, a sub-agent's current one):
  // the listed ones, or the folded bar's one job, and only with the usage details, as only they show
  // a call.
  const lookups = useJobLookups(room, jobs, details && (expanded || !several));
  // When the bar first showed each job ended, so a held job's time stays as its rows fold and open.
  const ended = useRef(new Map<string, number>()).current;
  const endedAt = ({ finished, run, workflowRun, jobId }: BackgroundJobsBarItem) => {
    if (finished && !ended.has(jobId))
      ended.set(
        jobId,
        (workflowRun?.meta.endedAt ?? run?.meta.endedAt ?? Date.now() / 1000) * 1000
      );
    return finished ? ended.get(jobId) : undefined;
  };
  const anchor = useRef<HTMLDivElement>(null);
  // While listed, the bar keeps its one-line place in the footer and grows over the timeline,
  // so the timeline, which pads itself for the footer, does not move under the pointer.
  const [anchorHeight, setAnchorHeight] = useState<number>();
  const listId = useId();
  const hoverTimer = useRef<number>(undefined);
  const show = (mode: OpenMode) => {
    window.clearTimeout(hoverTimer.current);
    toggled.current = document.activeElement === toggle.current;
    // Fractional, so the footer keeps its exact height while the jobs are listed.
    if (!open) setAnchorHeight(anchor.current?.getBoundingClientRect().height);
    setOpen(mode);
  };
  const hide = useCallback(() => {
    window.clearTimeout(hoverTimer.current);
    toggled.current = document.activeElement === toggle.current;
    setOpen(undefined);
  }, []);
  // Several jobs becoming one fold to that job's row, which shows what the list did.
  const wasSeveral = useRef(several);
  useEffect(() => {
    if (wasSeveral.current && !several) hide();
    wasSeveral.current = several;
  }, [several, hide]);
  // A list whose last job left closes, so the next job to come shows folded.
  const none = jobs.length === 0;
  useEffect(() => {
    if (none) hide();
  }, [none, hide]);
  useEffect(() => () => window.clearTimeout(hoverTimer.current), []);
  useEffect(() => {
    if (!expanded) return undefined;
    // Escape elsewhere closes the list and goes on to the room (to the composer, marking it read).
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) hide();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!bar.current?.contains(event.target as Node)) hide();
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [expanded, hide]);

  useEffect(() => {
    keepCancelsOf(room.roomId, new Set(roomJobs.map((job) => job.jobId)));
  }, [room.roomId, roomJobs]);

  const cancel = useCallback(
    async (request: BackgroundJobCancelRequest, jobIds: string[], failure: string) => {
      const view = threadId;
      setFailures(
        (previous) => new Map([...previous].filter(([jobId]) => !jobIds.includes(jobId)))
      );
      if (await stopBackgroundJobs(mx, room, view, request, jobIds)) return;
      setFailures(
        (previous) =>
          new Map([
            ...previous,
            ...jobIds.map((jobId): [string, Failure] => [jobId, { view, text: failure }]),
          ])
      );
    },
    [mx, room, threadId]
  );

  // The agents count their live jobs per room, so only the main timeline knows of jobs they do not list.
  const total = threadId === null ? Math.max(roomTotal, jobs.length) : jobs.length;
  const model = presentBackgroundJobs(jobs, (jobId) => sent.has(jobId), t, total, lookups, details);
  const { dialog: reviewDialog, reviewApproval } = useJobApprovalReview({
    room,
    threadId,
    readOnly,
    expanded,
    hide,
    toggle,
    bar,
    focusConversation,
  });
  const dialog = reviewDialog && (
    <JobApprovalDialog key={reviewDialog.key} {...reviewDialog.props} />
  );
  if (!model) {
    // Keep the dialog at Fragment index 1 so it stays mounted when the bar unmounts.
    return dialog ? (
      <>
        {null}
        {dialog}
      </>
    ) : null;
  }
  const stoppable = model.items.filter((item) => !item.stopping && !item.finished);
  // A failure shows in its own view while its job is listed and no cancel reached it, here or elsewhere.
  const shownFailures = [
    ...new Set(
      stoppable.flatMap((item) => {
        const failed = failures.get(item.jobId);
        return failed && failed.view === threadId ? [failed.text] : [];
      })
    ),
  ];
  // A pressed Stop turns into "Stopping…", so keyboard focus moves to the next Stop, or to the bar.
  const focusNextCancel = (pressed: HTMLElement) => {
    const others = [
      ...(bar.current?.querySelectorAll<HTMLElement>('[data-cancel-job]') ?? []),
    ].filter((control) => control !== pressed);
    const after = others.find(
      (control) => pressed.compareDocumentPosition(control) & Node.DOCUMENT_POSITION_FOLLOWING
    );
    (after ?? others.at(-1) ?? bar.current)?.focus();
  };
  const stopJob = (item: BackgroundJobsBarItem, pressed: HTMLElement) => {
    focusNextCancel(pressed);
    // A tool job named in words is quoted, as a phrase within the sentence.
    const failure =
      item.plainName !== undefined
        ? t('mindroomUi.backgroundJobs.stopStepFailed', { step: item.plainName })
        : t('mindroomUi.backgroundJobs.stopFailed', { tool: item.name });
    void cancel({ jobId: item.jobId }, [item.jobId], failure);
  };
  const stopAllLabel = t('mindroomUi.backgroundJobs.stopAll');
  const stopAll = () => {
    bar.current?.focus();
    void cancel(
      { all: true },
      model.items.map((item) => item.jobId),
      t('mindroomUi.backgroundJobs.stopAllFailed')
    );
  };
  // Stop and Stop all are buttons on the bar's own material, red under the pointer: Stop all and
  // a single job's Stop say so beside their icon, where the bar has room. A stopping job shows a
  // spinner in its Stop's place; a finished job has none.
  const stop = (item: BackgroundJobsBarItem, labelled = false) => {
    if (item.finished) return null;
    if (item.stopping) {
      return (
        <span className={css.Stopping} title={t('mindroomUi.backgroundJobs.stopping')}>
          <Spinner size="100" variant="Secondary" aria-hidden />
          <span className={VisuallyHidden}>{t('mindroomUi.backgroundJobs.stopping')}</span>
        </span>
      );
    }
    if (!canCancel) return null;
    // A task runs on apart from the reply, whose own Stop stops only the reply. It names the job as
    // its row does.
    const label = t('mindroomUi.backgroundJobs.stopTaskFor', {
      tool: item.plainName ?? item.name,
    });
    return (
      <button
        key={item.jobId}
        type="button"
        className={labelled ? css.StopAll : css.StopButton}
        aria-label={label}
        title={label}
        data-cancel-job
        onClick={(event) => stopJob(item, event.currentTarget)}
      >
        <IconPlayerStopFilled size={16} aria-hidden />
        {labelled && (
          <span className={css.StopLabel}>{t('mindroomUi.backgroundJobs.stopTask')}</span>
        )}
      </button>
    );
  };
  const [single] = model.items;
  // A workflow job opens the Workflow graph panel; a sub-agent job opens the Sub-agents panel.
  const openRun = (item: BackgroundJobsBarItem) => {
    if (item.workflow !== undefined) {
      const runId = item.workflowRun?.run || item.workflow;
      return runId
        ? () => openWorkflowRunPanel(store, room.roomId, runId, item.threadId)
        : undefined;
    }
    const run = item.run?.run;
    return run && (() => openSubagentsPanel(store, room.roomId, item.threadId, run));
  };
  const openSecretThread = (item: BackgroundJobsBarItem) => {
    const target = item.threadId;
    if (
      item.waitingOn !== 'secret' ||
      item.stopping ||
      item.finished ||
      readOnly ||
      target === threadId ||
      !isConfirmedMatrixEventId(target)
    )
      return undefined;
    return () => {
      navigateRoomThread(room.roomId, target);
      hide();
    };
  };
  // Folded, one job is its own row on the title line, which lists it as several jobs' title does.
  const folded = !several && !expanded ? single : undefined;
  const inlineTyping = typingNames?.length ? <InlineTyping names={typingNames} /> : null;
  const toggleProps = {
    'aria-expanded': expanded,
    'aria-controls': expanded ? listId : undefined,
    onPointerEnter: (event: React.PointerEvent) => {
      if (event.pointerType !== 'mouse' || open) return;
      // Only a mouse resting on the title lists the jobs, so a pointer on its way to
      // the composer or the bars above does not open Stops under itself.
      hoverTimer.current = window.setTimeout(() => show('hover'), 150);
    },
    onPointerLeave: () => window.clearTimeout(hoverTimer.current),
    onClick: () => (open === 'pinned' ? hide() : show('pinned')),
  };
  return (
    <>
      <div
        ref={anchor}
        className={classNames(css.Anchor, expanded && css.Listed)}
        style={expanded ? { height: anchorHeight } : undefined}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || !expanded) return;
          // In the bar, Escape closes the list as a menu does, back on its title, and goes no further.
          event.stopPropagation();
          toggle.current?.focus();
          hide();
        }}
      >
        <div
          ref={bar}
          tabIndex={-1}
          // Listed jobs hold irreversible actions over the timeline; the thread behind them must not compete.
          className={classNames(
            css.Bar,
            expanded && glassDenseOverBackdrop,
            // A row's Thread button needs its slot in every row, so the buttons line up.
            model.items.some((item) => item.threadId !== null && item.threadId !== threadId) &&
              css.WithThreads,
            // Without the usage details, the rows have no number columns.
            !details && css.Quiet
          )}
          role="region"
          aria-label={model.title}
          data-jobs-bar=""
          onPointerLeave={(event: React.PointerEvent) => {
            if (event.pointerType !== 'mouse') return;
            window.clearTimeout(hoverTimer.current);
            if (open === 'hover') hide();
          }}
          onFocus={() => {
            focused.current = true;
          }}
          onBlur={(event) => {
            const { currentTarget, relatedTarget, target } = event;
            if (relatedTarget) {
              if (!currentTarget.contains(relatedTarget)) {
                focused.current = false;
                hide();
              }
              return;
            }
            // Without a new target, focus left for the page or another window, unless its control unmounted.
            queueMicrotask(() => {
              if (target.isConnected) focused.current = false;
            });
          }}
        >
          <span role="status" className={VisuallyHidden}>
            {several ? model.heading : model.title}
          </span>
          {folded ? (
            <BackgroundJobRow
              room={room}
              item={folded}
              viewThreadId={threadId}
              endedAt={endedAt(folded)}
              onOpen={openRun(folded) || undefined}
              onReviewApproval={reviewApproval(folded)}
              onOpenSecretThread={openSecretThread(folded)}
              stop={stop(folded)}
              folded={{ ref: toggle, props: toggleProps, inlineTyping }}
            />
          ) : (
            <small className={css.Status}>
              {inlineTyping}
              <button ref={toggle} type="button" className={css.Toggle} {...toggleProps}>
                <BackgroundJobsTitle
                  room={room}
                  model={model}
                  compactCount={inlineTyping ? (several ? total : jobs.length) : undefined}
                />
                <span className={css.Chevron}>
                  <Icon src={Icons.ChevronTop} size="100" aria-hidden />
                </span>
              </button>
            </small>
          )}
          {expanded && (
            // Shown above the title, so the title and Stop all stay under the pointer, but read and
            // reached right after the title, before Stop all. Focus in the list keeps it listed.
            // Sub-agents and tools are lists of their own, headed when both show.
            <div id={listId} className={css.Jobs} onFocus={() => setOpen('pinned')}>
              {model.groups.map((group) => {
                const headingId = model.groups.length > 1 ? `${listId}-${group.kind}` : undefined;
                return (
                  <React.Fragment key={group.kind}>
                    <BackgroundJobGroupHeading group={group} id={headingId} details={details} />
                    {/* Lists without bullets keep their role in WebKit only when it is stated. */}
                    {/* eslint-disable-next-line jsx-a11y/no-redundant-roles */}
                    <ul role="list" className={css.JobList} aria-labelledby={headingId}>
                      {group.items.map((item) => (
                        <BackgroundJobRow
                          key={item.jobId}
                          room={room}
                          item={item}
                          viewThreadId={threadId}
                          endedAt={endedAt(item)}
                          onOpen={openRun(item) || undefined}
                          onReviewApproval={reviewApproval(item)}
                          onOpenSecretThread={openSecretThread(item)}
                          // One job's Stop is the labelled one under the list, unless it is stopping.
                          stop={several || item.stopping ? stop(item) : null}
                        />
                      ))}
                    </ul>
                  </React.Fragment>
                );
              })}
            </div>
          )}
          {!folded && (
            <div className={css.Action}>
              {several
                ? canCancel &&
                  stoppable.length > 0 && (
                    // Its own button, so a focused Stop never turns into Stop all when a job arrives.
                    <button
                      key="all"
                      type="button"
                      className={css.StopAll}
                      aria-label={stopAllLabel}
                      onClick={stopAll}
                    >
                      <IconPlayerStopFilled size={16} aria-hidden />
                      <span>{stopAllLabel}</span>
                    </button>
                  )
                : !single!.stopping && stop(single!, true)}
            </div>
          )}
          {shownFailures.length > 0 && (
            <Text as="small" size="T200" role="alert" className={css.Alert}>
              {shownFailures.join(' ')}
            </Text>
          )}
        </div>
      </div>
      {dialog}
    </>
  );
}
