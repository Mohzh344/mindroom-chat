// @vitest-environment jsdom
import { useState, type ReactNode } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ThreadRecencyWindow } from '../../event-store/threads/roomThreadOverviewModel';
import { RecencyFilter } from './RecencyFilter';

vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: ReactNode }) => children,
}));
afterEach(cleanup);

it('offers the four recency choices and resets to Any time without changing the trigger name', () => {
  const onChange = vi.fn();
  function Filter() {
    const [value, setValue] = useState<ThreadRecencyWindow>();
    return (
      <RecencyFilter
        value={value}
        onChange={(next) => {
          setValue(next);
          onChange(next);
        }}
      />
    );
  }
  render(<Filter />);
  const trigger = screen.getByRole('button', { name: 'Activity recency' });
  const open = () => {
    fireEvent.click(trigger);
    return within(screen.getByRole('menu', { name: 'Activity recency' }));
  };
  const options = open();
  expect(options.getAllByRole('menuitemradio').map((option) => option.textContent)).toEqual([
    'Any time',
    'Today',
    'Last 7 days',
    'Last 30 days',
  ]);
  expect(options.getByRole('menuitemradio', { name: 'Any time', checked: true })).toBeTruthy();
  fireEvent.click(options.getByRole('menuitemradio', { name: 'Last 7 days' }));
  expect(onChange).toHaveBeenLastCalledWith('7d');
  expect(trigger.textContent).toBe('Last 7 days');
  expect(screen.queryByRole('menu')).toBeNull();
  const selectedMenu = open();
  expect(
    selectedMenu.getByRole('menuitemradio', { name: 'Last 7 days', checked: true })
  ).toBeTruthy();
  fireEvent.click(selectedMenu.getByRole('menuitemradio', { name: 'Any time' }));
  expect(onChange).toHaveBeenLastCalledWith(undefined);
  expect(screen.getByRole('button', { name: 'Activity recency' })).toBe(trigger);
});
