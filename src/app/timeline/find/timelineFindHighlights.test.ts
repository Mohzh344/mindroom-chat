// @vitest-environment jsdom
import { MatrixEvent } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import {
  buildTimelineFindIndex,
  timelineFindTermsPattern,
  type TimelineFindOccurrence,
} from './timelineFindIndex';
import {
  clearPaneFindHighlights,
  collectPaneFindRanges,
  scrollActiveRangeIntoView,
  setPaneFindHighlights,
} from './timelineFindHighlights';

const occurrence = (overrides: Partial<TimelineFindOccurrence> = {}): TimelineFindOccurrence => ({
  eventId: '$row',
  field: 'body',
  occurrenceInField: 0,
  occurrenceInEvent: 0,
  ...overrides,
});
const pane = (html: string): HTMLElement => {
  const root = document.createElement('div');
  root.innerHTML = html;
  return root;
};

afterEach(() => {
  clearPaneFindHighlights('main');
  clearPaneFindHighlights('side');
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it('collects matches across inline markup with original text offsets and field ordinals', () => {
  const root = pane(`
    <div data-message-id="$row">
      <span data-find-searchable="sender">Hello</span>
      <div data-find-searchable="body">İ hel<strong>lo</strong> HELLO</div>
      <span data-find-searchable="body">Hello!</span>
    </div>
  `);
  const { all, activeRange } = collectPaneFindRanges(
    root,
    'hello',
    occurrence({ occurrenceInField: 2 })
  );
  expect(all.map(String)).toEqual(['Hello', 'hello', 'HELLO', 'Hello']);
  expect(all[1]?.startOffset).toBe(2);
  expect(all[1]?.endContainer.parentElement?.tagName).toBe('STRONG');
  expect(activeRange).toBe(all[3]);
});

it('indexes and highlights collapsed HTML whitespace and literal code whitespace alike', () => {
  const html =
    '<p>Read the\n<strong>release</strong> checklist</p>' +
    '<p>Approve \n<span>  <b>it</b></span></p><pre><code>one  two\nthree</code></pre>' +
    '<p>Use <code>four  five</code> here</p>';
  const root = pane(
    `<div data-message-id="$row"><div data-find-searchable="body">${html}</div></div>`
  );
  const event = new MatrixEvent({
    event_id: '$row',
    type: 'm.room.message',
    content: {
      msgtype: 'm.text',
      body: 'fallback',
      format: 'org.matrix.custom.html',
      formatted_body: html,
    },
  });
  for (const [query, raw] of [
    ['the release', 'the\nrelease'],
    ['Approve it', 'Approve \n  it'],
    ['one  two\nthree', 'one  two\nthree'],
    ['four  five', 'four  five'],
    ['one two', undefined],
    ['four five', undefined],
  ] as const) {
    const matches = buildTimelineFindIndex([{ event }], query);
    const { all, activeRange } = collectPaneFindRanges(root, query, matches[0]);
    expect(all.map(String)).toEqual(raw ? [raw] : []);
    expect(matches).toHaveLength(all.length);
    expect(activeRange).toBe(all[0] ?? null);
  }
});

it('skips ignored chrome and gives nested fields and rows their own ranges', () => {
  const root = pane(`
    <div data-message-id="$row">
      <div data-find-searchable="body">hit
        <button>hit <span data-find-searchable="body">hit</span></button>
        <span aria-hidden="true">hit</span>
        <div role="toolbar">hit</div>
        <aside data-find-ignore><i data-find-searchable="body">hit</i></aside>
        <span data-find-searchable="transcript">HIT</span>
      </div>
      <div data-message-id="$nested"><span data-find-searchable="body">Hit</span></div>
    </div>
  `);
  const { all, activeRange } = collectPaneFindRanges(
    root,
    'hit',
    occurrence({ field: 'transcript' })
  );
  expect(all.map(String)).toEqual(['hit', 'HIT', 'Hit']);
  expect(activeRange).toBe(all[1]);
});

it('counts closed disclosure matches and opens their ancestors only for an active result', () => {
  const html =
    '<p>needle</p><details><summary>Outer</summary>needle' +
    '<details><summary>Inner</summary><p>needle</p></details></details>';
  const root = pane(
    `<div data-message-id="$row"><div data-find-searchable="body">${html}</div></div>`
  );
  const [outer, inner] = root.querySelectorAll('details');
  if (!outer || !inner) throw new Error('Missing disclosures');
  const event = new MatrixEvent({
    event_id: '$row',
    type: 'm.room.message',
    content: {
      msgtype: 'm.text',
      body: 'fallback',
      format: 'org.matrix.custom.html',
      formatted_body: html,
    },
  });
  const matches = buildTimelineFindIndex([{ event }], 'needle');
  expect(matches).toHaveLength(3);
  const collect = () => collectPaneFindRanges(root, 'needle', matches[2]);
  const { all, activeRange } = collect();
  expect(all).toHaveLength(3);
  expect(activeRange?.startContainer.parentElement?.closest('details')).toBe(inner);
  expect(outer.open).toBe(false);
  expect(inner.open).toBe(false);
  scrollActiveRangeIntoView(activeRange, root);
  expect(outer.open).toBe(true);
  expect(inner.open).toBe(true);

  outer.open = false;
  inner.open = false;
  expect(collect().all.map(String)).toEqual(all.map(String));
  expect(outer.open).toBe(false);
  expect(inner.open).toBe(false);
});

it('separates block text and falls back to the closest range in the requested field or row', () => {
  const root = pane(
    '<div data-message-id="$row"><span data-find-searchable="sender">abc</span>' +
      '<div data-find-searchable="body"><p>abc</p><p>def<br>abc</p></div></div>'
  );
  expect(collectPaneFindRanges(root, 'abcdef', undefined).all).toHaveLength(0);
  expect(collectPaneFindRanges(root, 'abc def abc', undefined).all).toHaveLength(1);
  const { all, activeRange } = collectPaneFindRanges(
    root,
    'abc',
    occurrence({ occurrenceInField: 20 })
  );
  expect(activeRange).toBe(all[2]);
  expect(
    collectPaneFindRanges(root, 'abc', occurrence({ field: 'caption', occurrenceInEvent: 1 }))
      .activeRange?.startContainer.parentElement?.tagName
  ).toBe('P');
  expect(
    collectPaneFindRanges(root, 'abc', occurrence({ eventId: '$unmounted' })).activeRange
  ).toBeNull();
});

it('moves and clears the active-row fallback with no highlight API', () => {
  vi.stubGlobal('CSS', undefined);
  const root = pane('<div data-message-id="$row"></div><div data-message-id="$side"></div>');
  const activeId = () =>
    root.querySelector('[data-find-active-row="true"]')?.getAttribute('data-message-id');
  collectPaneFindRanges(root, 'text', occurrence());
  expect(activeId()).toBe('$row');
  collectPaneFindRanges(root, 'text', occurrence({ eventId: '$side' }));
  expect(activeId()).toBe('$side');
  collectPaneFindRanges(root, '  ', undefined);
  expect(activeId()).toBeUndefined();
});

const fakeHighlightRegistry = () => {
  class FakeHighlight extends Set<Range> {
    constructor(...ranges: Range[]) {
      super(ranges);
    }
  }
  const highlights = new Map<string, FakeHighlight>();
  vi.stubGlobal('CSS', { highlights });
  vi.stubGlobal('Highlight', FakeHighlight);
  return highlights;
};

it('merges the ranges of both panes without clearing or replacing another pane', () => {
  const highlights = fakeHighlightRegistry();
  const one = document.createRange();
  const two = document.createRange();
  const other = document.createRange();
  setPaneFindHighlights('main', [one, two], two);
  setPaneFindHighlights('side', [other], other);
  expect([...(highlights.get('mindroom-find') ?? [])]).toEqual([one, two, other]);
  expect([...(highlights.get('mindroom-find-active') ?? [])]).toEqual([two, other]);
  clearPaneFindHighlights('main');
  expect([...(highlights.get('mindroom-find') ?? [])]).toEqual([other]);
  clearPaneFindHighlights('side');
  expect(highlights.size).toBe(0);
});

it('registers hundreds of thousands of ranges without spreading them as arguments', () => {
  const highlights = fakeHighlightRegistry();
  const repeated = document.createRange();
  const last = document.createRange();
  const ranges = Array<Range>(200_000).fill(repeated);
  ranges.push(last);
  setPaneFindHighlights('main', ranges, last);
  expect([...(highlights.get('mindroom-find') ?? [])]).toEqual([repeated, last]);
});

it('centers the match inside the pane if it would sit under the bar or outside the viewport', () => {
  const root = pane('');
  const range = document.createRange();
  vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 300, 400));
  let rect = new DOMRect(0, 130, 40, 20);
  Object.defineProperty(range, 'getClientRects', { value: () => [rect] });
  root.scrollTop = 600;
  expect(scrollActiveRangeIntoView(range, root)).toBe(true);
  expect(root.scrollTop).toBe(404);
  rect = new DOMRect(0, 300, 40, 20);
  expect(scrollActiveRangeIntoView(range, root)).toBe(false);
  rect = new DOMRect(0, 560, 40, 20);
  expect(scrollActiveRangeIntoView(range, root)).toBe(true);
  expect(root.scrollTop).toBe(638);
});

