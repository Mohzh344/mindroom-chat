import type { TFunction } from 'i18next';
import { formatWorkDuration } from '../../lib/time';
import {
  isLiveWorkflowRunStatus,
  type WorkflowNodeStatus,
  type WorkflowRunCounts,
  type WorkflowRunStatus,
  type WorkflowRunUsage,
  type WorkflowWaitingOn,
} from '../../matrix/protocol/workflowFrame';
import { formatCostUsd } from '../agent-run/aiRunDisplay';
import type { WorkflowRunView } from '../live/workflowRunStore';

const STATUS_KEYS = {
  starting: 'mindroomUi.workflowRun.status.starting',
  running: 'mindroomUi.workflowRun.status.running',
  waiting: 'mindroomUi.workflowRun.status.waiting',
  completed: 'mindroomUi.workflowRun.status.completed',
  failed: 'mindroomUi.workflowRun.status.failed',
  cancelled: 'mindroomUi.workflowRun.status.cancelled',
  interrupted: 'mindroomUi.workflowRun.status.interrupted',
} as const satisfies Record<WorkflowRunStatus, string>;

export const workflowRunStatusLabel = (status: WorkflowRunStatus, t: TFunction): string =>
  t(STATUS_KEYS[status]);

const WAITING_ON_KEYS = {
  user: 'mindroomUi.workflowRun.node.waitingOn.user',
  approval: 'mindroomUi.workflowRun.node.waitingOn.approval',
  peer: 'mindroomUi.workflowRun.node.waitingOn.peer',
  secret: 'mindroomUi.backgroundJobs.waitingSecret',
  desktop: 'mindroomUi.backgroundJobs.waitingDesktop',
} as const satisfies Record<WorkflowWaitingOn, string>;

export const WORKER_WAIT_KEYS = {
  sandbox: 'mindroomUi.workflowRun.node.sandboxStartup',
  worker: 'mindroomUi.workflowRun.node.workerWait',
} as const;

export const workflowNodeStatusLabel = (
  status: WorkflowNodeStatus,
  t: TFunction,
  waitingOn?: WorkflowWaitingOn | null
): string =>
  status === 'waiting' && waitingOn
    ? t(WAITING_ON_KEYS[waitingOn])
    : status === 'queued'
      ? t('mindroomUi.workflowRun.node.queued')
      : status === 'indeterminate'
        ? t('mindroomUi.workflowRun.node.mayHaveRun')
        : t(STATUS_KEYS[status]);

export const workflowRunHeading = (
  meta: { title: string | null; name?: string | null },
  t: TFunction
): string => meta.title || meta.name || t('mindroomUi.workflowRun.title');

export const workflowRunLiveStatus = (
  view: Pick<WorkflowRunView, 'status' | 'statusText' | 'graph'>
): string | undefined => {
  if (!isLiveWorkflowRunStatus(view.status)) return undefined;
  if (view.statusText) return view.statusText;

  const log = view.graph?.log;
  if (log) {
    for (let i = log.length - 1; i >= 0; i -= 1) {
      const line = log[i]?.trim();
      if (line) return line;
    }
  }
  return undefined;
};

export const workflowRunCountsLine = (
  { counts, status }: { counts: WorkflowRunCounts; status: WorkflowRunStatus },
  t: TFunction
): string =>
  isLiveWorkflowRunStatus(status)
    ? t('mindroomUi.workflowRun.counts', {
        count: counts.completed,
        running: counts.running,
        waiting: counts.waiting,
      })
    : t('mindroomUi.workflowRun.stepsDone', { count: counts.completed });

export const workflowRunCostLine = (
  usage: WorkflowRunUsage,
  t: TFunction,
  language = 'en'
): string | undefined => {
  if (usage.costUsd === undefined) return undefined;
  const spent = formatCostUsd(usage.costUsd, language);
  if (usage.costUnknown) return t('mindroomUi.workflowRun.costAtLeast', { spent });
  if (usage.projectedCostUsd !== undefined && usage.projectedCostUsd > usage.costUsd + 1e-6) {
    return t('mindroomUi.workflowRun.cost', {
      spent,
      projected: formatCostUsd(usage.projectedCostUsd, language),
    });
  }
  return usage.costUsd > 0 || usage.inputTokens + usage.outputTokens > 0 ? spent : undefined;
};

export const workflowElapsedMs = (
  startedAt: number | null,
  endedAt: number | null,
  liveNow: number | null = null
): number | undefined => {
  if (startedAt === null) return undefined;
  if (liveNow !== null && liveNow > 0) return Math.max(0, liveNow - startedAt * 1000);
  return endedAt === null ? undefined : Math.max(0, (endedAt - startedAt) * 1000);
};

export const formatWorkflowElapsed = (
  startedAt: number | null,
  endedAt: number | null,
  liveNow: number | null,
  language: string
): string | undefined => {
  const elapsed = workflowElapsedMs(startedAt, endedAt, liveNow);
  return elapsed === undefined ? undefined : formatWorkDuration(elapsed, language);
};
