import type { ThreadFilterState, TriState } from './roomThreadOverviewModel';
import { THREAD_WORKFLOW_TABS, type ThreadWorkflowTab } from './threadWorkflow';
import { applyParsedThreadFilterQuery, parseThreadFilterQuery } from './threadFilterDsl';
import { normalizeThreadScope, type ThreadScopeRules } from './threadFilterScope';
import {
  normalizeCrossRoomThreadFilters,
  type CrossRoomThreadFilters,
} from './threadCrossRoomFilters';

export interface SerializedThreadFilterState extends CrossRoomThreadFilters {
  tab?: ThreadWorkflowTab;
  v: 2;
  resolved: TriState;
  snoozed: TriState;
  streaming: TriState;
  scheduled: TriState;
  unread: TriState;
  idle: TriState;
  sortBy: ThreadFilterState['sortBy'];
  sortDirection: ThreadFilterState['sortDirection'];
  tags: Record<string, Exclude<TriState, 'any'>>;
  freeText?: string;
  unsupportedQuery?: string;
  statusMode?: ThreadFilterState['statusMode'];
  people?: string[];
  scope?: ThreadScopeRules;
  forMe?: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isTriState = (value: unknown): value is TriState =>
  value === 'any' || value === 'include' || value === 'exclude';

// A filter state stored before snoozing existed has no snoozed key; it hides snoozed threads.
const storedSnoozed = (value: unknown): TriState => (isTriState(value) ? value : 'exclude');

const isStoredTagTriState = (value: unknown): value is Exclude<TriState, 'any'> =>
  value === 'include' || value === 'exclude';

const isSortBy = (value: unknown): value is ThreadFilterState['sortBy'] =>
  value === 'natural' || value === 'lastReply';

const isSortDirection = (value: unknown): value is ThreadFilterState['sortDirection'] =>
  value === 'asc' || value === 'desc';

const isStatusMode = (value: unknown): value is ThreadFilterState['statusMode'] =>
  value === 'and' || value === 'or';

export const serializeThreadFilterState = (
  state: ThreadFilterState
): SerializedThreadFilterState => {
  const sortBy = isSortBy(state.sortBy) ? state.sortBy : 'natural';
  const sortDirection =
    sortBy === 'natural'
      ? 'desc'
      : isSortDirection(state.sortDirection)
        ? state.sortDirection
        : 'desc';
  const freeText = typeof state.freeText === 'string' ? state.freeText : '';
  const unsupportedQuery = typeof state.unsupportedQuery === 'string' ? state.unsupportedQuery : '';
  const statusMode = isStatusMode(state.statusMode) ? state.statusMode : 'and';
  const people = [...new Set(state.people ?? [])].sort();
  const scope = normalizeThreadScope(state.scope);

  const tags = Object.fromEntries(
    [...state.tags.entries()]
      .filter((entry): entry is [string, Exclude<TriState, 'any'>] => isStoredTagTriState(entry[1]))
      .sort(([tagA], [tagB]) => tagA.localeCompare(tagB))
  );

  return {
    v: 2,
    ...(state.tab ? { tab: state.tab } : {}),
    resolved: isTriState(state.resolved) ? state.resolved : 'any',
    snoozed: storedSnoozed(state.snoozed),
    streaming: isTriState(state.streaming) ? state.streaming : 'any',
    scheduled: isTriState(state.scheduled) ? state.scheduled : 'any',
    unread: isTriState(state.unread) ? state.unread : 'any',
    idle: isTriState(state.idle) ? state.idle : 'any',
    sortBy,
    sortDirection,
    tags,
    freeText,
    unsupportedQuery,
    statusMode,
    ...(people.length > 0 ? { people } : {}),
    ...(scope ? { scope } : {}),
    ...normalizeCrossRoomThreadFilters(state),
    ...(typeof state.forMe === 'boolean' ? { forMe: state.forMe } : {}),
  };
};

export const readThreadFilterState = (
  value: unknown,
  defaultState: ThreadFilterState
): ThreadFilterState => {
  if (!isRecord(value) || (value.v !== 1 && value.v !== 2)) {
    return defaultState;
  }

  const sortBy = isSortBy(value.sortBy) ? value.sortBy : defaultState.sortBy;
  const rawSortDirection = isSortDirection(value.sortDirection)
    ? value.sortDirection
    : defaultState.sortDirection;
  const sortDirection = sortBy === 'natural' ? 'desc' : rawSortDirection;
  const freeText = typeof value.freeText === 'string' ? value.freeText : defaultState.freeText;
  const unsupportedQuery =
    typeof value.unsupportedQuery === 'string'
      ? value.unsupportedQuery
      : defaultState.unsupportedQuery;
  const statusMode = isStatusMode(value.statusMode) ? value.statusMode : defaultState.statusMode;
  const people = Array.isArray(value.people)
    ? value.people.filter((userId): userId is string => typeof userId === 'string')
    : [];
  const scope = normalizeThreadScope(value.scope, value.rooms);

  const tags = new Map<string, TriState>();
  if (isRecord(value.tags)) {
    Object.entries(value.tags)
      .sort(([tagA], [tagB]) => tagA.localeCompare(tagB))
      .forEach(([tagName, tagState]) => {
        if (isStoredTagTriState(tagState)) {
          tags.set(tagName, tagState);
        }
      });
  }

  const state: ThreadFilterState = {
    ...(THREAD_WORKFLOW_TABS.includes(value.tab as ThreadWorkflowTab)
      ? { tab: value.tab as ThreadWorkflowTab }
      : {}),
    resolved: isTriState(value.resolved) ? value.resolved : defaultState.resolved,
    snoozed: storedSnoozed(value.snoozed),
    streaming: isTriState(value.streaming) ? value.streaming : defaultState.streaming,
    scheduled: isTriState(value.scheduled) ? value.scheduled : defaultState.scheduled,
    unread: isTriState(value.unread) ? value.unread : defaultState.unread,
    idle: isTriState(value.idle) ? value.idle : defaultState.idle,
    sortBy,
    sortDirection,
    tags,
    freeText,
    unsupportedQuery,
    statusMode,
    ...(people.length > 0 ? { people } : {}),
    ...(scope ? { scope } : {}),
    ...normalizeCrossRoomThreadFilters(value),
    ...(typeof value.forMe === 'boolean' ? { forMe: value.forMe } : {}),
  };

  // v1 stored both structured fields and a DSL string. Runtime behavior made
  // the DSL authoritative, so migrate it once at the persistence boundary and
  // store only canonical structured filters + text from then on.
  if (value.v === 1 && typeof value.searchQuery === 'string') {
    const parsed = parseThreadFilterQuery(value.searchQuery);
    const migrated = applyParsedThreadFilterQuery(state, parsed);
    return parsed.status.snoozed ? migrated : { ...migrated, snoozed: state.snoozed };
  }
  return state;
};
