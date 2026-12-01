import { formatWorkDuration } from '../../lib/time';
import type { AiRunModelInfo } from '../../matrix/protocol/aiRun';
import { getAiRunCompactModelLabel } from '../../matrix/protocol/aiRunModelLabel';
import type {
  WorkflowNodeStatus,
  WorkflowRunGraph,
  WorkflowRunGroup,
  WorkflowRunNode,
} from '../../matrix/protocol/workflowFrame';
import { formatCostUsd } from '../../messages/agent-run/aiRunDisplay';
import type { SubagentRun } from '../../messages/live/subagentRunStore';
import {
  formatWorkflowElapsed,
  workflowElapsedMs,
} from '../../messages/workflow-run/workflowRunLabels';
import { formatTokens } from '../runUsage';
import {
  compareOrder,
  type OrderedWorkflowEntry,
  type WorkflowGraphBand,
  type WorkflowGraphItem,
} from './workflowGraphHelpers';

export {
  bandPrecedesBand,
  foldGroupItems,
  groupBranchColumns,
  groupFlowItems,
  isCollapsiblePlumbingItem,
  itemPrecedesItem,
  stripGroupPrefix,
  summarizePlumbingNodes,
  type WorkflowGraphBand,
  type WorkflowGraphItem,
} from './workflowGraphHelpers';

export type WorkflowSessionInfo = {
  id: string;
  label: string;
  name: string | null;
  model?: string;
  turns: number;
};
export type WorkflowPeerBridge = {
  key: string;
  fromId: string;
  toId: string;
  fromLabel: string;
  toLabel: string;
  bidirectional: boolean;
  count: number;
};
export type WorkflowGraphLayout = {
  bands: WorkflowGraphBand[];
  sessionsById: Map<string, WorkflowSessionInfo>;
  peerBridgesByGroup: Map<string, WorkflowPeerBridge[]>;
  stepCount: number;
  nodesById: ReadonlyMap<string, WorkflowRunNode>;
};
export type ShortNodeError = { kind: 'timeout' } | { kind: 'text'; text: string };

export const isLiveWorkflowNodeStatus = (status: WorkflowNodeStatus): boolean =>
  status === 'queued' || status === 'running' || status === 'waiting';

export const sessionBadgeLabel = (session: WorkflowSessionInfo | undefined): string | undefined =>
  session ? session.name?.trim() || session.label : undefined;

export const nodeDisplayName = (
  nodesById: ReadonlyMap<string, WorkflowRunNode>,
  id: string
): string => nodesById.get(id)?.name ?? nodesById.get(id)?.label ?? id;

/** Resolves a route endpoint name, displaying `send` source nodes as the workflow script. */
export const routeEndpointName = (
  nodesById: ReadonlyMap<string, WorkflowRunNode>,
  id: string,
  role: 'from' | 'to' = 'from',
  scriptLabel = 'script'
): string => {
  if (role === 'from' && nodesById.get(id)?.kind === 'send') return scriptLabel;
  return nodeDisplayName(nodesById, id);
};

/** Resolves a message endpoint name, localizing script/`send` endpoints. */
export const messageEndpointName = (
  nodesById: ReadonlyMap<string, WorkflowRunNode>,
  id: string | null,
  name: string,
  role: 'from' | 'to',
  scriptLabel = 'script'
): string => {
  if (
    (role === 'from' && id && nodesById.get(id)?.kind === 'send') ||
    (id === null && name === 'script')
  ) {
    return scriptLabel;
  }
  return name;
};

/** Formats a workflow model label from joined sub-agent info or a raw `config@effort` string. */
export const formatWorkflowModelLabel = (
  model: string | undefined,
  subagentModel?: AiRunModelInfo
): string | undefined => {
  const compact = subagentModel ? getAiRunCompactModelLabel(subagentModel) : undefined;
  if (compact) return compact;
  const raw = model?.trim();
  if (!raw) return undefined;
  const match = /^([^\s@]+)@([^\s@]+)$/.exec(raw);
  return match ? `${match[1]} · ${match[2]}` : raw;
};

/** Shared model, token, cost, and elapsed display values for a workflow node. */
export const getWorkflowNodeMetrics = (
  node: WorkflowRunNode,
  subagentRun: SubagentRun | undefined,
  now: number,
  language: string
) => {
  const isLive = isLiveWorkflowNodeStatus(node.status);
  const usage = isLive ? (subagentRun?.meta.usage ?? node.usage) : node.usage;
  const tokensCount = usage ? usage.inputTokens + usage.outputTokens : 0;
  const waitMs = Math.min(
    node.workerWaitMs ?? 0,
    workflowElapsedMs(node.startedAt, node.endedAt) ?? Infinity
  );
  return {
    model: formatWorkflowModelLabel(node.model, subagentRun?.meta.model),
    tokens: tokensCount > 0 ? formatTokens(tokensCount, language) : undefined,
    cost:
      usage?.costUsd !== undefined && (usage.costUsd > 0 || tokensCount > 0)
        ? formatCostUsd(usage.costUsd, language)
        : undefined,
    elapsed: formatWorkflowElapsed(node.startedAt, node.endedAt, isLive ? now : null, language),
    workerWait: waitMs >= 1000 ? formatWorkDuration(waitMs, language) : undefined,
  };
};

