// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import {
  isUserScrollOrTouchActive,
  resetUserScrollOrTouchForTest,
  USER_SCROLL_COOLDOWN_MS,
} from './interactionIdle';

afterEach(() => {
  resetUserScrollOrTouchForTest();
  vi.restoreAllMocks();
});

it('sees nested scrolling and keeps the cooldown after touch cancellation', () => {
  const now = vi.spyOn(performance, 'now').mockReturnValue(0);
  const nested = document.body.appendChild(document.createElement('div'));
  expect(isUserScrollOrTouchActive()).toBe(false);
  nested.dispatchEvent(new Event('scroll')); // Does not bubble.
  expect(isUserScrollOrTouchActive()).toBe(true);
  now.mockReturnValue(USER_SCROLL_COOLDOWN_MS);
  expect(isUserScrollOrTouchActive()).toBe(false);
  nested.dispatchEvent(new Event('touchstart', { bubbles: true }));
  now.mockReturnValue(1000);
  expect(isUserScrollOrTouchActive()).toBe(true);
  nested.dispatchEvent(new Event('touchcancel', { bubbles: true }));
  expect(isUserScrollOrTouchActive()).toBe(true);
  now.mockReturnValue(1000 + USER_SCROLL_COOLDOWN_MS);
  expect(isUserScrollOrTouchActive()).toBe(false);
  nested.remove();
});

it('recovers from a missing touchend after a visibility change or stale touch', () => {
  const now = vi.spyOn(performance, 'now').mockReturnValue(0);
  expect(isUserScrollOrTouchActive()).toBe(false);
  window.dispatchEvent(new Event('touchstart'));
  now.mockReturnValue(1000);
  document.dispatchEvent(new Event('visibilitychange'));
  expect(isUserScrollOrTouchActive()).toBe(false);
  window.dispatchEvent(new Event('touchstart'));
  now.mockReturnValue(11_000);
  expect(isUserScrollOrTouchActive()).toBe(false);
});

it('clears an active touch on window blur but not on element blur', () => {
  const now = vi.spyOn(performance, 'now').mockReturnValue(0);
  const input = document.body.appendChild(document.createElement('input'));
  try {
    expect(isUserScrollOrTouchActive()).toBe(false);
    input.dispatchEvent(new Event('touchstart', { bubbles: true }));
    now.mockReturnValue(1000);
    input.dispatchEvent(new FocusEvent('blur'));
    expect(isUserScrollOrTouchActive()).toBe(true);
    window.dispatchEvent(new FocusEvent('blur'));
    expect(isUserScrollOrTouchActive()).toBe(false);
  } finally {
    input.remove();
  }
});
