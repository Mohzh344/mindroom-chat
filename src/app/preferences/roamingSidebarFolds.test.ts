// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { AccountDataEvent } from '../matrix/types/accountData';
import {
  legacyClosedNavCategoriesStorageKey,
  legacyInitializedNavCategoriesStorageKey,
  sidebarFoldsPendingStorageKey,
} from './accountStorageKeys';
import {
  SIDEBAR_FOLDS_EVENT_TYPE,
  SIDEBAR_FOLDS_VERSION,
  clearLegacySidebarFoldsLocalStorage,
  clearSidebarFoldsLocalStorage,
  computeLegacySidebarFoldsMigration,
  forgetOrphanedPendingSidebarFolds,
  loadPendingSidebarFolds,
  loadSidebarFoldsCache,
  mergeSidebarFolds,
  readLegacySidebarFoldsSnapshot,
  readSidebarFolds,
  savePendingSidebarFolds,
  saveSidebarFoldsCache,
} from './roamingSidebarFolds';

const user = '@alice:example.org';
const portUser = '@alice:example.org:8448';
const snoozed = 'mindroom|threads|snoozed';
const later = 'mindroom|threads|later';

it('reads only boolean choices from the current account data schema', () => {
  expect(SIDEBAR_FOLDS_EVENT_TYPE).toBe(AccountDataEvent.MindroomClientSidebarFolds);
  expect(
    readSidebarFolds({ version: SIDEBAR_FOLDS_VERSION, folds: { room: false, dm: true, x: 1 } })
  ).toEqual({ room: false, dm: true });
  for (const content of [undefined, { folds: { dm: true } }, { version: 1, folds: [true] }]) {
    expect(readSidebarFolds(content)).toEqual({});
  }
});

it('reads the old Snoozed ID as Later and prefers a valid canonical value in either order', () => {
  const read = (folds: unknown) => readSidebarFolds({ version: 1, folds });
  expect(read({ [snoozed]: true })).toEqual({ [later]: true });
  expect(read({ [snoozed]: true, [later]: false })).toEqual({ [later]: false });
  expect(read({ [later]: false, [snoozed]: true })).toEqual({ [later]: false });
  expect(read({ [later]: 0, [snoozed]: true })).toEqual({ [later]: true });
});

it('patches current data, retaining unknown top-level fields and other valid folds', () => {
  const stored = { version: 1, folds: { room: true, dm: true, invalid: null }, other: [1] };
  expect(mergeSidebarFolds(stored, { room: false, [snoozed]: true })).toEqual({
    version: 1,
    folds: { room: false, dm: true, [later]: true },
    other: [1],
  });
  expect(mergeSidebarFolds(undefined, { room: true })).toEqual({
    version: 1,
    folds: { room: true },
  });
});

it('reads nothing from later versions and refuses to write over them', () => {
  const future = { version: 2, folds: { dm: true } };
  expect(readSidebarFolds(future)).toEqual({});
  expect(mergeSidebarFolds(future, { dm: false })).toBeUndefined();
});

it('migrates non-default choices not already on the server', () => {
  const defaults = new Set(['untouched', 'expanded', 'serverClosed', later]);
  expect(
    computeLegacySidebarFoldsMigration(
      ['untouched', 'collapsed', 'serverOpen', '__proto__'],
      ['untouched', 'expanded', 'serverClosed', snoozed, 'defaultOpen'],
      defaults,
      { serverOpen: false, serverClosed: true }
    )
  ).toEqual({ collapsed: true, expanded: false, [later]: false, ['__proto__']: true });
  expect(computeLegacySidebarFoldsMigration([], [], defaults, {})).toEqual({});
  expect(
    computeLegacySidebarFoldsMigration([snoozed], [], new Set(), { [later]: false })
  ).toEqual({});
  expect(computeLegacySidebarFoldsMigration([snoozed], [later], defaults, {})).toEqual({
    [later]: false,
  });
});

it('preserves explicitly expanded Home spaces regardless of defaults unless the server has a choice', () => {
  const local = 'home|space|!local';
  const server = 'home|space|!server';
  expect(
    computeLegacySidebarFoldsMigration([], [local, server], new Set(), { [server]: true })
  ).toEqual({ [local]: false });
});

afterEach(() => localStorage.clear());

it('isolates cache and pending maps, validates storage, and removes empty pending edits', () => {
  const pendingKey = sidebarFoldsPendingStorageKey(user, 'A');
  saveSidebarFoldsCache(user, { room: true });
  savePendingSidebarFolds(user, 'A', { room: false });
  expect(loadSidebarFoldsCache(user)).toEqual({ room: true });
  expect(loadSidebarFoldsCache(portUser)).toEqual({});
  expect(loadPendingSidebarFolds(user, 'A')).toEqual({ room: false });
  expect(loadPendingSidebarFolds(user, 'B')).toEqual({});
  localStorage.setItem(pendingKey, JSON.stringify({ [snoozed]: true, room: 'false' }));
  expect(loadPendingSidebarFolds(user, 'A')).toEqual({ [later]: true });
  localStorage.setItem(pendingKey, '{not json');
  expect(loadPendingSidebarFolds(user, 'A')).toEqual({});
  savePendingSidebarFolds(user, 'A', {});
  expect(localStorage.getItem(pendingKey)).toBeNull();
});

it('clears account and orphaned keys but keeps exact matches, even with overlapping prefixes', () => {
  saveSidebarFoldsCache(user, { room: false });
  saveSidebarFoldsCache(portUser, { room: true });
  savePendingSidebarFolds(user, 'A', { room: false });
  savePendingSidebarFolds(portUser, 'B', { room: true });
  const keep = [sidebarFoldsPendingStorageKey(portUser, 'B')];

  clearSidebarFoldsLocalStorage(user, keep);
  expect(loadSidebarFoldsCache(user)).toEqual({});
  expect(loadPendingSidebarFolds(user, 'A')).toEqual({});
  savePendingSidebarFolds(user, 'OLD', { room: false });
  forgetOrphanedPendingSidebarFolds(keep);
  expect(loadPendingSidebarFolds(user, 'OLD')).toEqual({});
  expect(loadPendingSidebarFolds(portUser, 'B')).toEqual({ room: true });
  expect(loadSidebarFoldsCache(portUser)).toEqual({ room: true });
});

it('snapshots original legacy IDs without writing and clears only the exact keys', () => {
  const closedKey = legacyClosedNavCategoriesStorageKey(user);
  const initializedKey = legacyInitializedNavCategoriesStorageKey(user);
  const portKey = legacyClosedNavCategoriesStorageKey(portUser);
  const raw = JSON.stringify([snoozed, false]);
  localStorage.setItem(closedKey, raw);
  localStorage.setItem(initializedKey, JSON.stringify([later]));
  localStorage.setItem(portKey, raw);

  expect(readLegacySidebarFoldsSnapshot(user)).toEqual({ closed: [snoozed], initialized: [later] });
  expect(localStorage.getItem(closedKey)).toBe(raw);
  clearLegacySidebarFoldsLocalStorage(user);
  expect(readLegacySidebarFoldsSnapshot(user)).toEqual({ closed: [], initialized: [] });
  expect(localStorage.getItem(portKey)).toBe(raw);
});
