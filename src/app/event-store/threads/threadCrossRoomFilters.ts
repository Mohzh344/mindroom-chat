import type { TriState } from './roomThreadOverviewModel';

export type ThreadRecencyWindow = 'today' | '7d' | '30d';
export type DslTextFilter = { value: string; state: Exclude<TriState, 'any'> };

export type CrossRoomThreadFilters = {
  recency?: ThreadRecencyWindow;
  waiting?: TriState;
  dm?: TriState;
  agent?: TriState;
  inTerms?: DslTextFilter[];
  fromTerms?: DslTextFilter[];
};

export const isRestrictedTriState = (value: unknown): value is DslTextFilter['state'] =>
  value === 'include' || value === 'exclude';

/** Terms survive independently of the current catalog. The last occurrence wins. */
export const normalizeThreadTextTerms = (terms: unknown): DslTextFilter[] | undefined => {
  if (!Array.isArray(terms)) return undefined;
  const unique = new Map<string, DslTextFilter>();
  for (const term of terms as unknown[]) {
    if (
      typeof term !== 'object' ||
      term === null ||
      !('value' in term) ||
      typeof term.value !== 'string' ||
      !('state' in term) ||
      !isRestrictedTriState(term.state)
    )
      continue;
    const value = term.value.trim().replace(/\s+/g, ' ');
    if (value) unique.set(value.toLowerCase(), { value, state: term.state });
  }
  return unique.size ? [...unique.values()] : undefined;
};

export const normalizeCrossRoomThreadFilters = (
  value: CrossRoomThreadFilters | Record<string, unknown>
): CrossRoomThreadFilters => {
  const { recency, waiting, dm, agent } = value;
  const inTerms = normalizeThreadTextTerms(value.inTerms);
  const fromTerms = normalizeThreadTextTerms(value.fromTerms);
  return {
    ...(recency === 'today' || recency === '7d' || recency === '30d' ? { recency } : {}),
    ...(isRestrictedTriState(waiting) ? { waiting } : {}),
    ...(isRestrictedTriState(dm) ? { dm } : {}),
    ...(isRestrictedTriState(agent) ? { agent } : {}),
    ...(inTerms ? { inTerms } : {}),
    ...(fromTerms ? { fromTerms } : {}),
  };
};

export const hasCrossRoomSearchFilters = (state: CrossRoomThreadFilters): boolean =>
  isRestrictedTriState(state.waiting) ||
  isRestrictedTriState(state.dm) ||
  Boolean(state.inTerms?.length || state.fromTerms?.length);

export const hasCrossRoomThreadFilters = (state: CrossRoomThreadFilters): boolean =>
  Boolean(state.recency) || isRestrictedTriState(state.agent) || hasCrossRoomSearchFilters(state);
