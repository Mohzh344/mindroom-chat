import type { RoomViewMode } from '../../navigation/roomViewMode';
import {
  AGENT_ONLY_STATUS_KEYS,
  applyParsedThreadFilterQuery,
  parseThreadFilterQuery,
  THREAD_FILTER_KEYS,
  type ThreadFilterDslOptions,
  type ThreadFilterKey,
} from './threadFilterDsl';
import {
  hasCrossRoomSearchFilters,
  isRestrictedTriState,
  normalizeCrossRoomThreadFilters,
  type CrossRoomThreadFilters,
} from './threadCrossRoomFilters';
import {
  hasThreadScopeRules,
  normalizeThreadScope,
  type ThreadScopeRules,
} from './threadFilterScope';
import { createDefaultThreadFilterState } from './threadFilterSerialization';

export { THREAD_FILTER_KEYS, type ThreadFilterKey } from './threadFilterDsl';

export type { ScopeRuleId, ThreadScopeRules } from './threadFilterScope';

export { THREAD_TIME_FILTER_MIN_DAYS, THREAD_TIME_FILTER_MAX_DAYS } from './threadTimeFilter';

export type ThreadTimeFilter =
  { kind: 'within'; days: number } | { kind: 'olderThan'; days: number };

// ─── Tri-state types ─────────────────────────────────────────────────────────

export type TriState = 'any' | 'include' | 'exclude';

export interface ThreadFilterState
  extends CrossRoomThreadFilters, Record<ThreadFilterKey, TriState> {
  /** Personal visibility, separate from status OR. Absent means Hide. */
  ignored?: TriState;
  sortBy: 'natural' | 'lastReply';
  sortDirection: 'asc' | 'desc';
  // Tag filters
  tags: Map<string, TriState>;
  time?: ThreadTimeFilter;
  // Canonical search state. The visible DSL query is derived from the
  // structured filters plus these text fragments.
  freeText: string;
  unsupportedQuery: string;
  // OR/AND mode for status include filters (presets can set 'or')
  statusMode: 'and' | 'or';
  // People filter (user IDs): a thread matches when any of them took part. Absent or empty: all.
  people?: string[];
  // Room scope rules for multi-room thread overviews. Absent or empty: all rooms.
  scope?: ThreadScopeRules;
  /** Only threads for this account. Absent on older filters and presets, meaning off. */
  forMe?: boolean;
}

export type ThreadSortFreezeState = {
  controlSignature: string | null;
  orderedRootIds: string[];
};

export const createDefaultRoomThreadFilterState = (
  viewMode: 'compact' | 'threads' | 'space'
): ThreadFilterState => {
  const state = createDefaultThreadFilterState();
  if (viewMode === 'compact') return { ...state, resolved: 'exclude', snoozed: 'exclude' };
  return viewMode === 'threads' ? { ...state, sortBy: 'natural' } : state;
};

export {
  createDefaultThreadFilterState,
  readThreadFilterState as deserializeThreadFilterState,
  serializeThreadFilterState,
  type SerializedThreadFilterState,
} from './threadFilterSerialization';

export type VisibleThreadRootData = {
  ids: string[];
  indexMap: Map<string, number>;
  bodyMap: Map<string, string>;
};

// ─── Tri-state helpers ───────────────────────────────────────────────────────

export const matchesTriState = (value: boolean, state: TriState): boolean => {
  if (state === 'any') return true;
  return state === 'include' ? value : !value;
};

export const effectiveIgnoredFilter = (state: ThreadFilterState): TriState =>
  state.ignored ?? 'exclude';

export const isIgnoredFilterActive = (state: ThreadFilterState): boolean =>
  effectiveIgnoredFilter(state) !== 'exclude';

export const matchesTagFilters = (
  threadTags: string[],
  tagFilters: Map<string, TriState>
): boolean => {
  for (const [tag, filterState] of tagFilters) {
    if (!matchesTriState(threadTags.includes(tag), filterState)) return false;
  }
  return true;
};

export const hasSearchOnlyThreadFilters = (state: ThreadFilterState): boolean =>
  (state.freeText ?? '').length > 0 ||
  (state.unsupportedQuery ?? '').length > 0 ||
  hasCrossRoomSearchFilters(state);

const hasNonStatusThreadRestrictions = (state: ThreadFilterState): boolean =>
  state.time !== undefined ||
  hasSearchOnlyThreadFilters(state) ||
  (state.people?.length ?? 0) > 0 ||
  hasThreadScopeRules(state.scope) ||
  isRestrictedTriState(state.agent) ||
  state.forMe === true ||
  (state.tags.size > 0 && [...state.tags.values()].some((value) => value !== 'any'));

const hasNonStatusThreadFilters = (state: ThreadFilterState): boolean =>
  isIgnoredFilterActive(state) || hasNonStatusThreadRestrictions(state);

const hasStatusThreadFilters = (state: ThreadFilterState): boolean =>
  THREAD_FILTER_KEYS.some((key) => state[key] !== 'any');

export const hasActiveThreadFilters = (state: ThreadFilterState): boolean =>
  hasStatusThreadFilters(state) || hasNonStatusThreadFilters(state);

/** Show ignored is an active control, not a restriction to matching thread roots. */
export const hasNarrowingThreadFilters = (state: ThreadFilterState): boolean =>
  effectiveIgnoredFilter(state) === 'include' ||
  hasStatusThreadFilters(state) ||
  hasNonStatusThreadRestrictions(state);

