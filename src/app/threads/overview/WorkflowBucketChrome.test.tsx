// @vitest-environment jsdom
import { cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CompactSectionHeader } from './CompactSectionHeader';
import type { CompactThreadSectionId } from './compactThreadSections';
import { useWorkflowBucketMotion } from './WorkflowBucketChrome';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'bn' }, t: (key: string) => key }),
}));

const scope = '!room|group|filter';
const props = (count: number, countsSettled = true, scopeKey = scope) => ({
  scopeKey,
  counts: new Map<CompactThreadSectionId, number>([
    ['needsYou', count],
    ['working', count],
  ]),
  countsSettled,
});

beforeEach(() => vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible'));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const setup = (initialProps = props(0)) => {
  const { rerender, result } = renderHook(useWorkflowBucketMotion, { initialProps });
  return { rerender, needsYou: () => result.current.get('needsYou') };
};

describe('useWorkflowBucketMotion', () => {
  it('takes initial, unsettled and first settled counts silently', () => {
    const { needsYou, rerender } = setup(props(1, false));
    expect(needsYou()).toEqual({ count: 1, turn: 0 });
    rerender(props(4, false));
    expect(needsYou()).toEqual({ count: 4, turn: 0 });
    rerender(props(6));
    expect(needsYou()).toEqual({ count: 6, turn: 0 });
    rerender(props(7));
    expect(needsYou()).toEqual({ count: 7, prevCount: 6, turn: 1 });
    rerender(props(10, false));
    expect(needsYou()).toEqual({ count: 10, turn: 0 });
  });

  it.each(['!another|group|filter', '!room|columns|filter', '!room|group|another'])(
    'resets the baseline when switching to %s',
    (nextScope) => {
      const { needsYou, rerender } = setup();
      rerender(props(1));
      expect(needsYou()).toEqual({ count: 1, prevCount: 0, turn: 1 });
      rerender(props(13, true, nextScope));
      expect(needsYou()).toEqual({ count: 13, turn: 0 });
      rerender(props(14, true, nextScope));
      expect(needsYou()).toEqual({ count: 14, prevCount: 13, turn: 1 });
    }
  );

  it('keeps a transition until the count changes again, without replaying it', () => {
    const { needsYou, rerender } = setup(props(3));
    rerender(props(2));
    const down = needsYou();
    expect(down).toEqual({ count: 2, prevCount: 3, turn: 1 });
    rerender(props(2));
    expect(needsYou()).toBe(down);
    rerender(props(4));
    expect(needsYou()).toEqual({ count: 4, prevCount: 2, turn: 2 });
  });

  it('updates without motion when reduced motion is preferred', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const { needsYou, rerender } = setup();
    rerender(props(1));
    expect(needsYou()).toEqual({ count: 1, turn: 0 });
  });
});

function Headers({ count }: { count: number }) {
  const motion = useWorkflowBucketMotion(props(count));
  return (
    <>
      <CompactSectionHeader
        id="needsYou"
        count={count}
        closed={false}
        onToggle={() => {}}
        motion={motion}
      />
      <CompactSectionHeader
        id="working"
        count={count}
        closed={false}
        onToggle={() => {}}
        motion={motion}
      />
    </>
  );
}

it('sizes workflow glyphs in rem for Page Zoom', () => {
  render(<Headers count={1} />);
  const button = screen.getByRole('button', { name: 'thread.workflow.needsYou · ১' });
  const glyph = button.querySelector<SVGSVGElement>('[data-workflow-bucket-icon] svg');
  expect(glyph?.style.width).toBe('1rem');
  expect(glyph?.style.height).toBe('1rem');
});

it('renders one accessible localized count, pings just Needs you on growth, and reuses the animation nodes until the next transition', () => {
  const { container, rerender } = render(<Headers count={0} />);
  rerender(<Headers count={1} />);
  const button = screen.getByRole('button', { name: 'thread.workflow.needsYou · ১' });
  const count = button.querySelector('[data-roll="up"]')!;
  const departing = count.querySelector('[aria-hidden="true"]')!;
  expect(departing.textContent).toBe('০');
  expect(count.querySelector(':not([aria-hidden])')?.textContent).toBe('১');
  const glyph = button.querySelector('[data-gesture] svg');
  expect(glyph).not.toBeNull();
  expect(container.querySelectorAll('[data-workflow-ping]')).toHaveLength(1);
  expect(button.querySelector('[data-workflow-ping]')).not.toBeNull();

  rerender(<Headers count={1} />);
  expect(button.querySelector('[data-gesture] svg')).toBe(glyph);
  rerender(<Headers count={2} />);
  expect(button.querySelector('[data-gesture] svg')).not.toBe(glyph);
  rerender(<Headers count={1} />);
  expect(button.querySelector('[data-roll="down"]')).not.toBeNull();
  expect(container.querySelector('[data-gesture], [data-workflow-ping]')).toBeNull();
});
