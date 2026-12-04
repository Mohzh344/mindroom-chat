import { atom, useAtomValue, useStore } from 'jotai';
import { isRecord } from '../../lib/isRecord';
import { randomUuid } from '../../lib/randomUuid';
import { getLocalStorageItem } from '../../lib/state/atomWithLocalStorage';
import { AccountDataEvent } from '../../matrix/types/accountData';
import { savedThreadViewsStorageKey } from '../../preferences/accountStorageKeys';
import { listedThreadFilterState } from '../timeline/roomTimelineViewState';
import {
  createDefaultThreadFilterState,
  deserializeThreadFilterState,
  hasChosenThreadFilters,
  projectThreadFilterState,
  serializeThreadFilterState,
  type SerializedThreadFilterState,
  type ThreadFilterState,
} from './roomThreadOverviewModel';
import { hasCrossRoomSearchFilters, isRestrictedTriState } from './threadCrossRoomFilters';
import { hasThreadScopeRules } from './threadFilterScope';

export const SAVED_THREAD_VIEWS_EVENT_TYPE = AccountDataEvent.MindroomClientSavedThreadViews;
export const SAVED_THREAD_VIEWS_VERSION = 1;
export const MAX_SAVED_THREAD_VIEWS = 30;
export const MAX_SAVED_THREAD_VIEW_NAME_LENGTH = 80;

type Edit = StoredSavedThreadView | null;
export type StoredSavedThreadView = {
  name: string;
  state: SerializedThreadFilterState;
  created_at: number;
  updated_at: number;
};
export type SavedThreadViewsMap = Record<string, StoredSavedThreadView>;
export type SavedThreadViewEdits = Record<string, Edit>;
export type SavedThreadView = {
  id: string;
  name: string;
  state: ThreadFilterState;
  createdAt: number;
  updatedAt: number;
};
type Store = ReturnType<typeof useStore>;
export const savedThreadViewsAccountAtom = atom<{
  userId: string;
  views: SavedThreadViewsMap;
  legacyViews: SavedThreadViewsMap;
  replacePending?: (edits: SavedThreadViewEdits) => boolean;
} | null>(null);
type Pending = { userId: string; deviceId: string; edits: SavedThreadViewEdits };
export const pendingSavedThreadViewsAtom = atom<Pending | undefined>(undefined);

const compare = (a: string, b: string) => (a < b ? -1 : Number(a > b));
const validId = (id: unknown): id is string => typeof id === 'string' && !!id && !/\s/.test(id);
const isStamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;
const readEntry = (value: unknown, legacy = false): StoredSavedThreadView | undefined => {
  if (!isRecord(value)) return undefined;
  const { state, created_at, updated_at } = value;
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  if (!name || (!legacy && name.length > MAX_SAVED_THREAD_VIEW_NAME_LENGTH)) return undefined;
  if (!isRecord(state) || (state.v !== 1 && state.v !== 2)) return undefined;
  if (!isStamp(created_at) || !isStamp(updated_at)) return undefined;
  const snapshot = serializeThreadFilterState(deserializeThreadFilterState(state));
  return { name, state: snapshot, created_at, updated_at };
};

export const readSavedThreadViewEdits = (views: unknown): SavedThreadViewEdits => {
  if (!isRecord(views)) return {};
  const entries = Object.entries(views).flatMap(([id, value]) => {
    const edit = value === null ? null : readEntry(value);
    return validId(id) && edit !== undefined ? [[id, edit] as const] : [];
  });
  return Object.fromEntries(entries);
};

export const capSavedThreadViews = (
  edits: SavedThreadViewEdits,
  limit = MAX_SAVED_THREAD_VIEWS
): [string, StoredSavedThreadView][] =>
  Object.entries(edits)
    .filter((entry): entry is [string, StoredSavedThreadView] => entry[1] !== null)
    .sort(
      ([aId, a], [bId, b]) =>
        b.updated_at - a.updated_at || b.created_at - a.created_at || compare(aId, bId)
    )
    .slice(0, limit);
export const mergeSavedThreadViews = (content: unknown, edits: SavedThreadViewEdits) => {
  const stored = isRecord(content) ? content : {};
  const { version } = stored;
  if (typeof version === 'number' && version > SAVED_THREAD_VIEWS_VERSION) return undefined;
  const base = version === SAVED_THREAD_VIEWS_VERSION ? readSavedThreadViewEdits(stored.views) : {};
  return {
    ...stored,
    version: SAVED_THREAD_VIEWS_VERSION,
    views: Object.fromEntries(capSavedThreadViews({ ...base, ...edits })),
  };
};
export const readSavedThreadViews = (content: unknown) =>
  mergeSavedThreadViews(content, {})?.views ?? {};

