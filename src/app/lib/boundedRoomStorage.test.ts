import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadBoundedRoomStorage } from './boundedRoomStorage';

const key = 'cache';
const charLimit = 256 * 1024;
const blobs = new Map<string, string>();
const storage = {
  getItem: (id: string) => blobs.get(id) ?? null,
  setItem: (id: string, value: string) => blobs.set(id, value),
  removeItem: (id: string) => blobs.delete(id),
};
const load = () =>
  loadBoundedRoomStorage(
    key,
    (value) => (typeof value === 'string' ? value : undefined),
    (value) => value.toLowerCase()
  );

beforeEach(() => vi.stubGlobal('localStorage', storage));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  blobs.clear();
});

it('ignores corrupt or oversized blobs and validates each room and its first 256 entries', () => {
  for (const raw of ['{', '{"version":1,"rooms":{"!valid":["ok"]}}'.padEnd(charLimit + 1)]) {
    blobs.set(key, raw);
    expect(load().rooms.size).toBe(0);
  }
  blobs.set(
    key,
    JSON.stringify({
      version: 1,
      rooms: {
        invalid: ['x'],
        ['!'.repeat(1025)]: ['x'],
        '!object': {},
        '!valid': ['first', 'other', 'FIRST', ...Array<null>(253).fill(null), 'too late'],
      },
    })
  );
  expect([...load().rooms]).toEqual([['!valid', ['FIRST', 'other']]]);
});

it('keeps at most 64 rooms and evicts the oldest untouched room', () => {
  const cache = load();
  for (let i = 0; i < 64; i += 1) cache.save(`!room${i}`, ['value']);
  cache.save('!room0', ['value']);
  cache.save('!room64', ['value']);
  expect(cache.rooms.size).toBe(64);
  expect(cache.rooms.has('!room1')).toBe(false);
  expect([...load().rooms.keys()]).toEqual([...cache.rooms.keys()]);
});

it('keeps a contiguous recency window, skipping rooms that cannot fit on their own', () => {
  const cache = load();
  cache.save('!old', ['small']);
  cache.save('!middle', ['🙂'.repeat(80_000)]);
  cache.save('!oversized', ['🙂'.repeat(charLimit / 2)]);
  cache.save('!new', ['🙂'.repeat(80_000)]);
  expect(blobs.get(key)!.length).toBeLessThanOrEqual(charLimit);
  expect([...load().rooms.keys()]).toEqual(['!new']);
});

it('fits two rooms at the exact UTF-16 character limit with one comma', () => {
  const cache = load();
  const overhead = '{"version":1,"rooms":{"!old":["x"],"!new":[""]}}'.length;
  cache.save('!old', ['x']);
  cache.save('!new', ['x'.repeat(charLimit - overhead)]);
  expect(blobs.get(key)).toHaveLength(charLimit);
  expect([...load().rooms.keys()]).toEqual(['!old', '!new']);
});

it('persists a batch of in-place edits once without changing eviction order', () => {
  const cache = load();
  cache.save('!old', ['first', 'FIRST']);
  expect(cache.rooms.get('!old')).toEqual(['FIRST']);
  cache.save('!new', ['second']);
  const write = vi.spyOn(storage, 'setItem');
  cache.rooms.set('!old', ['updated']);
  cache.rooms.set('!new', ['updated']);
  cache.persist(new Set(['!new', '!old']));
  cache.persist(['!old', '!new']);
  expect(write).toHaveBeenCalledOnce();
  expect([...load().rooms]).toEqual([
    ['!old', ['updated']],
    ['!new', ['updated']],
  ]);
});

it('clears the stale blob on write failure, retries, and removes the key when empty', () => {
  const cache = load();
  cache.save('!room', ['old']);
  vi.spyOn(storage, 'setItem').mockImplementationOnce(() => {
    throw new Error('quota');
  });
  cache.save('!room', ['new']);
  expect(blobs.has(key)).toBe(false);
  cache.persist();
  expect(load().rooms.get('!room')).toEqual(['new']);
  cache.save('!room', []);
  expect(storage.getItem(key)).toBeNull();
});
