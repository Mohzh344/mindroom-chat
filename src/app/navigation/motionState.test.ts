import { expect, it, vi } from 'vitest';
import {
  INTERACTION_COOLDOWN_MS,
  POINTER_INTERACTION_MAX_MS,
  isInteractionActive,
  isNavigationMotionActive,
  isUserInteractionActive,
  observeUserInteraction,
  registerNavigationMotion,
} from './motionState';

it('tracks scroll cooldown and pointer lifetime independently of navigation motion', () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const target = new EventTarget();
  const stop = observeUserInteraction(target);
  const unregister = registerNavigationMotion(() => true);
  try {
    expect(isInteractionActive()).toBe(true);
    unregister();
    expect(isInteractionActive()).toBe(false);
    target.dispatchEvent(new Event('scroll'));
    expect(isNavigationMotionActive()).toBe(false);
    expect(isInteractionActive()).toBe(true);
    vi.advanceTimersByTime(INTERACTION_COOLDOWN_MS - 1);
    expect(isUserInteractionActive()).toBe(true);
    target.dispatchEvent(new Event('wheel'));
    vi.advanceTimersByTime(INTERACTION_COOLDOWN_MS);
    expect(isUserInteractionActive()).toBe(false);
    target.dispatchEvent(new Event('touchstart'));
    expect(isNavigationMotionActive()).toBe(false);
    vi.advanceTimersByTime(POINTER_INTERACTION_MAX_MS - 1);
    expect(isUserInteractionActive()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(isUserInteractionActive()).toBe(false);
    target.dispatchEvent(new Event('pointerdown'));
    target.dispatchEvent(new Event('pointerup'));
    expect(isUserInteractionActive()).toBe(true);
    vi.advanceTimersByTime(INTERACTION_COOLDOWN_MS);
    expect(isUserInteractionActive()).toBe(false);
  } finally {
    unregister();
    stop();
    vi.useRealTimers();
  }
});

it('shares listeners until the last subscriber leaves, then removes them and resets state', () => {
  const target = new EventTarget();
  const listen = vi.spyOn(target, 'addEventListener');
  const stopFirst = observeUserInteraction(target);
  const stopLast = observeUserInteraction(target);
  try {
    expect(listen).toHaveBeenCalledTimes(8);
    stopFirst();
    stopFirst();
    target.dispatchEvent(new Event('pointerdown'));
    expect(isUserInteractionActive()).toBe(true);
  } finally {
    stopFirst();
    stopLast();
  }
  expect(isUserInteractionActive()).toBe(false);
  target.dispatchEvent(new Event('scroll'));
  expect(isUserInteractionActive()).toBe(false);
});
