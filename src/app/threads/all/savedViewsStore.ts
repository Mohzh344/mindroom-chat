import {
  deserializeThreadFilterState,
  serializeThreadFilterState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { randomUuid } from '../../lib/randomUuid';
import {
  getSafeLocalStorage,
  getStorageItemSafe,
  setStorageItemSafe,
} from '../../lib/safeLocalStorage';
import { savedThreadViewsStorageKey } from '../../preferences/accountStorageKeys';

export const MAX_SAVED_THREAD_VIEWS = 30;

export type SavedThreadView = { id: string; name: string; state: ThreadFilterState };

type WriteResult = { status: 'ok'; views: SavedThreadView[] } | { status: 'storageError' };
type SaveResult = WriteResult | { status: 'invalidName' | 'duplicateName' | 'limit' };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const readSavedThreadViews = (userId: string): SavedThreadView[] => {
  const raw = getStorageItemSafe(getSafeLocalStorage(), savedThreadViewsStorageKey(userId));
  if (raw === null) return [];

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!isRecord(value) || value.v !== 1 || !Array.isArray(value.views)) return [];

  const views: SavedThreadView[] = [];
  const seen = new Set<string>();
  for (const view of value.views as unknown[]) {
    if (!isRecord(view)) continue;
    const { id, name, state } = view;
    if (typeof id !== 'string' || !id || seen.has(id)) continue;
    if (typeof name !== 'string' || !name.trim()) continue;
    if (!isRecord(state) || (state.v !== 1 && state.v !== 2)) continue;
    views.push({ id, name: name.trim(), state: deserializeThreadFilterState(state) });
    seen.add(id);
    if (views.length >= MAX_SAVED_THREAD_VIEWS) break;
  }
  return views;
};

const writeSavedThreadViews = (userId: string, views: SavedThreadView[]): WriteResult => {
  const payload = JSON.stringify({
    v: 1,
    views: views.map(({ id, name, state }) => ({
      id,
      name,
      state: serializeThreadFilterState(state),
    })),
  });
  return setStorageItemSafe(getSafeLocalStorage(), savedThreadViewsStorageKey(userId), payload)
    ? { status: 'ok', views }
    : { status: 'storageError' };
};

export const saveThreadView = (
  userId: string,
  name: string,
  state: ThreadFilterState
): SaveResult => {
  const trimmed = name.trim();
  if (!trimmed) return { status: 'invalidName' };
  const views = readSavedThreadViews(userId);
  if (views.some((view) => view.name === trimmed)) return { status: 'duplicateName' };
  if (views.length >= MAX_SAVED_THREAD_VIEWS) return { status: 'limit' };

  // Store a snapshot rather than retaining the live filter's mutable collections.
  const snapshot = deserializeThreadFilterState(serializeThreadFilterState(state));
  return writeSavedThreadViews(userId, [
    ...views,
    { id: randomUuid(), name: trimmed, state: snapshot },
  ]);
};

export const deleteSavedThreadView = (userId: string, id: string): WriteResult => {
  const views = readSavedThreadViews(userId);
  const kept = views.filter((view) => view.id !== id);
  if (kept.length === views.length) return { status: 'ok', views };
  return writeSavedThreadViews(userId, kept);
};
