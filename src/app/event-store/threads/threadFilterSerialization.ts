import type { ThreadFilterState, ThreadTimeFilter, TriState } from './roomThreadOverviewModel';
import { isThreadTimeFilterDays } from './threadTimeFilter';
import { applyParsedThreadFilterQuery, parseThreadFilterQuery } from './threadFilterDsl';
import { normalizeThreadScope, type ThreadScopeRules } from './threadFilterScope';
import {
  normalizeCrossRoomThreadFilters,
  type CrossRoomThreadFilters,
} from './threadCrossRoomFilters';

export interface SerializedThreadFilterState extends CrossRoomThreadFilters {
  time?: ThreadTimeFilter;
  v: 2;
  resolved: TriState;
  snoozed: TriState;
  streaming: TriState;
  scheduled: TriState;
  unread: TriState;
  idle: TriState;
  ignored?: Exclude<TriState, 'exclude'>;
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

const readTimeFilter = (time: unknown, recency: unknown): ThreadTimeFilter | undefined => {
  if (
    isRecord(time) &&
    (time.kind === 'within' || time.kind === 'olderThan') &&
    isThreadTimeFilterDays(time.days)
  ) {
    return { kind: time.kind, days: time.days };
  }
  const days = recency === 'today' ? 1 : recency === '7d' ? 7 : recency === '30d' ? 30 : undefined;
  return days === undefined ? undefined : { kind: 'within', days };
};

const LEGACY_TAB_FILTERS = {
  all: { resolved: 'any', snoozed: 'any' },
  needsYou: { resolved: 'exclude', snoozed: 'exclude' },
  done: { resolved: 'include', snoozed: 'any' },
  working: { resolved: 'exclude', snoozed: 'exclude', streaming: 'include' },
  later: { resolved: 'exclude', snoozed: 'any' },
} as const;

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
    ...(state.time ? { time: state.time } : {}),
    resolved: isTriState(state.resolved) ? state.resolved : 'any',
    snoozed: storedSnoozed(state.snoozed),
    streaming: isTriState(state.streaming) ? state.streaming : 'any',
    scheduled: isTriState(state.scheduled) ? state.scheduled : 'any',
    unread: isTriState(state.unread) ? state.unread : 'any',
    idle: isTriState(state.idle) ? state.idle : 'any',
    ...(state.ignored === 'any' || state.ignored === 'include' ? { ignored: state.ignored } : {}),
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

  const time = readTimeFilter(value.time, value.recency);
  const state: ThreadFilterState = {
    ...(time ? { time } : {}),
    resolved: isTriState(value.resolved) ? value.resolved : defaultState.resolved,
    snoozed: storedSnoozed(value.snoozed),
    streaming: isTriState(value.streaming) ? value.streaming : defaultState.streaming,
    scheduled: isTriState(value.scheduled) ? value.scheduled : defaultState.scheduled,
    unread: isTriState(value.unread) ? value.unread : defaultState.unread,
    idle: isTriState(value.idle) ? value.idle : defaultState.idle,
    ...(value.ignored === 'any' || value.ignored === 'include' ? { ignored: value.ignored } : {}),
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

  // Tabs superseded every status restriction, but not the other stored filters.
  if (typeof value.tab === 'string' && Object.hasOwn(LEGACY_TAB_FILTERS, value.tab)) {
    return {
      ...state,
      streaming: 'any',
      scheduled: 'any',
      unread: 'any',
      idle: 'any',
      statusMode: 'and',
      ...LEGACY_TAB_FILTERS[value.tab as keyof typeof LEGACY_TAB_FILTERS],
    };
  }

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