/** Whether the reader chose filters other than this view's defaults. */
export const hasChosenThreadFilters = (
  state: ThreadFilterState,
  defaults: ThreadFilterState
): boolean =>
  THREAD_FILTER_KEYS.some((key) => state[key] !== defaults[key]) ||
  hasNonStatusThreadFilters(state);

export const isRoomThreadOverviewActive = (
  threadId: string | undefined,
  state: ThreadFilterState
): boolean => !threadId && (state.sortBy !== 'natural' || hasNarrowingThreadFilters(state));

export const cycleSortMode = (
  state: Pick<ThreadFilterState, 'sortBy' | 'sortDirection'>
): Pick<ThreadFilterState, 'sortBy' | 'sortDirection'> => {
  if (state.sortBy === 'natural') return { sortBy: 'lastReply', sortDirection: 'desc' };
  if (state.sortDirection === 'desc') return { sortBy: 'lastReply', sortDirection: 'asc' };
  return { sortBy: 'natural', sortDirection: 'desc' };
};

export const createThreadSortControlSignature = ({
  state,
  searchQuery,
  viewMode,
}: {
  state: ThreadFilterState;
  searchQuery?: string;
  viewMode?: RoomViewMode;
}): string =>
  JSON.stringify({
    sortBy: state.sortBy,
    sortDirection: state.sortDirection,
    ...Object.fromEntries(THREAD_FILTER_KEYS.map((key) => [key, state[key]])),
    ...(isIgnoredFilterActive(state) ? { ignored: state.ignored } : {}),
    statusMode: state.statusMode,
    time: state.time ? [state.time.kind, state.time.days] : undefined,
    tags: [...state.tags.entries()].sort(([tagA], [tagB]) => tagA.localeCompare(tagB)),
    searchQuery: searchQuery ?? state.freeText ?? '',
    viewMode: viewMode ?? 'threaded',
    ...(state.people?.length ? { people: state.people } : {}),
    scope: normalizeThreadScope(state.scope),
    ...normalizeCrossRoomThreadFilters(state),
    ...(state.forMe ? { forMe: true } : {}),
  });

export const applyFrozenThreadOrder = (
  frozenOrderedIds: string[],
  liveOrderedIds: string[]
): string[] => {
  const live = new Set(liveOrderedIds);
  const retained = frozenOrderedIds.filter((id) => live.has(id));
  const retainedIds = new Set(retained);
  liveOrderedIds.forEach((id) => {
    if (!retainedIds.has(id)) retained.push(id);
  });
  return retained;
};

export const normalizeThreadSearchText = (query: string): string =>
  query.trim().split(/\s+/).filter(Boolean).join(' ');

// ─── Filter update helpers ──────────────────────────────────────────────────────

export const toggleAgentsOnlyFilter = (state: ThreadFilterState): ThreadFilterState => ({
  ...state,
  agent: state.agent === 'include' ? undefined : 'include',
});

export const addTagFilter = (state: ThreadFilterState, tagName: string): ThreadFilterState => {
  if (state.tags.has(tagName)) return state;
  const newTags = new Map(state.tags);
  newTags.set(tagName, 'include');
  return { ...state, tags: newTags };
};

export const removeTagFilter = (state: ThreadFilterState, tagName: string): ThreadFilterState => {
  if (!state.tags.has(tagName)) return state;
  const newTags = new Map(state.tags);
  newTags.delete(tagName);
  return { ...state, tags: newTags };
};

export const collectAvailableRoomTags = (
  tagsMap: Map<string, { tags: Record<string, unknown> | null }>
): string[] => {
  const tagSet = new Set<string>();
  tagsMap.forEach((state) => {
    if (state.tags) {
      Object.keys(state.tags).forEach((tag) => tagSet.add(tag));
    }
  });
  const sorted = [...tagSet];
  sorted.sort();
  return sorted;
};

// ─── Status counts ─────────────────────────────────────────────────────────

export type StatusCounts = Record<ThreadFilterKey, number>;

/** Clears unavailable agent statuses, optionally making a collapsed OR editable. */
export const projectThreadFilterState = (
  state: ThreadFilterState,
  hasMindroomAgents: boolean,
  { normalizeStatusMode = false }: { normalizeStatusMode?: boolean } = {}
): ThreadFilterState => {
  if (hasMindroomAgents) return state;
  const projected = { ...state };
  for (const key of AGENT_ONLY_STATUS_KEYS) projected[key] = 'any';
  if (
    normalizeStatusMode &&
    projected.statusMode === 'or' &&
    THREAD_FILTER_KEYS.filter((key) => projected[key] === 'include').length < 2
  ) {
    projected.statusMode = 'and';
  }
  return projected;
};

/** Applies a raw search query string, parsing DSL tokens only when agent controls are shown. */
export const applyThreadSearchQuery = (
  state: ThreadFilterState,
  query: string,
  hasMindroomAgents: boolean,
  options?: ThreadFilterDslOptions
): ThreadFilterState =>
  hasMindroomAgents || options?.crossRoom
    ? applyParsedThreadFilterQuery(
        state,
        parseThreadFilterQuery(query, { ...options, agentFilters: hasMindroomAgents })
      )
    : {
        ...state,
        // Agentless rooms use ordinary text search. Facets remain independently editable.
        freeText: normalizeThreadSearchText(query),
        unsupportedQuery: '',
      };

/** Whether the overview toolbar shows its "no threads match" empty banner with Reset action. */
export const showsFilteredEmptyState = (
  threadCount: number,
  totalThreadCount: number,
  state: ThreadFilterState
): boolean =>
  threadCount === 0 &&
  (hasThreadScopeRules(state.scope) || (totalThreadCount > 0 && hasActiveThreadFilters(state)));
