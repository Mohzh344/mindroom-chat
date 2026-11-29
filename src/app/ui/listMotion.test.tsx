// @vitest-environment jsdom
import { useRef } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ROW_HEIGHT, ROW_WIDTH, standInForListMotion } from './__tests__/listMotionStandIn';
import { LONGEST_PLAY_MS, MOST_ROWS_IN_MOTION, useListMotion } from './listMotion';

function List({ order, pinned = [] }: { order: string[]; pinned?: string[] }) {
  const ref = useRef<HTMLDivElement>(null);
  const motion = useListMotion(ref, [pinned.join(','), order.join(',')].join('|'));
  const item = (key: string) => (
    <div key={key} data-motion-row={key}>
      <span>{key}</span>
    </div>
  );
  return (
    <div ref={ref} data-testid="list">
      {motion}
      {pinned.length > 0 && <section>{pinned.map(item)}</section>}
      {order.filter((key) => !pinned.includes(key)).map(item)}
    </div>
  );
}

let motion: ReturnType<typeof standInForListMotion>;
const list = () => screen.getByTestId('list');
const row = (key: string) => list().querySelector<HTMLElement>(`[data-motion-row="${key}"]`)!;
const rows = (count: number) => Array.from({ length: count }, (_, index) => `row${index}`);
const transition = (target: Element, type: string, propertyName: string) =>
  target.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { propertyName }));

// jsdom doesn't paint the first frame: take a copy of the inline styles at the style flush.
const observeStarts = () => {
  const container = list();
  const computed = window.getComputedStyle.bind(window);
  const frames: Record<string, { translate: string; opacity: string; scale: string }>[] = [];
  vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
    frames.push(
      Object.fromEntries(
        [...container.querySelectorAll<HTMLElement>('[data-motion-row]')]
          .filter(
            ({ style }) =>
              (!style.transition || style.transition === 'none') &&
              (style.translate || style.opacity)
          )
          .map(
            ({ dataset, style: { translate, opacity, scale } }) =>
              [dataset.motionRow!, { translate, opacity, scale }] as const
          )
      )
    );
    return computed(element, pseudo);
  });
  return frames;
};

