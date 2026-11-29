// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import { Badge } from 'folds';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { badgePop } from './cssMotion.css';
import { UnreadBadge } from './UnreadBadge';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'en' }, t: (key: string) => key }),
}));

afterEach(cleanup);

describe('UnreadBadge', () => {
  const pop = (container: HTMLElement) => container.querySelector('[data-motion-pop="true"]');

  it('pops when its count grows while it shows and clears on a matching animation event', () => {
    const { container, rerender } = render(<UnreadBadge count={2} />);
    expect(pop(container)).toBeNull();

    rerender(<UnreadBadge count={3} />);

    const badge = pop(container)!;
    expect(badge.textContent).toBe('3');
    fireEvent(badge, Object.assign(new Event('animationend'), { animationName: 'other' }));
    expect(pop(container)).toBe(badge);
    fireEvent(badge, Object.assign(new Event('animationcancel'), { animationName: badgePop }));
    expect(pop(container)).toBeNull();
  });

  it('flushes styles only when a new count restarts a running pop', () => {
    const computed = vi.spyOn(window, 'getComputedStyle');
    try {
      const { container, rerender } = render(<UnreadBadge count={2} />);
      rerender(<UnreadBadge count={3} />);
      const badge = pop(container)!;
      const reads = () => computed.mock.calls.filter(([element]) => element === badge);
      expect(reads()).toHaveLength(0);

      rerender(<UnreadBadge count={4} />);
      expect(pop(container)).toBe(badge);
      expect(reads()).toHaveLength(1);
    } finally {
      computed.mockRestore();
    }
  });

  it('pops when a dot for unread activity gets its first count and clears on unmount', () => {
    const { container, rerender, unmount } = render(<UnreadBadge count={0} />);
    rerender(<UnreadBadge count={1} />);

    const badge = pop(container)!;
    expect(badge.textContent).toBe('1');
    unmount();
    expect(badge.hasAttribute('data-motion-pop')).toBe(false);
  });

  it('stays still when its count shrinks or stays', () => {
    const { container, rerender } = render(<UnreadBadge count={3} />);
    rerender(<UnreadBadge count={3} highlight />);
    rerender(<UnreadBadge count={1} />);

    expect(pop(container)).toBeNull();
  });

  it('marks plain unread in the accent, quieter than a mention', () => {
    const reference = (fill: 'Soft' | 'Solid', outlined: boolean) =>
      render(<Badge variant="Primary" fill={fill} outlined={outlined} radii="Pill" size="400" />)
        .container.firstElementChild?.className;
    const paleAccent = reference('Soft', true);
    const solidAccent = reference('Solid', false);
    const plain = render(<UnreadBadge count={2} />).container.firstElementChild;
    const mention = render(<UnreadBadge count={2} highlight />).container.firstElementChild;

    expect(plain?.className).toBe(paleAccent);
    expect(mention?.className).toBe(solidAccent);
  });

  it('rings a mention dot, so it reads apart from a plain unread dot on its own', () => {
    const plain = render(<UnreadBadge count={0} />).container.firstElementChild as HTMLElement;
    const mention = render(<UnreadBadge count={0} highlight />).container
      .firstElementChild as HTMLElement;
    const direct = render(<UnreadBadge count={0} dm />).container.firstElementChild as HTMLElement;

    expect(plain.style.outlineStyle).toBe('');
    expect(mention.style.outlineStyle).toBe('solid');
    expect(parseFloat(mention.style.outlineOffset)).toBeGreaterThan(0);
    expect(direct.style.outlineStyle).toBe('solid');
    expect(parseFloat(plain.style.height)).toBeLessThan(parseFloat(mention.style.height));
  });
});
