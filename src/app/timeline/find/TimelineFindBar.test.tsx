// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { TimelineFindBar, type TimelineFindBarProps } from './TimelineFindBar';

afterEach(cleanup);

const props = (): TimelineFindBarProps => ({
  inputRef: createRef<HTMLInputElement>(),
  query: '',
  matchCount: 0,
  activeIndex: -1,
  onQueryChange: vi.fn(),
  onNext: vi.fn(),
  onPrevious: vi.fn(),
  onClose: vi.fn(),
});
const input = () => screen.getByRole('searchbox', { name: 'Find in conversation' });
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });

it('renders a blank status for empty search and reports changes without submitting', () => {
  const values = props();
  const { container, rerender } = render(<TimelineFindBar {...values} query="  " />);
  expect(container.querySelector('[aria-live="polite"]')?.textContent).toBe('');
  expect(values.inputRef.current).toBe(input());
  expect(input().getAttribute('type')).toBe('text');
  expect(button('Previous match').disabled).toBe(true);
  expect(button('Next match').disabled).toBe(true);
  fireEvent.change(input(), { target: { value: 'needle' } });
  expect(values.onQueryChange).toHaveBeenCalledWith('needle');
  rerender(<TimelineFindBar {...values} query="needle" />);
  expect(screen.getByText('No matches')).toBeDefined();
});

it('announces partial results and searching, and offers an explicit older-page action', () => {
  const onLoadOlder = vi.fn();
  const values = { ...props(), query: 'needle', hasMoreOlder: true, onLoadOlder };
  const { rerender } = render(<TimelineFindBar {...values} searchingOlder />);
  expect(screen.getByText('Searching older...')).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Load older' })).toBeNull();
  rerender(<TimelineFindBar {...values} matchCount={12} activeIndex={2} />);
  expect(screen.getByText('3 of 12+')).toBeDefined();
  fireEvent.click(button('Load older'));
  expect(onLoadOlder).toHaveBeenCalledOnce();
  rerender(<TimelineFindBar {...values} loadingOlder />);
  expect(button('Loading...').disabled).toBe(true);
  rerender(<TimelineFindBar {...values} matchCount={12} activeIndex={2} hasMoreOlder={false} />);
  expect(screen.getByText('3 of 12')).toBeDefined();
});

it('navigates with Enter and Shift+Enter, keeps IME/arrows, and owns Escape', () => {
  const values = props();
  render(<TimelineFindBar {...values} query="needle" matchCount={3} activeIndex={1} />);
  const key = (name: string, init?: KeyboardEventInit) =>
    fireEvent.keyDown(input(), { key: name, cancelable: true, ...init });
  expect(key('Enter')).toBe(false);
  expect(key('Enter', { shiftKey: true })).toBe(false);
  expect(key('Enter', { isComposing: true })).toBe(true);
  expect(key('ArrowUp')).toBe(true);
  expect(key('ArrowDown')).toBe(true);
  expect(values.onNext).toHaveBeenCalledOnce();
  expect(values.onPrevious).toHaveBeenCalledOnce();
  const dialog = render(<div role="dialog" />);
  expect(key('Escape')).toBe(true);
  expect(values.onClose).not.toHaveBeenCalled();
  dialog.unmount();
  const bubble = vi.fn();
  window.addEventListener('keydown', bubble);
  try {
    expect(key('Escape')).toBe(false);
    expect(values.onClose).toHaveBeenCalledOnce();
    expect(bubble).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener('keydown', bubble);
  }
  fireEvent.click(button('Next match'));
  fireEvent.click(button('Previous match'));
  fireEvent.click(button('Close find'));
  [values.onNext, values.onPrevious, values.onClose].forEach((handler) =>
    expect(handler).toHaveBeenCalledTimes(2)
  );
});
