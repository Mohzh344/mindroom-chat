import type { WorkflowRunGroup, WorkflowRunNode } from '../../matrix/protocol/workflowFrame';

export type WorkflowGraphItem =
  | { type: 'node'; node: WorkflowRunNode; children?: WorkflowGraphItem[] }
  | { type: 'group'; group: WorkflowRunGroup; items: WorkflowGraphItem[] };
export type WorkflowFlowItem =
  WorkflowGraphItem | { type: 'plumb_group'; id: string; nodes: WorkflowRunNode[] };
export type WorkflowGraphBand = { phase: string | null; items: WorkflowGraphItem[] };

const PLUMBING_KINDS: ReadonlySet<string> = new Set(['value', 'state', 'send', 'inbox']);
const STATUS_RANK = {
  waiting: 0,
  failed: 1,
  cancelled: 1,
  indeterminate: 1,
  running: 2,
  queued: 3,
  completed: 4,
} as const;

/** Completed leaf plumbing nodes render as compact pills and collapse in sequential Flow view. */
export const isCollapsiblePlumbingItem = (item: WorkflowGraphItem): boolean =>
  item.type === 'node' &&
  PLUMBING_KINDS.has(item.node.kind) &&
  item.node.status === 'completed' &&
  (!item.children || item.children.length === 0);

/** Groups 2+ consecutive completed leaf plumbing items into a single compact `plumb_group` pill. */
export const groupFlowItems = (items: readonly WorkflowGraphItem[]): WorkflowFlowItem[] => {
  const out: WorkflowFlowItem[] = [];
  let run: WorkflowRunNode[] = [];
  const flush = () => {
    if (run.length >= 2) out.push({ type: 'plumb_group', id: `plumb:${run[0]!.id}`, nodes: run });
    else if (run.length === 1) out.push({ type: 'node', node: run[0]! });
    run = [];
  };
  for (const item of items) {
    if (isCollapsiblePlumbingItem(item) && item.type === 'node') run.push(item.node);
    else {
      flush();
      out.push(item);
    }
  }
  flush();
  return out;
};

export const stripGroupPrefix = (label: string, groupLabel: string | undefined): string => {
  if (!groupLabel || !label.startsWith(groupLabel)) return label;
  const suffix = label.slice(groupLabel.length);
  const delimiter = /^(?:\s*[/—–:·|-]|\s+)/.exec(suffix)?.[0];
  return delimiter ? suffix.slice(delimiter.length).trim() || label : label;
};

export const summarizePlumbingNodes = (
  nodes: readonly WorkflowRunNode[]
): { label: string; count: number }[] => {
  const counts = new Map<string, number>();
  for (const node of nodes) {
    const label = node.kind === 'value' ? node.label : node.kind;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts].map(([label, count]) => ({ label, count }));
};

const idNum = (id: string): number => {
  const m = /^n(\d+)$/.exec(id);
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
};
const compareIds = (a: string, b: string): number => idNum(a) - idNum(b) || a.localeCompare(b);
export type OrderedWorkflowEntry = { id: string; order?: readonly [number, number] };
export const compareOrder = (a: OrderedWorkflowEntry, b: OrderedWorkflowEntry): number => {
  if (a.order && b.order) {
    return a.order[0] - b.order[0] || a.order[1] - b.order[1] || compareIds(a.id, b.id);
  }
  if (a.order || b.order) return a.order ? -1 : 1;
  return compareIds(a.id, b.id);
};
const itemEntry = (item: WorkflowGraphItem) => (item.type === 'group' ? item.group : item.node);
const compareItems = (a: WorkflowGraphItem, b: WorkflowGraphItem) =>
  compareOrder(itemEntry(a), itemEntry(b));

export const isParallelGroup = (
  group: WorkflowRunGroup
): group is WorkflowRunGroup & { kind: 'parallel' | 'foreach' } =>
  group.kind === 'parallel' || group.kind === 'foreach';

/** Keep a branch together even when folding prioritizes some steps over their lane-mates. */
export const groupBranchColumns = (items: readonly WorkflowGraphItem[]) => {
  const columns = new Map<string, { key: string; items: WorkflowGraphItem[] }>();
  for (const item of items) {
    const { id, order } = itemEntry(item);
    const key = order ? `lane:${order[0]}` : `item:${id}`;
    const column = columns.get(key);
    if (column) column.items.push(item);
    else columns.set(key, { key, items: [item] });
  }
  const ordered = [...columns.values()];
  for (const column of ordered) column.items.sort(compareItems);
  return ordered;
};

const collectItemIds = (items: readonly WorkflowFlowItem[], out: string[]) => {
  for (const item of items) {
    if (item.type === 'group') {
      out.push(item.group.id);
      collectItemIds(item.items, out);
    } else if (item.type === 'plumb_group') {
      for (const node of item.nodes) out.push(node.id);
    } else {
      out.push(item.node.id);
      if (item.children) collectItemIds(item.children, out);
    }
  }
};

const itemsPrecedeItems = (
  prev: readonly WorkflowFlowItem[],
  next: readonly WorkflowFlowItem[]
): boolean => {
  const prevIds: string[] = [];
  const nextIds: string[] = [];
  collectItemIds(prev, prevIds);
  collectItemIds(next, nextIds);
  if (!prevIds.length || !nextIds.length) return false;
  prevIds.sort(compareIds);
  nextIds.sort(compareIds);
  return compareIds(prevIds[prevIds.length - 1]!, nextIds[0]!) < 0;
};

/** True when all nodes in `prev` started before the earliest node in `next` (no backwards arrow). */
export const itemPrecedesItem = (prev: WorkflowFlowItem, next: WorkflowFlowItem): boolean =>
  itemsPrecedeItems([prev], [next]);

/** True when all items in `prev` band started before the earliest item in `next` band. */
export const bandPrecedesBand = (prev: WorkflowGraphBand, next: WorkflowGraphBand): boolean =>
  itemsPrecedeItems(prev.items, next.items);

const foldPriority = (item: WorkflowGraphItem): [number, number] => {
  if (item.type === 'group') {
    const { group } = item;
    return group.failed > 0
      ? [1, idNum(group.id)]
      : group.done < group.total
        ? [2, idNum(group.id)]
        : [4, -idNum(group.id)];
  }
  const rank = STATUS_RANK[item.node.status];
  return [rank, rank === 4 ? -(item.node.endedAt ?? idNum(item.node.id)) : idNum(item.node.id)];
};

/** Folds a large group to `limit`: unfinished items first, then newest completed ones.
 *  When `preserveOrder` is true (sequential groups), re-sorts kept items in declared order. */
export const foldGroupItems = (
  items: readonly WorkflowGraphItem[],
  limit = 24,
  preserveOrder = false
) => {
  if (items.length <= limit) return { shown: [...items], more: 0 };
  const ordered = [...items].sort((a, b) => {
    const [ab, ar] = foldPriority(a);
    const [bb, br] = foldPriority(b);
    return ab - bb || ar - br || compareItems(a, b);
  });
  const kept = ordered.slice(0, limit);
  if (preserveOrder) kept.sort(compareItems);
  return { shown: kept, more: ordered.length - limit };
};
