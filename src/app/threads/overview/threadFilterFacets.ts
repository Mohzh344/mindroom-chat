import {
  createDefaultRoomThreadFilterState,
  isIgnoredFilterActive,
  type ThreadFilterState,
  type TriState,
} from '../../event-store/threads/roomThreadOverviewModel';
import type { ScopeRuleId } from '../../event-store/threads/threadFilterScope';

export type ThreadFilterView = 'compact' | 'threads' | 'space';
export type UpdateThreadFilters = (update: (state: ThreadFilterState) => ThreadFilterState) => void;

export type RoomsFacet = {
  panel: React.ReactNode;
  labels: ReadonlyMap<ScopeRuleId, string>;
};

export const VISIBILITY_ROWS = [
  { key: 'resolved', label: 'threadFilter.status', values: ['exclude', 'include', 'any'] },
  { key: 'snoozed', label: 'threadFilter.schedule', values: ['exclude', 'include', 'any'] },
  { key: 'unread', label: 'threadFilter.read', values: ['any', 'include'] },
  { key: 'streaming', label: 'threadFilter.activity', values: ['any', 'include'] },
  { key: 'ignored', label: 'threadFilters.ignored', values: ['exclude', 'any', 'include'] },
] as const;

type VisibilityKey = (typeof VISIBILITY_ROWS)[number]['key'];

export const isLiftedVisibility = (key: string, value: TriState, grouped: boolean): boolean =>
  grouped && (key === 'resolved' || key === 'snoozed') && value !== 'include';

export const visibilityRows = (grouped: boolean, hasMindroomAgents: boolean) =>
  VISIBILITY_ROWS.filter(({ key }) => key !== 'streaming' || hasMindroomAgents).map((row) =>
    isLiftedVisibility(row.key, 'any', grouped)
      ? { ...row, values: ['any', 'include'] as const }
      : row
  );

export function visibilityCount(
  state: ThreadFilterState,
  view: ThreadFilterView,
  grouped: boolean,
  hasMindroomAgents: boolean
): number {
  const defaults = createDefaultRoomThreadFilterState(view);
  return VISIBILITY_ROWS.filter(({ key }) =>
    key === 'ignored'
      ? isIgnoredFilterActive(state)
      : (key !== 'streaming' || hasMindroomAgents) &&
        !isLiftedVisibility(key, state[key], grouped) &&
        state[key] !== defaults[key]
  ).length;
}

export const visibilityLabels = {
  resolved: {
    exclude: 'threadFilter.open',
    include: 'thread.workflow.done',
    any: 'threadFilter.all',
  },
  snoozed: {
    exclude: 'threadFilter.active',
    include: 'thread.workflow.later',
    any: 'threadFilter.all',
  },
  unread: {
    exclude: 'threadFilter.readOnly',
    include: 'thread.status.unread',
    any: 'threadFilter.all',
  },
  streaming: {
    exclude: 'threadFilter.notStreaming',
    include: 'thread.status.streaming',
    any: 'threadFilter.all',
  },
  ignored: {
    exclude: 'threadFilters.hide',
    any: 'threadFilters.show',
    include: 'threadFilters.only',
  },
} as const satisfies Record<VisibilityKey, Record<TriState, string>>;

export function visibilityChipLabel(key: string, value: TriState) {
  if (key === 'resolved' && value === 'any') return 'threadFilter.includeDone';
  if (key === 'snoozed' && value === 'any') return 'threadFilter.includeSnoozed';
  if (key === 'unread' && value === 'include') return 'threadFilter.unreadOnly';
  return Object.hasOwn(visibilityLabels, key)
    ? visibilityLabels[key as VisibilityKey][value]
    : undefined;
}