const clipName = (name: string, max: number) => {
  // Don't cut between the two UTF-16 units of a supplementary character.
  const last = name.codePointAt(max - 1) ?? 0;
  return name.slice(0, last > 0xffff ? max - 1 : max).trimEnd();
};
export const loadLegacySavedThreadViews = (userId: string): SavedThreadViewsMap => {
  const value = getLocalStorageItem<unknown>(savedThreadViewsStorageKey(userId), null);
  if (!isRecord(value) || value.v !== 1 || !Array.isArray(value.views)) return {};
  const entries = new Map<string, StoredSavedThreadView>();
  for (const row of value.views as unknown[]) {
    if (!isRecord(row) || !validId(row.id) || entries.has(row.id)) continue;
    const stamp = isStamp(row.created_at) ? row.created_at : entries.size + 1;
    const entry = readEntry({ ...row, created_at: stamp, updated_at: stamp }, true);
    if (entry) entries.set(row.id, entry);
  }
  const limit = MAX_SAVED_THREAD_VIEW_NAME_LENGTH;
  const names = new Set([...entries.values()].map(({ name }) => name.toLowerCase()));
  for (const entry of entries.values()) {
    if (entry.name.length <= limit) continue;
    let shortened = clipName(entry.name, limit);
    for (let i = 2; names.has(shortened.toLowerCase()); i++) {
      const suffix = ` (${i})`;
      shortened = clipName(entry.name, limit - suffix.length) + suffix;
    }
    entry.name = shortened;
    names.add(shortened.toLowerCase());
  }
  return Object.fromEntries(entries);
};

const toView = (id: string, row: StoredSavedThreadView): SavedThreadView => ({
  id,
  name: row.name,
  state: deserializeThreadFilterState(row.state),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});
export const effectiveSavedThreadViewsAtom = atom((get) => {
  const account = get(savedThreadViewsAccountAtom);
  const pending = get(pendingSavedThreadViewsAtom);
  if (!account) return [];
  const edits = pending?.userId === account.userId ? pending.edits : {};
  const known = { ...account.views, ...edits };
  const synced = capSavedThreadViews(known);
  const legacy = Object.fromEntries(
    Object.entries(account.legacyViews).filter(([id]) => !Object.hasOwn(known, id))
  );
  return [...synced, ...capSavedThreadViews(legacy, MAX_SAVED_THREAD_VIEWS - synced.length)]
    .sort(([aId, a], [bId, b]) => a.created_at - b.created_at || compare(aId, bId))
    .map(([id, row]) => toView(id, row));
});

const editFor = (store: Store) => {
  const account = store.get(savedThreadViewsAccountAtom);
  const pending = store.get(pendingSavedThreadViewsAtom);
  if (!account || pending?.userId !== account.userId) return undefined;
  return (id: string, edit: Edit) => {
    const edits = { ...pending.edits, [id]: edit };
    if (account.replacePending) return account.replacePending(edits);
    store.set(pendingSavedThreadViewsAtom, { ...pending, edits });
    return true;
  };
};

type NameError = 'empty' | 'tooLong' | 'duplicateName';
type Result<Reason> = { ok: true; view: SavedThreadView } | { ok: false; reason: Reason };
export type SaveSavedViewResult = Result<NameError | 'limit' | 'unavailable'>;
export type RenameSavedViewResult = Result<NameError | 'notFound' | 'unavailable'>;
export type DeleteSavedViewResult = { ok: true } | { ok: false; reason: 'storage' | 'unavailable' };
const unavailable = { ok: false, reason: 'unavailable' } as const;
function writeView(store: Store, name: string, filter: ThreadFilterState): SaveSavedViewResult;
function writeView(store: Store, name: string, id: string): RenameSavedViewResult;
function writeView(store: Store, name: string, source: ThreadFilterState | string) {
  const edit = editFor(store);
  if (!edit) return unavailable;
  const views = store.get(effectiveSavedThreadViewsAtom);
  const view = typeof source === 'string' ? views.find(({ id }) => id === source) : undefined;
  const state = typeof source === 'string' ? view?.state : source;
  if (!state) return { ok: false, reason: 'notFound' } as const;
  const trimmed = name.trim();
  if (view?.name === trimmed) return { ok: true, view } as const;
  if (!trimmed) return { ok: false, reason: 'empty' } as const;
  if (trimmed.length > MAX_SAVED_THREAD_VIEW_NAME_LENGTH)
    return { ok: false, reason: 'tooLong' } as const;
  if (views.some(({ id, name }) => id !== view?.id && name.toLowerCase() === trimmed.toLowerCase()))
    return { ok: false, reason: 'duplicateName' } as const;
  if (!view && views.length >= MAX_SAVED_THREAD_VIEWS)
    return { ok: false, reason: 'limit' } as const;
  const id = view?.id ?? randomUuid();
  const previousStamp = view
    ? view.updatedAt
    : Math.max(0, ...views.map(({ createdAt }) => createdAt));
  const stamp = Math.max(Date.now(), previousStamp + 1);
  const snapshot = serializeThreadFilterState(state);
  if (state.time) snapshot.time = { kind: state.time.kind, days: state.time.days };
  const row = {
    name: trimmed,
    state: snapshot,
    created_at: view?.createdAt ?? stamp,
    updated_at: stamp,
  };
  return edit(id, row) ? ({ ok: true, view: toView(id, row) } as const) : unavailable;
}
export const saveSavedThreadView = (store: Store, name: string, state: ThreadFilterState) =>
  writeView(store, name, state);
