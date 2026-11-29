// @vitest-environment jsdom
import { useState } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createDefaultThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import { useDebouncedThreadSearch } from './useDebouncedThreadSearch';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('coalesces keystrokes and applies the last pending query with a discrete filter', () => {
  vi.useFakeTimers();
  const { result } = renderHook(() => {
    const [state, setState] = useState(createDefaultThreadFilterState);
    return { state, ...useDebouncedThreadSearch(setState, true, { crossRoom: true, delayMs: 250 }) };
  });
  act(() => {
    result.current.search('th');
    vi.advanceTimersByTime(150);
    result.current.search('threads');
    vi.advanceTimersByTime(249);
  });
  expect(result.current.state.freeText).toBe('');
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(result.current.state.freeText).toBe('threads');

  act(() => {
    result.current.search('message');
    result.current.update((state) => ({ ...state, unread: 'include' }));
  });
  expect(result.current.state).toMatchObject({ freeText: 'message', unread: 'include' });
});