const deepestCommonGroup = (
  fromStacks: readonly (readonly string[])[],
  toStacks: readonly (readonly string[])[]
): string | null => {
  let bestGroup: string | null = null;
  let bestDepth = 0;
  for (const a of fromStacks) {
    for (const b of toStacks) {
      let depth = 0;
      const limit = Math.min(a.length, b.length);
      while (depth < limit && a[depth] === b[depth]) depth += 1;
      if (depth > bestDepth) {
        bestDepth = depth;
        bestGroup = a[depth - 1]!;
      }
    }
  }
  return bestGroup;
};

/** Builds phase bands, session metadata, and in-group peer message bridges in one indexed pass. */
export const layoutWorkflowRunGraph = (
  graph: WorkflowRunGraph,
  scriptLabel = 'script'
): WorkflowGraphLayout => {
  type Entry = OrderedWorkflowEntry & {
    phase: number | null;
    parents: (string | null)[];
    node?: WorkflowRunNode;
    group?: WorkflowRunGroup;
  };
  const sessionsById = new Map<string, WorkflowSessionInfo>();
  const emittedTurnsBySession = new Map<string, number>();
  const nodesById = new Map<string, WorkflowRunNode>();
  for (const node of graph.nodes) {
    nodesById.set(node.id, node);
    if (node.kind === 'session') {
      sessionsById.set(node.id, {
        id: node.id,
        label: node.label,
        name: node.name,
        ...(node.model ? { model: node.model } : {}),
        turns: node.turns,
      });
    }
    if (node.session) {
      emittedTurnsBySession.set(node.session, (emittedTurnsBySession.get(node.session) ?? 0) + 1);
    }
  }

  // Parent nodes only under `node.group` so multi-turn `spawn()` turns stay in their own phase/group.
  const byId = new Map<string, Entry>([
    ...graph.nodes.map((node): [string, Entry] => [
      node.id,
      { id: node.id, phase: node.phase, parents: [node.group], order: node.order, node },
    ]),
    ...graph.groups.map((group): [string, Entry] => [
      group.id,
      { id: group.id, phase: group.phase, parents: [group.parent], order: group.order, group },
    ]),
  ]);
  const childrenOf = new Map<string, Entry[]>();
  const roots: Entry[] = [];
  for (const e of byId.values()) {
    const p = e.parents.find((id): id is string => !!id && id !== e.id && byId.has(id)) ?? null;
    if (p) (childrenOf.get(p) ?? childrenOf.set(p, []).get(p)!).push(e);
    else roots.push(e);
  }

  // Omit completed 0s session declarations (no error/job/run) once their turns render directly.
  const isRedundantSession = (e: Entry): boolean =>
    e.node?.kind === 'session' &&
    e.node.status === 'completed' &&
    !e.node.error &&
    !e.node.job &&
    !e.node.run &&
    (emittedTurnsBySession.get(e.id) ?? 0) > 0 &&
    (childrenOf.get(e.id)?.length ?? 0) === 0;

  const visited = new Set<string>();
  const ancestorGroups = new Map<string, string[]>();
  const sessionTurnGroups = new Map<string, string[][]>();
  let stepCount = 0;

  const build = (e: Entry, groupStack: string[]): WorkflowGraphItem => {
    visited.add(e.id);
    const nextGroups = e.group ? [...groupStack, e.group.id] : groupStack;
    if (e.node) {
      stepCount += 1;
      ancestorGroups.set(e.node.id, groupStack);
      if (e.node.session && groupStack.length > 0) {
        (
          sessionTurnGroups.get(e.node.session) ??
          sessionTurnGroups.set(e.node.session, []).get(e.node.session)!
        ).push(groupStack);
      }
    }
    const kids: WorkflowGraphItem[] = [];
    for (const c of (childrenOf.get(e.id) ?? []).sort(compareOrder)) {
      if (visited.has(c.id)) continue;
      if (isRedundantSession(c)) visited.add(c.id);
      else kids.push(build(c, nextGroups));
    }
    if (e.group) return { type: 'group', group: e.group, items: kids };
    return kids.length
      ? { type: 'node', node: e.node!, children: kids }
      : { type: 'node', node: e.node! };
  };

  const unphased: WorkflowGraphItem[] = [];
  const phased: WorkflowGraphItem[][] = graph.phases.map(() => []);
  const place = (e: Entry) => {
    if (isRedundantSession(e)) {
      visited.add(e.id);
      return;
    }
    const item = build(e, []);
    if (e.phase !== null && e.phase >= 0 && e.phase < phased.length) phased[e.phase]!.push(item);
    else unphased.push(item);
  };

  roots.sort(compareOrder).forEach(place);
  [...byId.values()]
    .filter((e) => !visited.has(e.id))
    .sort(compareOrder)
    .forEach((e) => {
      if (!visited.has(e.id)) place(e);
    });

  // Derive deduplicated / bidirectional peer message bridges per enclosing group,
  // including edges addressed to/from a session node whose turns live inside that group.
  const endpointGroups = (id: string): string[][] => {
    const own = ancestorGroups.get(id);
    const out = own?.length ? [own] : [];
    const sessionStacks = sessionsById.has(id) ? sessionTurnGroups.get(id) : undefined;
    return sessionStacks?.length ? [...out, ...sessionStacks] : out;
  };
  const bridgeMaps = new Map<string, Map<string, WorkflowPeerBridge>>();
  for (const edge of graph.edges) {
    if (edge.from === edge.to) continue;
    if (
      nodesById.get(edge.from)?.session === edge.to ||
      nodesById.get(edge.to)?.session === edge.from
    )
      continue;
    const commonGroup = deepestCommonGroup(endpointGroups(edge.from), endpointGroups(edge.to));
    if (!commonGroup) continue;
    const byPair =
      bridgeMaps.get(commonGroup) ?? bridgeMaps.set(commonGroup, new Map()).get(commonGroup)!;
    const pairKey = edge.from < edge.to ? `${edge.from}\0${edge.to}` : `${edge.to}\0${edge.from}`;
    const existing = byPair.get(pairKey);
    if (existing) {
      existing.count += edge.count;
      if (existing.fromId !== edge.from) existing.bidirectional = true;
    } else {
      byPair.set(pairKey, {
        key: pairKey,
        fromId: edge.from,
        toId: edge.to,
        fromLabel: routeEndpointName(nodesById, edge.from, 'from', scriptLabel),
        toLabel: routeEndpointName(nodesById, edge.to, 'to', scriptLabel),
        bidirectional: false,
        count: edge.count,
      });
    }
  }
  const peerBridgesByGroup = new Map(
    [...bridgeMaps.entries()].map(([groupId, byPair]) => [groupId, [...byPair.values()]])
  );

  const bands: WorkflowGraphBand[] = unphased.length ? [{ phase: null, items: unphased }] : [];
  graph.phases.forEach((phase, i) => bands.push({ phase, items: phased[i]! }));
  return { bands, sessionsById, peerBridgesByGroup, stepCount, nodesById };
};

