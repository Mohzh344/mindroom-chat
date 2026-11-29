import { createStore } from 'jotai';
import { expect, it } from 'vitest';
import {
  MAX_IGNORED_THREADS,
  effectiveIgnoredThreadsAtom,
  ignoreThread,
  ignoredThreadsAccountAtom,
  mergeIgnoredThreads,
  pendingIgnoredThreadsAtom,
  readIgnoredThreads,
  unignoreThread,
} from './roamingIgnoredThreads';

const userId = '@gardener:example.org';
const garden = '!garden:example.org';
const bakery = '!bakery:example.org';
const entry = { ignored_at: 100, watermark_ts: 50 };

it('sanitizes V1 IDs and timestamps, preserves unknown top-level data, and refuses a newer version', () => {
  const content = {
    version: 1,
    extension: { workshop: true },
    rooms: {
      garden: { $beds: entry },
      [garden]: {
        compost: entry,
        $empty: null,
        $soil: { ...entry, description: 'Potting soil' },
        $tools: { ignored_at: Infinity, watermark_ts: 50 },
        $seeds: { ignored_at: 100, watermark_ts: 0 },
      },
      [bakery]: [],
    },
  };
  expect(readIgnoredThreads(content)).toEqual({ [garden]: { $soil: entry } });
  expect(
    mergeIgnoredThreads(content, { [garden]: { $soil: null }, [bakery]: { $bread: entry } })
  ).toEqual({
    version: 1,
    extension: { workshop: true },
    rooms: { [bakery]: { $bread: entry } },
  });
  expect(readIgnoredThreads({ ...content, version: 2 })).toEqual({});
  expect(mergeIgnoredThreads({ ...content, version: 2 }, {})).toBeUndefined();
});

it('caps by newest choice then room and root IDs, after applying deletions', () => {
  const newer = Object.fromEntries(
    Array.from({ length: MAX_IGNORED_THREADS - 1 }, (_, i) => [
      `$bed-${i}`,
      { ...entry, ignored_at: 200 },
    ])
  );
  const raw = {
    version: 1,
    rooms: { [garden]: { ...newer, $soil: entry }, [bakery]: { $rye: entry, $loaf: entry } },
  };
  expect(readIgnoredThreads(raw)).toEqual({ [garden]: newer, [bakery]: { $loaf: entry } });
  const after = mergeIgnoredThreads(raw, { [garden]: { '$bed-0': null } });
  expect(readIgnoredThreads(after)[bakery]).toEqual({ $loaf: entry, $rye: entry });
});

it('shares unchanged room maps through optimistic edits and echoes, with no empty rooms', () => {
  const store = createStore();
  const synced = { [garden]: { $soil: entry }, [bakery]: { $bread: entry } };
  expect(ignoreThread(store, garden, '$soil', entry)).toBe(false);
  store.set(ignoredThreadsAccountAtom, { userId, rooms: synced });
  store.set(pendingIgnoredThreadsAtom, { userId, deviceId: 'garden', edits: {} });
  const before = store.get(effectiveIgnoredThreadsAtom);
  unignoreThread(store, garden, '$soil');
  expect(store.get(pendingIgnoredThreadsAtom)?.edits).toEqual({ [garden]: { $soil: null } });
  expect(store.get(effectiveIgnoredThreadsAtom)).toEqual({ [bakery]: { $bread: entry } });
  expect(ignoreThread(store, garden, '$soil', entry)).toBe(true);
  expect(ignoreThread(store, garden, '$soil', entry)).toBe(false);
  expect(store.get(pendingIgnoredThreadsAtom)?.edits).toEqual({});
  store.set(ignoredThreadsAccountAtom, {
    userId,
    rooms: { [garden]: { $tools: entry }, [bakery]: { $bread: { ...entry } } },
  });
  expect(store.get(effectiveIgnoredThreadsAtom)[bakery]).toBe(before[bakery]);
  store.set(ignoredThreadsAccountAtom, undefined);
  expect(store.get(effectiveIgnoredThreadsAtom)).toEqual({});
});
