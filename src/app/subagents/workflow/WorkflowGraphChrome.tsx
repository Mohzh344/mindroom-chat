import { Fragment, memo, useState } from 'react';
import type { TFunction } from 'i18next';
import { localDigits } from '../../lib/localDigits';
import type { WorkflowRunNode } from '../../matrix/protocol/workflowFrame';
import { formatWorkflowElapsed } from '../../messages/workflow-run/workflowRunLabels';
import { ownDirectionLine } from '../../ui/directional';
import { summarizePlumbingNodes } from './workflowGraphHelpers';
import type { WorkflowPeerBridge } from './workflowGraphModel';
import * as css from './workflowPanel.css';

const FORK_ONE = ['M 50 0 L 50 18'];
const FORK_TWO = ['M 50 0 C 50 9, 25 9, 25 18', 'M 50 0 C 50 9, 75 9, 75 18'];
const JOIN_TWO = ['M 25 0 C 25 9, 50 9, 50 18', 'M 75 0 C 75 9, 50 9, 50 18'];
const JOIN_TWO_ODD = ['M 25 0 C 25 9, 50 9, 50 18'];
const FORK_THREE = ['M 50 0 C 50 9, 17 9, 17 18', 'M 50 0 L 50 18', 'M 50 0 C 50 9, 83 9, 83 18'];
const JOIN_THREE = ['M 17 0 C 17 9, 50 9, 50 18', 'M 50 0 L 50 18', 'M 83 0 C 83 9, 50 9, 50 18'];

export function FlowArrowSvg() {
  return (
    <div className={css.FlowConnector} aria-hidden="true">
      <svg viewBox="0 0 16 16" width="16" height="16">
        <path d="M 8 0 L 8 13 M 4.5 9.5 L 8 13.5 L 11.5 9.5" className={css.ConnectorPath} />
      </svg>
    </div>
  );
}

/** Responsive fork/join curves synced via CSS @container queries to BranchGrid's 1/2/3 columns. */
export function ForkJoinSvg({
  direction,
  count,
  variant,
}: {
  direction: 'fork' | 'join';
  count: number;
  variant: keyof typeof css.BranchGrid;
}) {
  const two = direction === 'fork' ? FORK_TWO : JOIN_TWO;
  const twoPaths = direction === 'join' && count > 2 && count % 2 === 1 ? JOIN_TWO_ODD : two;
  const twoClass =
    variant === 'nested'
      ? css.ForkVis.nestedTwo
      : variant === 'two'
        ? css.ForkVis.two
        : css.ForkVis.twoMid;
  const three = direction === 'fork' ? FORK_THREE : JOIN_THREE;
  const draw = (paths: readonly string[]) =>
    paths.map((d) => (
      <path key={d} d={d} className={css.ConnectorPath} vectorEffect="non-scaling-stroke" />
    ));
  return (
    <svg
      className={css.ForkJoinSvg}
      viewBox="0 0 100 18"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      {variant === 'one' ? (
        draw(FORK_ONE)
      ) : (
        <>
          {variant === 'many' && <g className={css.ForkVis.three}>{draw(three)}</g>}
          <g className={twoClass}>{draw(twoPaths)}</g>
          <g className={variant === 'nested' ? css.ForkVis.nestedOne : css.ForkVis.one}>
            {draw(FORK_ONE)}
          </g>
        </>
      )}
    </svg>
  );
}

export const SessionBadge = ({ label }: { label?: string }) =>
  label ? (
    <span className={css.SessionBadge} {...ownDirectionLine}>
      @{label}
    </span>
  ) : null;

export const SandboxBadge = ({ t }: { t: TFunction }) => (
  <span className={css.MetaBadge}>{t('mindroomUi.workflowRun.node.sandbox')}</span>
);

export function PeerBridges({
  bridges,
  t,
  language,
}: {
  bridges: readonly WorkflowPeerBridge[];
  t: TFunction;
  language: string;
}) {
  if (!bridges.length) return null;
  return (
    <div className={css.CenterWrap}>
      {bridges.map((b) => (
        <span key={b.key} className={css.PeerBridgePill}>
          <span dir="ltr" aria-hidden="true">
            <bdi>{b.fromLabel}</bdi> {b.bidirectional ? '↔' : '→'} <bdi>{b.toLabel}</bdi> ·{' '}
            {localDigits(String(b.count), language)}
          </span>
          <span className={css.VisuallyHidden}>
            {t(
              b.bidirectional
                ? 'mindroomUi.workflowRun.node.routeBetween'
                : 'mindroomUi.workflowRun.node.routeTo',
              { from: b.fromLabel, to: b.toLabel, count: b.count }
            )}
          </span>
        </span>
      ))}
    </div>
  );
}

export const WorkflowPlumbingChip = memo(function WorkflowPlumbingChip({
  node,
  selected,
  language,
  onSelect,
}: {
  node: WorkflowRunNode;
  selected: boolean;
  language: string;
  onSelect: (id: string) => void;
}) {
  const elapsed = formatWorkflowElapsed(node.startedAt, node.endedAt, null, language);
  return (
    <button
      type="button"
      className={css.PlumbingPill}
      aria-pressed={selected}
      data-workflow-chip-id={node.id}
      data-workflow-node-status={node.status}
      onClick={() => onSelect(node.id)}
    >
      <span className={css.NodeDot[node.status]} aria-hidden />
      <span className={css.ChipLabel} {...ownDirectionLine}>
        {node.label}
      </span>
      {elapsed && <span className={css.MutedNum}>{elapsed}</span>}
    </button>
  );
});

const MAX_SUMMARY_KINDS = 3;

const plumbingLabel = (label: string, t: TFunction): string => {
  switch (label) {
    case 'random':
    case 'now':
    case 'state':
    case 'send':
    case 'inbox':
      return t(`mindroomUi.workflowRun.plumbing.${label}`);
    default:
      return label;
  }
};

export function PlumbingGroupPill({
  nodes,
  selectedId,
  language,
  t,
  onSelect,
}: {
  nodes: readonly WorkflowRunNode[];
  selectedId: string | null;
  language: string;
  t: TFunction;
  onSelect: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const tokens = summarizePlumbingNodes(nodes);
  const more = tokens.length - MAX_SUMMARY_KINDS;
  return (
    <div className={css.CenterWrap}>
      <button
        type="button"
        className={css.PlumbingPill}
        aria-expanded={expanded}
        onClick={() => setExpanded((cur) => !cur)}
      >
        <span className={css.NodeDot.completed} aria-hidden />
        <span>
          {tokens.slice(0, MAX_SUMMARY_KINDS).map(({ label, count }, index) => (
            <Fragment key={label}>
              {index > 0 ? ' · ' : ''}
              {localDigits(String(count), language)}× <bdi>{plumbingLabel(label, t)}</bdi>
            </Fragment>
          ))}
          {more > 0 && ` +${localDigits(String(more), language)}`}
        </span>
      </button>
      {expanded &&
        nodes.map((node) => (
          <WorkflowPlumbingChip
            key={node.id}
            node={node}
            selected={selectedId === node.id}
            language={language}
            onSelect={onSelect}
          />
        ))}
    </div>
  );
}