it('scrolls a match hidden behind the floating composer into the readable timeline', () => {
  const root = pane('');
  root.style.scrollPaddingTop = '96px';
  root.style.scrollPaddingBottom = '170px';
  document.body.append(root);
  vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 300, 400));
  const range = document.createRange();
  Object.defineProperty(range, 'getClientRects', { value: () => [new DOMRect(0, 365, 40, 20)] });
  root.scrollTop = 600;
  expect(scrollActiveRangeIntoView(range, root, 130)).toBe(true);
  expect(root.scrollTop).toBe(695); // Range center (375) to the readable center (280).
});

it('remeasures the active range after scrolling clipped code, leaving the timeline in place', () => {
  const root = pane('<div data-code-block-scroll><code>needle</code></div>');
  const code = root.querySelector<HTMLElement>('[data-code-block-scroll]')!;
  const range = document.createRange();
  range.selectNodeContents(code.querySelector('code')!);
  vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 400, 400));
  vi.spyOn(code, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 250, 200, 200));
  Object.defineProperties(code, { clientWidth: { value: 200 }, clientHeight: { value: 200 } });
  Object.defineProperty(range, 'getClientRects', {
    value: () => [new DOMRect(330 - code.scrollLeft, 660 - code.scrollTop, 40, 20)],
  });
  root.scrollTop = 600;

  expect(scrollActiveRangeIntoView(range, root)).toBe(true);
  expect(code.scrollTop).toBe(320);
  expect(code.scrollLeft).toBe(150);
  expect(root.scrollTop).toBe(600);
  expect(scrollActiveRangeIntoView(range, root)).toBe(false);
});

it('highlights overview titles only in passive mode and ignores the rest of the chip', () => {
  const root = pane(`
    <div data-message-id="$row">
      <span data-find-searchable="body">Alpha (beta)</span>
      <button><span data-find-overview-searchable="true">alpha</span> beta</button>
    </div>
  `);
  const pattern = timelineFindTermsPattern(['alpha', '(beta)'])!;
  const { all, activeRange } = collectPaneFindRanges(root, pattern, undefined, true);
  expect(all.map(String)).toEqual(['Alpha', '(beta)', 'alpha']);
  expect(activeRange).toBeNull();
  expect(collectPaneFindRanges(root, 'alpha', occurrence()).all.map(String)).toEqual(['Alpha']);
});
