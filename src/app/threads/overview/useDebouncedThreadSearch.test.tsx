// @vitest-environment jsdom
import { useState } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createDefaultThreadFilterState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { useDebouncedThreadSearch } from './useDebouncedThreadSearch';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('coalesces keystrokes and applies the last pending query with a discrete filter', () => {
  vi.useFakeTimers();
  const { result } = renderHook(() => {
    const [state, setState] = useState(createDefaultThreadFilterState);
    return {
      state,
      ...useDebouncedThreadSearch(setState, true, { crossRoom: true, delayMs: 250 }),
    };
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

it('flushes Enter immediately and clears only free text on Escape, including a pending draft', () => {
  vi.useFakeTimers();
  const { result } = renderHook(() => {
    const [state, setState] = useState<ThreadFilterState>(() => ({
      ...createDefaultThreadFilterState(),
      sortDirection: 'asc',
      people: ['@alice:example.org'],
    }));
    return {
      state,
      ...useDebouncedThreadSearch(setState, true, { crossRoom: true, delayMs: 250 }),
    };
  });
  act(() => {
    result.current.search('stale');
    result.current.flush('tag:todo from:"Alice Smith" updated:2d exact');
  });
  expect(result.current.state.freeText).toBe('exact');
  act(() => {
    const draft = 'tag:todo from:"Alice Smith" is:unread newer';
    result.current.search(draft);
    result.current.flush(draft, true);
    vi.runAllTimers();
  });
  expect(result.current.state).toMatchObject({
    freeText: '',
    sortDirection: 'asc',
    unread: 'include',
    time: { kind: 'within', days: 2 },
    fromTerms: [{ value: 'Alice Smith', state: 'include' }],
    people: ['@alice:example.org'],
  });
  expect(result.current.state.tags.get('todo')).toBe('include');
});
