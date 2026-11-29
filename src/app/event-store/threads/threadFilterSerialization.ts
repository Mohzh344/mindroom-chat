import { isRecord } from '../../lib/isRecord';
import type { ThreadFilterState, ThreadTimeFilter, TriState } from './roomThreadOverviewModel';
import { isThreadTimeFilterDays } from './threadTimeFilter';
import {
  applyParsedThreadFilterQuery,
  parseThreadFilterQuery,
  THREAD_FILTER_KEYS,
  type ThreadFilterKey,
} from './threadFilterDsl';
import { normalizeThreadScope, type ThreadScopeRules } from './threadFilterScope';
import {
  isRestrictedTriState,
  normalizeCrossRoomThreadFilters,
  type CrossRoomThreadFilters,
} from './threadCrossRoomFilters';

export interface SerializedThreadFilterState
  extends CrossRoomThreadFilters, Record<ThreadFilterKey, TriState> {
  time?: ThreadTimeFilter;
  v: 2;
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

const DEFAULT_SORT_BY = 'lastReply';

export const createDefaultThreadFilterState = (): ThreadFilterState => ({
  resolved: 'any',
  snoozed: 'any',
  streaming: 'any',
  scheduled: 'any',
  unread: 'any',
  idle: 'any',
  sortBy: DEFAULT_SORT_BY,
  sortDirection: 'desc',
  tags: new Map(),
  freeText: '',
  unsupportedQuery: '',
  statusMode: 'and',
  forMe: false,
});

export const isStoredThreadFilterState = (
  value: unknown
): value is Record<string, unknown> & { v: 1 | 2 } =>
  isRecord(value) && (value.v === 1 || value.v === 2);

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
  value === 'any' || isRestrictedTriState(value);

const normalizeTags = (entries: [string, unknown][]) =>
  entries
    .filter((entry): entry is [string, Exclude<TriState, 'any'>] => isRestrictedTriState(entry[1]))
    .sort(([tagA], [tagB]) => tagA.localeCompare(tagB));

const isSortBy = (value: unknown): value is ThreadFilterState['sortBy'] =>
  value === 'natural' || value === 'lastReply';

const isSortDirection = (value: unknown): value is ThreadFilterState['sortDirection'] =>
  value === 'asc' || value === 'desc';

const isStatusMode = (value: unknown): value is ThreadFilterState['statusMode'] =>
  value === 'and' || value === 'or';

const normalizeFilterFields = <Tags>(
  value: ThreadFilterState | Record<string, unknown>,
  tags: Tags,
  people: string[],
  fallbackSortBy: ThreadFilterState['sortBy'],
  legacyRooms?: unknown
) => {
  const statuses = Object.fromEntries<TriState>(
    THREAD_FILTER_KEYS.map((key) => {
      const status = value[key];
      // A state stored before snoozing existed hides snoozed threads.
      return [key, isTriState(status) ? status : key === 'snoozed' ? 'exclude' : 'any'] as const;
    })
  ) as Record<ThreadFilterKey, TriState>;
  const sortBy = isSortBy(value.sortBy) ? value.sortBy : fallbackSortBy;
  const scope = normalizeThreadScope(value.scope, legacyRooms);
  return {
    ...statuses,
    ...(value.ignored === 'any' || value.ignored === 'include' ? { ignored: value.ignored } : {}),
    sortBy,
    sortDirection:
      sortBy === 'lastReply' && isSortDirection(value.sortDirection) ? value.sortDirection : 'desc',
    tags,
    freeText: typeof value.freeText === 'string' ? value.freeText : '',
    unsupportedQuery: typeof value.unsupportedQuery === 'string' ? value.unsupportedQuery : '',
    statusMode: isStatusMode(value.statusMode) ? value.statusMode : 'and',
    ...(people.length > 0 ? { people } : {}),
    ...(scope ? { scope } : {}),
    ...normalizeCrossRoomThreadFilters(value),
    ...(typeof value.forMe === 'boolean' ? { forMe: value.forMe } : {}),
  } satisfies Omit<ThreadFilterState, 'tags' | 'time'> & { tags: Tags };
};

export const serializeThreadFilterState = (
  state: ThreadFilterState
): SerializedThreadFilterState => {
  const people = [...new Set(state.people ?? [])].sort();
  const tags = Object.fromEntries(normalizeTags([...state.tags.entries()]));
  return {
    v: 2,
    ...(state.time ? { time: state.time } : {}),
    ...normalizeFilterFields(state, tags, people, 'natural'),
  };
};

export const readThreadFilterState = (value: unknown): ThreadFilterState => {
  if (!isStoredThreadFilterState(value)) return createDefaultThreadFilterState();

  const people = Array.isArray(value.people)
    ? value.people.filter((userId): userId is string => typeof userId === 'string')
    : [];
  const tags = new Map<string, TriState>(
    isRecord(value.tags) ? normalizeTags(Object.entries(value.tags)) : []
  );
  const time = readTimeFilter(value.time, value.recency);
  const state: ThreadFilterState = {
    ...(time ? { time } : {}),
    ...normalizeFilterFields(value, tags, people, DEFAULT_SORT_BY, value.rooms),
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
