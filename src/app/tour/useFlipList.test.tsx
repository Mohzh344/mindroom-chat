// @vitest-environment jsdom
import { useRef } from 'react';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockMedia, restoreMedia } from './__tests__/media';
import { GLIDE_EASING, GLIDE_MS } from './tourMotion';
import { useFlipList } from './useFlipList';

const ROW_HEIGHT = 100;

function List({ order }: { order: string[] }) {
  const ref = useRef<HTMLDivElement>(null);
  useFlipList(ref, order.join(','));
  return (
    <div ref={ref}>
      {order.map((key) => (
        <div key={key} data-flip-key={key} />
      ))}
    </div>
  );
}

const rows = (container: HTMLElement) => [
  ...container.querySelectorAll<HTMLElement>('[data-flip-key]'),
];
const moving = (container: HTMLElement) =>
  rows(container)
    .filter((row) => row.style.transition.includes('translate'))
    .map((row) => row.dataset.flipKey);
const transition = (row: HTMLElement, type: string, propertyName: string) =>
  fireEvent(row, Object.assign(new Event(type), { propertyName }));

beforeEach(() => {
  // jsdom lays nothing out: a row's place is its place among its siblings.
  vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (
    this: HTMLElement
  ) {
    return Array.from(this.parentElement?.children ?? []).indexOf(this) * ROW_HEIGHT;
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  restoreMedia();
});

describe('useFlipList', () => {
  it('glides the rows that move and clears each one on its transition end', () => {
    const { container, rerender } = render(<List order={['a', 'b', 'c']} />);
    expect(moving(container)).toEqual([]);

    rerender(<List order={['c', 'a', 'b']} />);

    expect(moving(container)).toEqual(['c', 'a', 'b']);
    const c = rows(container)[0]!;
    expect(c.style.transition).toContain(`translate ${GLIDE_MS}ms ${GLIDE_EASING}`);
    transition(c, 'transitionend', 'color');
    expect(moving(container)).toEqual(['c', 'a', 'b']);
    transition(c, 'transitionend', 'translate');
    expect(c.style).toMatchObject({ transition: '', translate: '' });
    expect(moving(container)).toEqual(['a', 'b']);
  });

  it('keeps gliding through a rerender with the same order', () => {
    const { container, rerender } = render(<List order={['a', 'b']} />);
    rerender(<List order={['b', 'a']} />);
    const [b] = rows(container);
    expect(moving(container)).toEqual(['b', 'a']);

    rerender(<List order={['b', 'a']} />);
    expect(moving(container)).toEqual(['b', 'a']);
    transition(b!, 'transitionend', 'translate');
    expect(moving(container)).toEqual(['a']);
  });

  it('leaves a stationary row alone and only fades a row that just joined', () => {
    const { container, rerender } = render(<List order={['a', 'b']} />);
    rerender(<List order={['a', 'new', 'b']} />);
    expect(moving(container)).toEqual(['new', 'b']);
    const added = rows(container)[1]!;
    expect(added.style.transition).toContain('opacity');
    expect(rows(container)[2]?.style.transition).not.toContain('opacity');

    rerender(<List order={['new', 'a', 'b']} />);
    expect(moving(container)).toEqual(['new', 'a']);
    expect(added.style.opacity).toBe('');
    expect(added.style.transition).not.toContain('opacity');
  });

  it('shows the rows a list starts with at once and does not move an unchanged order', () => {
    const { container, rerender } = render(<List order={[]} />);
    rerender(<List order={['a', 'b']} />);
    expect(moving(container)).toEqual([]);
    rerender(<List order={['a', 'b']} />);
    expect(moving(container)).toEqual([]);
  });

  it('closes a removed row’s gap and cleans up on cancellation or timeout', () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<List order={['a', 'b', 'c']} />);
    rerender(<List order={['b', 'c']} />);
    expect(moving(container)).toEqual(['b', 'c']);

    const b = rows(container)[0]!;
    transition(b, 'transitioncancel', 'translate');
    expect(b.style).toMatchObject({ transition: '', translate: '' });
    expect(moving(container)).toEqual(['c']);
    vi.runOnlyPendingTimers();
    expect(moving(container)).toEqual([]);
    expect(rows(container)[1]?.style.translate).toBe('');
  });

  it('moves nothing with reduced motion', () => {
    mockMedia({ reducedMotion: true });
    const { container, rerender } = render(<List order={['a', 'b']} />);
    rerender(<List order={['b', 'a']} />);
    rerender(<List order={['new', 'b', 'a']} />);
    expect(moving(container)).toEqual([]);
  });
});