const FENCE_MULTILINE = /^```[^\n]*\n([\s\S]*?)\n?```$/;
const FENCE_INLINE = /^```([\s\S]*?)```$/;

const stripSingleCodeFence = (text: string): string => {
  const trimmed = text.trim();
  const multi = FENCE_MULTILINE.exec(trimmed);
  if (multi && !multi[1]!.includes('```')) return multi[1]!.trim();
  const inline = FENCE_INLINE.exec(trimmed);
  if (inline && !inline[1]!.includes('```')) return inline[1]!.trim();
  return trimmed;
};

const formatPreview = (raw: string): string | undefined => {
  const cleaned = stripSingleCodeFence(raw);
  if (!cleaned) return undefined;
  return cleaned.length > 300 ? `${cleaned.slice(0, 299)}…` : cleaned;
};

/** Clean preview for a joined sub-agent run (`meta.result` else last non-empty `docs.md` line). */
export const nodeResultPreview = (run: SubagentRun | undefined): string | undefined => {
  if (!run) return undefined;
  const result = run.meta.result?.trim();
  if (result) return formatPreview(result);
  const md = run.docs.md.trim();
  if (!md) return undefined;
  if (stripSingleCodeFence(md) !== md) return formatPreview(md);
  const lastLine = md
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .pop();
  return lastLine ? formatPreview(lastLine) : undefined;
};

const TIMEOUT_ERROR_RE =
  /^(?:(?:[a-z_][\w.]*)?timeout(?:error)?\b|time\s*out\b)|\b(?:timed\s*out|did\s+not\s+finish\s+in\s+time)\b|\(\s*timeout\s*\)|:\s*timeout\b/i;

/** Concise 1-line inline error badge descriptor for failed cards and outline rows. */
export const shortNodeError = (error: string | null): ShortNodeError | null => {
  const firstLine = error
    ?.split('\n')
    .map((l) => l.trim())
    .find(Boolean);
  if (!firstLine) return null;
  const stripped = firstLine.replace(/^error:\s*/i, '').trim() || firstLine;
  if (TIMEOUT_ERROR_RE.test(stripped)) return { kind: 'timeout' };
  const clause = stripped.split(/[:;!?](?:\s|$)|\.(?:\s|$)/)[0]?.trim() || stripped;
  const text = clause.length > 40 ? `${clause.slice(0, 39).trimEnd()}…` : clause;
  return { kind: 'text', text };
};
