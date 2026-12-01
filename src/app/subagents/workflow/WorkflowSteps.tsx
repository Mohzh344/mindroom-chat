import { memo, useState } from 'react';
import type { TFunction } from 'i18next';
import { Button, Text } from 'folds';
import { localDigits } from '../../lib/localDigits';
import type { WorkflowRunGroup, WorkflowRunNode } from '../../matrix/protocol/workflowFrame';
import {
  formatWorkflowElapsed,
  workflowNodeStatusLabel,
} from '../../messages/workflow-run/workflowRunLabels';
import * as cardCss from '../../messages/workflow-run/WorkflowRunCard.css';
import { ownDirectionLine } from '../../ui/directional';
import {
  foldGroupItems,
  isLiveWorkflowNodeStatus,
  sessionBadgeLabel,
  shortNodeError,
  type WorkflowGraphItem,
  type WorkflowSessionInfo,
} from './workflowGraphModel';
import { SessionBadge } from './WorkflowGraphChrome';
import { isParallelGroup } from './workflowGraphHelpers';
import * as css from './workflowPanel.css';

const GROUP_KIND_KEYS = new Map([
  ['foreach', 'mindroomUi.workflowRun.group.foreach'],
  ['parallel', 'mindroomUi.workflowRun.group.parallel'],
  ['run', 'mindroomUi.workflowRun.group.run'],
  ['workflow', 'mindroomUi.workflowRun.group.workflow'],
] as const);

const BRANCH_COUNT_KEYS = {
  parallel: 'mindroomUi.workflowRun.group.branches',
  foreach: 'mindroomUi.workflowRun.group.items',
} as const;

export const groupKindLabel = (kind: string, t: TFunction): string => {
  const key = GROUP_KIND_KEYS.get(kind as never);
  return key ? t(key) : kind;
};

export const formatNodeErrorBadge = (error: string | null, t: TFunction): string | undefined => {
  const short = shortNodeError(error);
  if (!short) return undefined;
  return short.kind === 'timeout' ? t('mindroomUi.workflowRun.node.timeout') : short.text;
};

export function GroupHeaderRow({
  group,
  items,
  t,
  language,
  compact = false,
}: {
  group: WorkflowRunGroup;
  items: readonly WorkflowGraphItem[];
  t: TFunction;
  language: string;
  compact?: boolean;
}) {
  const kind = groupKindLabel(group.kind, t);
  const steps = t('mindroomUi.workflowRun.group.steps', {
    count: group.total,
    progress: localDigits(`${group.done}/${group.total}`, language),
  });
  const branches =
    isParallelGroup(group) &&
    group.branches &&
    (group.branches !== group.total || items.some((item) => item.type === 'group'))
      ? t(BRANCH_COUNT_KEYS[group.kind], { count: group.branches })
      : undefined;
  return (
    <div className={css.GroupHeader}>
      <Text
        as="span"
        size={compact ? 'T200' : 'T300'}
        className={css.GroupTitle}
        {...ownDirectionLine}
      >
        {group.label ?? kind}
      </Text>
      {group.label && <span className={css.MetaBadge}>{kind}</span>}
      <Text as="span" size="T200" priority="300" className={`${css.MutedNum} ${css.EndAlign}`}>
        {branches ? `${branches} · ${steps}` : steps}
      </Text>
      {group.failed > 0 && (
        <Text as="span" size="T200" className={cardCss.CriticalText}>
          {t('mindroomUi.workflowRun.group.failed', { count: group.failed })}
        </Text>
      )}
    </div>
  );
}

export function ShowMoreButton({
  count,
  t,
  onExpand,
}: {
  count: number;
  t: TFunction;
  onExpand: () => void;
}) {
  return (
    <div>
      <Button type="button" size="300" variant="Secondary" fill="Soft" onClick={onExpand}>
        <Text size="B300">{t('mindroomUi.workflowRun.panel.showMore', { count })}</Text>
      </Button>
    </div>
  );
}

export type StepsCtx = {
  sessionsById: ReadonlyMap<string, WorkflowSessionInfo>;
  selectedId: string | null;
  selectedSessionId: string | null;
  now: number;
  t: TFunction;
  language: string;
  onSelect: (id: string) => void;
};

export function useFoldedGroupItems(items: readonly WorkflowGraphItem[], parallel: boolean) {
  const [expanded, setExpanded] = useState(false);
  const folded = expanded ? { shown: items, more: 0 } : foldGroupItems(items, undefined, !parallel);
  return { ...folded, onExpand: () => setExpanded(true) };
}

