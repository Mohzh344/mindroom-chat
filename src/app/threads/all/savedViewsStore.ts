import {
  deserializeThreadFilterState,
  serializeThreadFilterState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { isStoredThreadFilterState } from '../../event-store/threads/threadFilterSerialization';
import { isRecord } from '../../lib/isRecord';
import { randomUuid } from '../../lib/randomUuid';
import { getLocalStorageItem, setLocalStorageItem } from '../../lib/state/atomWithLocalStorage';
import { savedThreadViewsStorageKey } from '../../preferences/accountStorageKeys';

export const MAX_SAVED_THREAD_VIEWS = 30;

export type SavedThreadView = { id: string; name: string; state: ThreadFilterState };

type WriteResult = { status: 'ok'; views: SavedThreadView[] } | { status: 'storageError' };
type SaveResult = WriteResult | { status: 'invalidName' | 'duplicateName' | 'limit' };

export const readSavedThreadViews = (userId: string): SavedThreadView[] => {
  const value = getLocalStorageItem<unknown>(savedThreadViewsStorageKey(userId), null);
  if (!isRecord(value) || value.v !== 1 || !Array.isArray(value.views)) return [];

  const views: SavedThreadView[] = [];
  const seen = new Set<string>();
  for (const view of value.views as unknown[]) {
    if (!isRecord(view)) continue;
    const { id, name, state } = view;
    if (typeof id !== 'string' || !id || seen.has(id)) continue;
    if (typeof name !== 'string' || !name.trim()) continue;
    if (!isStoredThreadFilterState(state)) continue;
    views.push({ id, name: name.trim(), state: deserializeThreadFilterState(state) });
    seen.add(id);
    if (views.length >= MAX_SAVED_THREAD_VIEWS) break;
  }
  return views;
};

const writeSavedThreadViews = (userId: string, views: SavedThreadView[]): WriteResult => {
  const payload = {
    v: 1,
    views: views.map(({ id, name, state }) => ({
      id,
      name,
      state: serializeThreadFilterState(state),
    })),
  };
  return setLocalStorageItem(savedThreadViewsStorageKey(userId), payload)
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
