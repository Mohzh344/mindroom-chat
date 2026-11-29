// @vitest-environment jsdom
import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ThreadFilterPanel } from './ThreadFilterDropdown';

afterEach(cleanup);

it('gives exclusion a sibling button and its own keyboard stop without toggling the checkbox', () => {
  const onInclude = vi.fn();
  function Panel() {
    const [pressed, setPressed] = useState(false);
    return (
      <ThreadFilterPanel
        name="test"
        label="Scope"
        searchLabel="Search"
        noMatchLabel="No matches"
        optionAttribute="data-test-option"
        onToggle={onInclude}
        options={() => [
          {
            id: 'alpha',
            content: 'Alpha',
            checked: false,
            count: 2,
            excludeButton: {
              label: 'Exclude Alpha',
              pressed,
              onToggle: () => setPressed((prev) => !prev),
            },
          },
        ]}
      />
    );
  }
  render(<Panel />);
  const search = screen.getByRole('searchbox');
  const checkbox = screen.getByRole('checkbox', { name: 'Alpha' });
  const button = screen.getByRole('button', { name: 'Exclude Alpha' });
  expect(button.previousElementSibling).toBe(checkbox.closest('label'));
  expect(button.closest('label')).toBeNull();
  fireEvent.keyDown(search, { key: 'ArrowDown' });
  expect(document.activeElement).toBe(checkbox);
  fireEvent.keyDown(checkbox, { key: 'ArrowDown' });
  expect(document.activeElement).toBe(button);
  fireEvent.click(button);
  expect(button.getAttribute('aria-pressed')).toBe('true');
  expect(onInclude).not.toHaveBeenCalled();
});