export function nodeRowProps(node: WorkflowRunNode, ctx: StepsCtx) {
  const selected = ctx.selectedId === node.id;
  const { selectedSessionId, sessionsById, t, language, onSelect } = ctx;
  return {
    node,
    selected,
    sessionLabel: node.session ? sessionBadgeLabel(sessionsById.get(node.session)) : undefined,
    sessionHighlighted:
      !selected &&
      !!selectedSessionId &&
      (node.session === selectedSessionId || node.id === selectedSessionId),
    now: isLiveWorkflowNodeStatus(node.status) ? ctx.now : 0,
    t,
    language,
    onSelect,
  };
}

export type NodeRowProps = ReturnType<typeof nodeRowProps>;

const WorkflowStepRow = memo(function WorkflowStepRow({
  node,
  sessionLabel,
  selected,
  sessionHighlighted,
  now,
  t,
  language,
  onSelect,
}: NodeRowProps) {
  const isLive = isLiveWorkflowNodeStatus(node.status);
  const elapsed = formatWorkflowElapsed(
    node.startedAt,
    node.endedAt,
    isLive ? now : null,
    language
  );
  const errorBadge = node.status === 'failed' ? formatNodeErrorBadge(node.error, t) : undefined;
  const statusLabel = workflowNodeStatusLabel(node.status, t, node.waitingOn);
  const reusedLabel = node.cached ? t('mindroomUi.workflowRun.node.reused') : undefined;
  const srStatus = reusedLabel ? `${statusLabel}, ${reusedLabel}` : statusLabel;
  const visibleStatus =
    reusedLabel ?? (node.status !== 'completed' && !errorBadge ? statusLabel : undefined);
  const hasBadges = Boolean(sessionLabel || errorBadge || visibleStatus || elapsed);
  return (
    <button
      type="button"
      className={css.StepRow}
      aria-pressed={selected}
      data-workflow-chip-id={node.id}
      data-workflow-node-status={node.status}
      data-session-highlighted={sessionHighlighted || undefined}
      onClick={() => onSelect(node.id)}
    >
      <span className={css.StepRowHead}>
        <span className={css.NodeDot[node.status]} aria-hidden />
        <span className={css.ChipLabel} {...ownDirectionLine}>
          {node.label}
        </span>
      </span>
      <span className={css.VisuallyHidden}>{` (${srStatus})`}</span>
      {hasBadges && (
        <span className={css.StepRowBadges}>
          <SessionBadge label={sessionLabel} />
          {errorBadge && (
            <span className={css.ErrorPill} {...ownDirectionLine}>
              {errorBadge}
            </span>
          )}
          {visibleStatus && (
            <span className={css.StepStatusNote} aria-hidden="true">
              {visibleStatus}
            </span>
          )}
          {elapsed && <span className={css.MutedNum}>{elapsed}</span>}
        </span>
      )}
    </button>
  );
});

function StepsGroup({
  group,
  items,
  ctx,
}: {
  group: WorkflowRunGroup;
  items: readonly WorkflowGraphItem[];
  ctx: StepsCtx;
}) {
  const { shown, more, onExpand } = useFoldedGroupItems(items, isParallelGroup(group));
  return (
    <div className={css.Stack} data-workflow-group-id={group.id}>
      <GroupHeaderRow group={group} items={items} t={ctx.t} language={ctx.language} compact />
      <div className={css.IndentRail}>
        <WorkflowStepsItems items={shown} ctx={ctx} />
        {more > 0 && <ShowMoreButton count={more} t={ctx.t} onExpand={onExpand} />}
      </div>
    </div>
  );
}

/** Compact vertical outline tree for the `Steps` tab; never collapses plumbing nodes. */
export function WorkflowStepsItems({
  items,
  ctx,
}: {
  items: readonly WorkflowGraphItem[];
  ctx: StepsCtx;
}) {
  return (
    <div className={css.Stack}>
      {items.map((item) => {
        if (item.type === 'group') {
          return <StepsGroup key={item.group.id} group={item.group} items={item.items} ctx={ctx} />;
        }
        return (
          <div key={item.node.id} className={css.Stack}>
            <WorkflowStepRow {...nodeRowProps(item.node, ctx)} />
            {item.children && item.children.length > 0 && (
              <div className={css.IndentRail}>
                <WorkflowStepsItems items={item.children} ctx={ctx} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
