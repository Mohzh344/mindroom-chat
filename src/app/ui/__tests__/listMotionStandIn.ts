import { vi } from 'vitest';

export const ROW_HEIGHT = 100;
export const ROW_WIDTH = 300;

/** Give jsdom a one-column layout for FLIP. It doesn't interpolate CSS transitions. */
export const standInForListMotion = () => {
  const rects = vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockImplementation(function rect(this: HTMLElement) {
      const row = this.closest('[data-motion-row]') ?? this.querySelector('[data-motion-row]');
      const index = row ? [...document.querySelectorAll('[data-motion-row]')].indexOf(row) : -1;
      return index < 0 ? new DOMRect() : new DOMRect(0, index * ROW_HEIGHT, ROW_WIDTH, ROW_HEIGHT);
    });
  return {
    rects,
    /** Live rows that are gliding, not fading in. */
    glided: () =>
      [...document.querySelectorAll<HTMLElement>('[data-motion-row]')]
        .filter(({ style }) => style.transition.includes('translate') && style.opacity === '')
        .map(({ dataset }) => dataset.motionRow!),
    /** The inert copies fading outside the list's flow. */
    left: () =>
      [...document.querySelectorAll<HTMLElement>('[inert][aria-hidden="true"]')].filter(
        ({ style }) => style.position === 'absolute'
      ),
    restore: () => rects.mockRestore(),
  };
};
