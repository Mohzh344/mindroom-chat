// @vitest-environment jsdom
import { expect, it } from 'vitest';
import {
  captureWidthReflowSession,
  evictOffscreenItemSizes,
  findVisibleBlockInRow,
  solveWidthReflowOffset,
} from './widthReflowAnchor';

const row = (index: number, start: number, size: number) => ({
  key: `ferry-${index}`,
  index,
  start,
  size,
  end: start + size,
});
const measurements = [row(0, 0, 100), row(1, 100, 0), row(2, 100, 900), row(3, 1000, 60)];
const capture = (options: Partial<Parameters<typeof captureWidthReflowSession>[0]>) =>
  captureWidthReflowSession({
    measurements,
    scrollTop: 0,
    scrollHeight: 1500,
    clientHeight: 500,
    listTop: 30,
    headerInset: 20,
    latestAtTop: false,
    ...options,
  });

it.each([
  { latestAtTop: false, scrollTop: 930 },
  { latestAtTop: true, scrollTop: 1 },
])('detects the live end at either edge (%o)', (options) => {
  expect(capture(options)).toEqual({ kind: 'live-end', settled: false });
});

it('prioritizes a connected in-view click over the live end, using the row key', () => {
  const element = { isConnected: true } as Element;
  expect(
    capture({
      scrollTop: 930,
      pendingClickAnchor: {
        element,
        rowKey: 'ferry-2',
        rowIndex: 3,
        viewportY: 100,
        scrollTop: 930,
        scrollHeight: 1500,
      },
    })
  ).toMatchObject({
    kind: 'row',
    key: 'ferry-2',
    index: 2,
    offsetInRow: 900,
    anchorY: 100,
    element,
  });
  expect(
    capture({
      scrollTop: 930,
      pendingClickAnchor: {
        element,
        rowKey: 'ferry-2',
        rowIndex: 3,
        viewportY: -1,
        scrollTop: 930,
        scrollHeight: 1500,
      },
    })
  ).toMatchObject({ kind: 'live-end' });
});

it.each([
  [10, 'ferry-0', 0, 20],
  [110, 'ferry-2', 0, 20], // At the boundary, skipping the hidden row.
  [112, 'ferry-2', 0, 18], // Just inside the row, still hold its start.
  [560, 'ferry-2', 450, 20],
  [810, 'ferry-3', 0, 220], // The next row starts in the readable upper half.
])('picks the right history anchor at scrollTop %d', (scrollTop, key, offsetInRow, anchorY) => {
  expect(capture({ scrollTop })).toMatchObject({ kind: 'row', key, offsetInRow, anchorY });
});

it('uses the physical scroll gap while a history correction is held', () => {
  expect(capture({ scrollTop: 780, holdOffset: 190 })).toMatchObject({
    kind: 'row',
    key: 'ferry-3',
    anchorY: 60,
  });
});

it('solves for a moved key after prepends and does nothing if it was deleted', () => {
  const session = capture({ scrollTop: 560 });
  if (session?.kind !== 'row') throw new Error('Expected a ferry log anchor');
  const moved = [{ ...row(0, 0, 1300), key: session.key }];
  expect(solveWidthReflowOffset(session, moved, 40)).toBe(470);
  expect(solveWidthReflowOffset(session, [row(0, 0, 1300)], 40)).toBeUndefined();
});

it('evicts old sizes only for rows not mounted at the new width', () => {
  const sizes = new Map([
    ['bread', 90],
    ['rolls', 80],
    ['tart', 100],
  ]);
  expect(evictOffscreenItemSizes(sizes, new Map([['rolls', {} as Element]]))).toBe(2);
  expect([...sizes]).toEqual([['rolls', 80]]);
});

it.each([true, false])(
  'skips collapsed blocks, even visible ones (unfolded paragraph present: %s)',
  (unfolded) => {
    const scroller = document.createElement('div');
    const rowEl = document.createElement('div');
    const fold = document.createElement('div');
    fold.dataset.expanded = 'false';
    const first = document.createElement('p');
    first.textContent = 'Check the ferry fenders.';
    const second = document.createElement('p');
    second.textContent = 'Log the tide at the outer pier.';
    const empty = document.createElement('p');
    const outside = document.createElement('p');
    outside.textContent = 'Tie off at the dock.';
    fold.append(first, second);
    rowEl.append(fold, empty);
    if (unfolded) rowEl.append(outside);
    scroller.append(rowEl);
    scroller.getBoundingClientRect = () => new DOMRect(0, 0, 600, 500);
    rowEl.getBoundingClientRect = () => new DOMRect(0, 32, 600, 420);
    fold.getBoundingClientRect = () => new DOMRect(0, 72, 600, 180);
    first.getBoundingClientRect = () => new DOMRect(0, 100, 600, 90);
    second.getBoundingClientRect = () => new DOMRect(0, 205, 600, 40);
    empty.getBoundingClientRect = () => new DOMRect(0, 280, 600, 0);
    outside.getBoundingClientRect = () => new DOMRect(0, 320, 600, 80);

    expect(findVisibleBlockInRow(rowEl, scroller, 120)).toEqual(
      unfolded ? { element: outside, viewportY: 320 } : undefined
    );
  }
);

it.each([
  { open: false, summaryY: 90, anchor: 'answer' },
  { open: false, summaryY: 125, anchor: 'summary' },
  { open: true, summaryY: 90, anchor: 'notes' },
] as const)(
  'anchors to $anchor with details open=$open and summary at $summaryY',
  ({ open, summaryY, anchor }) => {
    const scroller = document.createElement('div');
    const rowEl = document.createElement('div');
    const details = document.createElement('details');
    details.open = open;
    const summary = document.createElement('summary');
    const block = (text: string, top: number) => {
      const p = document.createElement('p');
      p.textContent = text;
      p.getBoundingClientRect = () => new DOMRect(0, top, 600, 22);
      return p;
    };
    const blocks = {
      summary: block('Harbor log', summaryY),
      notes: block('Record the depth at the wooden pier.', 150),
      answer: block('The ferry leaves from the outer dock.', 240),
    };
    summary.append(blocks.summary);
    details.append(summary, blocks.notes);
    rowEl.append(details, blocks.answer);
    scroller.append(rowEl);
    scroller.getBoundingClientRect = rowEl.getBoundingClientRect = () =>
      new DOMRect(0, 0, 600, 500);

    const expected = blocks[anchor];
    expect(findVisibleBlockInRow(rowEl, scroller, 120)).toEqual({
      element: expected,
      viewportY: expected.getBoundingClientRect().top,
    });
  }
);
