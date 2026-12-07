import { expect, it } from 'vitest';
import { wordDiff } from './wordDiff';

it('diffs words rather than matching shared letters, preserving punctuation and whitespace', () => {
  expect(wordDiff('Hi,  friend!', 'Hi,  folks!')).toEqual([
    { kind: 'same', text: 'Hi,  ' },
    { kind: 'removed', text: 'friend' },
    { kind: 'added', text: 'folks' },
    { kind: 'same', text: '!' },
  ]);
});

it.each([
  ['', 'A new line.\n'],
  ['Delete me\t ', ''],
  ['identical text', 'identical text'],
  [' café\n世界!?', 'café\t世界.'],
  ['hi one two three bye', 'hey one four three bye'],
])('round trips both versions of %j → %j', (before, after) => {
  const diff = wordDiff(before, after);
  expect(
    diff
      .filter(({ kind }) => kind !== 'added')
      .map(({ text }) => text)
      .join('')
  ).toBe(before);
  expect(
    diff
      .filter(({ kind }) => kind !== 'removed')
      .map(({ text }) => text)
      .join('')
  ).toBe(after);
  if (before === after) expect(diff).toEqual([{ kind: 'same', text: before }]);
});