beforeEach(() => {
  motion = standInForListMotion();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('useListMotion', () => {
  it('starts moved rows at their old positions before gliding, and raises the furthest mover', () => {
    const { rerender } = render(<List order={['a', 'b', 'c']} />);
    expect(motion.glided()).toEqual([]);
    const frames = observeStarts();

    rerender(<List order={['c', 'a', 'b']} />);

    expect(frames.find((frame) => frame.c)).toMatchObject({
      c: { translate: '0px 200px' },
      a: { translate: '0px -100px' },
      b: { translate: '0px -100px' },
    });
    expect(motion.glided()).toEqual(['c', 'a', 'b']);
    expect(row('c').style).toMatchObject({ translate: 'none', zIndex: '1' });
    expect(row('a').style.zIndex).toBe('');

    transition(row('c'), 'transitionend', 'translate');
    expect(row('c').style).toMatchObject({ transition: '', translate: '', zIndex: '' });
  });

  it('fades a new row in and waits for each transitioned property before cleaning up', () => {
    const { rerender } = render(<List order={['a', 'b']} />);
    const frames = observeStarts();
    rerender(<List order={['a', 'b', 'new']} />);

    const entered = row('new');
    expect(frames.find((frame) => frame.new)?.new).toMatchObject({ opacity: '0' });
    expect(entered.style).toMatchObject({ opacity: '1', translate: 'none', scale: '1' });
    expect(row('a').style.transition).toBe('');
    expect(row('b').style.transition).toBe('');

    transition(entered.querySelector('span')!, 'transitionend', 'opacity');
    transition(entered, 'transitionend', 'color');
    transition(entered, 'transitionend', 'translate');
    transition(entered, 'transitionend', 'scale');
    expect(entered.style.transition).not.toBe('');

    transition(entered, 'transitionend', 'opacity');
    expect(entered.style).toMatchObject({ transition: '', opacity: '', translate: '', scale: '' });
  });

  it('fades an inert copy where a row left while the gap closes', () => {
    const { rerender } = render(<List order={['a', 'b', 'c']} />);
    const original = row('b');
    rerender(<List order={['a', 'c']} />);

    const [left] = motion.left();
    expect(left).toBeDefined();
    expect(left).not.toBe(original);
    expect(left?.textContent).toBe('b');
    expect(list().firstElementChild).toBe(left);
    expect(left?.hasAttribute('data-motion-row')).toBe(false);
    expect(left?.style).toMatchObject({
      position: 'absolute',
      top: `${ROW_HEIGHT}px`,
      left: '0px',
      width: `${ROW_WIDTH}px`,
      height: `${ROW_HEIGHT}px`,
      opacity: '0',
      scale: '0.96',
    });
    expect(motion.glided()).toEqual(['c']);

    transition(left!, 'transitionend', 'opacity');
    expect(left?.isConnected).toBe(true);
    transition(left!, 'transitionend', 'scale');
    expect(left?.isConnected).toBe(false);
  });

  it('follows a row that moved under another parent', () => {
    const { rerender } = render(<List order={['a', 'b', 'c']} />);
    rerender(<List order={['a', 'b', 'c']} pinned={['c']} />);

    expect(motion.glided()).toEqual(['c', 'a', 'b']);
    expect(motion.left()).toEqual([]);
  });

  it('plays nothing when no row in view stays', () => {
    const { rerender } = render(<List order={['a', 'b']} />);
    rerender(<List order={['x', 'y']} />);

    expect(motion.left()).toEqual([]);
    expect(row('x').style.transition).toBe('');
    expect(row('y').style.transition).toBe('');
  });

  it('skips zero-sized rows even when their bounding rects move', () => {
    const rect = motion.rects.getMockImplementation()!;
    motion.rects.mockImplementation(function measure(this: HTMLElement) {
      const box = rect.call(this);
      return this.dataset.motionRow === 'hidden' ? new DOMRect(0, box.top) : box;
    });
    const { rerender } = render(<List order={['hidden', 'a']} />);
    rerender(<List order={['a', 'hidden']} />);

    expect(motion.glided()).toEqual(['a']);
    expect(row('hidden').style.transition).toBe('');
  });

  it('glides a row in from just below the viewport but skips rows far beyond it', () => {
    vi.stubGlobal('innerHeight', 800);
    const items = rows(16);
    const { rerender } = render(<List order={items} />);
    rerender(<List order={[...items.slice(1, 14), 'row15', 'row14']} />);

    expect(motion.glided()).toContain('row8');
    expect(row('row14').style.transition).toBe('');
    expect(row('row15').style.transition).toBe('');
  });

  it('does not measure an unchanged order or a list already over the row limit', () => {
    const { rerender } = render(<List order={['a', 'b']} />);
    motion.rects.mockClear();
    rerender(<List order={['a', 'b']} />);
    expect(motion.rects).not.toHaveBeenCalled();

    const items = ['b', 'a', ...rows(MOST_ROWS_IN_MOTION - 1)];
    rerender(<List order={items} />);
    expect(motion.glided()).toEqual([]);
    motion.rects.mockClear();
    rerender(<List order={items.slice(1)} />);
    expect(motion.rects).not.toHaveBeenCalled();
    expect(motion.left()).toEqual([]);
  });

  it('plays nothing when a change takes the list over the row limit', () => {
    const items = rows(MOST_ROWS_IN_MOTION);
    const { rerender } = render(<List order={items} />);
    rerender(<List order={['new', ...items]} />);

    expect(motion.glided()).toEqual([]);
    expect(row('new').style.transition).toBe('');
    expect(motion.left()).toEqual([]);
  });

  it('retargets a moving row from its current visual position without restarting an unchanged glide', () => {
    const { rerender } = render(<List order={['a', 'b', 'c']} />);
    const frames = observeStarts();
    rerender(<List order={['c', 'a', 'b']} />);
    expect(motion.glided()).toEqual(['c', 'a', 'b']);

    const rect = motion.rects.getMockImplementation()!;
    motion.rects.mockImplementation(function measure(this: HTMLElement) {
      const box = rect.call(this);
      // An in-flight transition offsets a's rect by -40 px in both orders, until it is cleared.
      return this.dataset.motionRow === 'a' && this.style.transition.includes('translate')
        ? new DOMRect(box.x, box.y - 40, box.width, box.height)
        : box;
    });
    frames.length = 0;
    rerender(<List order={['c', 'new', 'a', 'b']} />);

    const next = frames.find((frame) => frame.a);
    expect(next?.a?.translate).toBe('0px -140px');
    expect(next).not.toHaveProperty('c');
    expect(motion.glided()).toContain('c');
  });

  it('cleans up a canceled transition and falls back to a deadline if no event arrives', () => {
    vi.useFakeTimers();
    const { rerender } = render(<List order={['a', 'b', 'c', 'd']} />);
    rerender(<List order={['a', 'c', 'd']} />);
    const [left] = motion.left();
    expect(motion.glided()).toEqual(['c', 'd']);

    transition(row('c'), 'transitioncancel', 'translate');
    expect(row('c').style).toMatchObject({ transition: '', translate: '' });

    vi.advanceTimersByTime(LONGEST_PLAY_MS - 1);
    expect(left?.isConnected).toBe(true);
    expect(motion.glided()).toEqual(['d']);

    vi.advanceTimersByTime(1);
    expect(left?.isConnected).toBe(false);
    expect(row('d').style).toMatchObject({ transition: '', translate: '' });
  });

  describe('under a press', () => {
    // jsdom has no PointerEvent: a MouseEvent with the pointer's type and id stands in.
    const pointer = (type: string, target: Element, pointerId = 1, button = 0) =>
      target.dispatchEvent(
        Object.assign(new MouseEvent(type, { bubbles: true, button }), { pointerId })
      );

    it('pins each glide at its computed translate, starting with the pressed row, until its click', () => {
      const { rerender } = render(<List order={['a', 'b', 'c']} />);
      rerender(<List order={['c', 'a', 'b']} />);
      const pressed = row('b');
      const computed = vi.spyOn(window, 'getComputedStyle').mockImplementation(
        (element) =>
          ({
            translate: element === pressed ? '0px -40px' : '0px 20px',
          }) as CSSStyleDeclaration
      );

      pointer('pointerdown', pressed);

      expect(computed.mock.calls[0]?.[0]).toBe(pressed);
      computed.mockRestore();
      expect(pressed.style).toMatchObject({ transition: 'none', translate: '0px -40px' });
      expect(row('c').style).toMatchObject({ transition: 'none', translate: '0px 20px' });
      expect(motion.glided()).toEqual([]);

      transition(pressed, 'transitionend', 'translate');
      pointer('pointerup', pressed);
      expect(pressed.style).toMatchObject({ transition: 'none', translate: '0px -40px' });

      pointer('click', pressed);
      expect(pressed.style.translate).toBe('none');
      expect(motion.glided()).toEqual(['c', 'a', 'b']);
    });

    it("ignores another pointer's press while the first holds the rows", () => {
      const { rerender } = render(<List order={['a', 'b', 'c']} />);
      pointer('pointerdown', row('b'));
      rerender(<List order={['c', 'a', 'b']} />);
      pointer('pointerdown', row('c'), 2);
      pointer('pointercancel', row('c'), 2);
      expect(row('c').style.transition).toBe('none');

      pointer('pointercancel', row('b'));
      expect(motion.glided()).toEqual(['c', 'a', 'b']);
    });

    it("ignores another pointer's click even after the first lifts", () => {
      const { rerender } = render(<List order={['a', 'b']} />);
      pointer('pointerdown', row('a'));
      rerender(<List order={['b', 'a']} />);
      pointer('pointerup', row('a'));
      pointer('click', row('b'), 2);
      expect(row('b').style.transition).toBe('none');

      pointer('click', row('a'));
      expect(motion.glided()).toEqual(['b', 'a']);
    });

    it('does not hold glides for a press outside the list or with another button', () => {
      const { rerender } = render(<List order={['a', 'b']} />);
      rerender(<List order={['b', 'a']} />);
      pointer('pointerdown', document.body);
      expect(motion.glided()).toEqual(['b', 'a']);

      pointer('pointerdown', row('b'), 1, 2);
      expect(motion.glided()).toEqual(['b', 'a']);
    });

    it('keeps the hold after release through a change that starts no play', () => {
      const { rerender } = render(<List order={['a', 'b', 'c']} />);
      pointer('pointerdown', row('a'));
      rerender(<List order={['c', 'a', 'b']} />);
      pointer('pointerup', row('a'));
      // Reparent the first row without moving any row to a different position.
      rerender(<List order={['c', 'a', 'b']} pinned={['c']} />);
      expect(row('a').style.transition).toBe('none');
      expect(row('b').style.transition).toBe('none');
      expect(motion.glided()).toEqual([]);

      pointer('click', row('a'));
      expect(motion.glided()).toEqual(['a', 'b']);
    });

    it('starts glides immediately when the press is older than the play deadline', () => {
      vi.useFakeTimers({ toFake: ['performance'] });
      const { rerender } = render(<List order={['a', 'b']} />);
      pointer('pointerdown', row('a'));
      vi.advanceTimersByTime(LONGEST_PLAY_MS + 1);
      rerender(<List order={['b', 'a']} />);

      expect(motion.glided()).toEqual(['b', 'a']);
    });

    it('starts glides pinned during a press, lets fades run, and resumes glides on pointer cancel', () => {
      const { rerender } = render(<List order={['a', 'b', 'c']} />);
      pointer('pointerdown', row('a'));
      rerender(<List order={['new', 'a', 'c']} />);

      expect(row('a').style).toMatchObject({ transition: 'none', translate: '0px -100px' });
      expect(row('new').style.transition).toContain('opacity');
      expect(motion.left()[0]?.style.transition).toContain('opacity');

      pointer('pointercancel', row('a'));
      expect(motion.glided()).toEqual(['a']);
    });

    it.each(['pointerup', 'touchend', 'touchcancel'])(
      'resumes on a list change triggered by %s with no click, as when a swipe resolves a row',
      (type) => {
        const { rerender } = render(<List order={['a', 'b', 'c']} />);
        pointer('pointerdown', row('a'));
        rerender(<List order={['c', 'a', 'b']} />);
        expect(row('c').style.transition).toBe('none');

        if (type === 'pointerup') pointer(type, row('a'));
        else
          row('a').dispatchEvent(
            Object.assign(new Event(type, { bubbles: true }), { touches: [] })
          );
        rerender(<List order={['c', 'b']} />);

        expect(motion.glided()).toContain('c');
        expect(motion.left()[0]?.textContent).toBe('a');
      }
    );

    it('finishes instead of pinning a glide whose computed translate is already none', () => {
      const { rerender } = render(<List order={['a', 'b']} />);
      rerender(<List order={['b', 'a']} />);
      const computed = vi
        .spyOn(window, 'getComputedStyle')
        .mockReturnValue({ translate: 'none' } as CSSStyleDeclaration);

      pointer('pointerdown', row('b'));
      computed.mockRestore();
      pointer('pointercancel', row('b'));
      expect(row('b').style).toMatchObject({ transition: '', translate: '', zIndex: '' });
      expect(row('a').style.transition).toBe('');
    });

    it('clears pinned styles and removes fading copies when the list unmounts', () => {
      const { rerender, unmount } = render(<List order={['a', 'b', 'c']} />);
      const container = list();
      pointer('pointerdown', row('a'));
      rerender(<List order={['a', 'c']} />);
      const held = row('c');
      const [left] = motion.left();
      expect(held.style.transition).toBe('none');
      expect(container.contains(left!)).toBe(true);

      unmount();

      expect(held.style).toMatchObject({ transition: '', translate: '' });
      expect(container.contains(left!)).toBe(false);
    });
  });

  it.each(['reduced motion', 'a hidden page'])('plays nothing with %s', (condition) => {
    if (condition === 'reduced motion') vi.stubGlobal('matchMedia', () => ({ matches: true }));
    else vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const { rerender } = render(<List order={['a', 'b', 'c']} />);
    rerender(<List order={['c', 'a']} />);

    expect(row('a').style.transition).toBe('');
    expect(row('c').style.transition).toBe('');
    expect(motion.left()).toEqual([]);
  });
});