export const renameSavedThreadView = (store: Store, id: string, name: string) =>
  writeView(store, name, id);
export const deleteSavedThreadView = (store: Store, id: string): DeleteSavedViewResult => {
  const edit = editFor(store);
  if (!edit) return unavailable;
  // A save may already be in flight. The binding clears deletes when absence is confirmed.
  return !store.get(effectiveSavedThreadViewsAtom).some((view) => view.id === id) || edit(id, null)
    ? { ok: true }
    : { ok: false, reason: 'storage' };
};

export const useSavedThreadViews = () => {
  const store = useStore();
  return {
    views: useAtomValue(effectiveSavedThreadViewsAtom),
    saveView: (name: string, state: ThreadFilterState) => saveSavedThreadView(store, name, state),
    renameView: (id: string, name: string) => renameSavedThreadView(store, id, name),
    deleteView: (id: string) => deleteSavedThreadView(store, id),
  };
};

const hasFiltersUnavailableInRoom = (state: ThreadFilterState, hasMindroomAgents: boolean) =>
  hasThreadScopeRules(state.scope) ||
  (!hasMindroomAgents && isRestrictedTriState(state.agent)) ||
  hasCrossRoomSearchFilters(state);
export const stripCrossRoomFilters = (
  filter: ThreadFilterState,
  hasMindroomAgents: boolean
): ThreadFilterState => {
  const { scope, waiting, dm, agent, inTerms, fromTerms, ...state } = filter;
  return hasMindroomAgents && agent !== undefined ? { ...state, agent } : state;
};
export const isCrossRoomOnlySavedView = (
  view: SavedThreadView,
  roomDefaults: ThreadFilterState,
  hasMindroomAgents: boolean
) => {
  if (!hasFiltersUnavailableInRoom(view.state, hasMindroomAgents)) return false;
  const stripped = stripCrossRoomFilters(view.state, hasMindroomAgents);
  // All Threads and Compact List have different visibility defaults.
  return (
    !hasChosenThreadFilters(stripped, roomDefaults) ||
    !hasChosenThreadFilters(stripped, createDefaultThreadFilterState())
  );
};

type MatchContext = { grouped: boolean; hasMindroomAgents: boolean };
const projectForMatch = (state: ThreadFilterState, { grouped, hasMindroomAgents }: MatchContext) =>
  listedThreadFilterState(projectThreadFilterState(state, hasMindroomAgents), grouped);
export const serializedFilterMatchKey = (state: SerializedThreadFilterState) => {
  const { sortBy, sortDirection, forMe, time, tags, inTerms, fromTerms, ...filters } = state;
  const ordered = (terms: typeof inTerms) =>
    terms?.slice().sort((a, b) => compare(a.value, b.value));
  return JSON.stringify({
    ...filters,
    forMe: Boolean(forMe),
    time: time && [time.kind, time.days],
    tags: Object.entries(tags).sort(([a], [b]) => compare(a, b)),
    inTerms: ordered(inTerms),
    fromTerms: ordered(fromTerms),
  });
};
export const canonicalFilterMatchKey = (state: ThreadFilterState, context: MatchContext) =>
  serializedFilterMatchKey(serializeThreadFilterState(projectForMatch(state, context)));
export const findMatchingSavedView = (
  views: readonly SavedThreadView[],
  state: ThreadFilterState,
  defaults: ThreadFilterState,
  context: MatchContext
): SavedThreadView | undefined => {
  const projected = projectForMatch(state, context);
  if (!hasChosenThreadFilters(projected, projectForMatch(defaults, context))) return undefined;
  const key = serializedFilterMatchKey(serializeThreadFilterState(projected));
  let fallback: SavedThreadView | undefined;
  for (const view of views) {
    if (canonicalFilterMatchKey(view.state, context) !== key) continue;
    if (view.state.sortBy === state.sortBy && view.state.sortDirection === state.sortDirection)
      return view;
    fallback ??= view;
  }
  return fallback;
};
