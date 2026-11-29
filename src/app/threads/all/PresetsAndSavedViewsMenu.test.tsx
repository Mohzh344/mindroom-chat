// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createDefaultThreadFilterState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { readSavedThreadViews, saveThreadView } from './savedViewsStore';
import { PresetsAndSavedViewsMenu } from './PresetsAndSavedViewsMenu';

vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: ReactNode }) => children,
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const alice = '@alice:example.org';
const bob = '@bob:example.org';
const open = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Views' }));
  return within(screen.getByRole('dialog', { name: 'Views' }));
};

const presets: Array<[string, Partial<ThreadFilterState>]> = [
  ['Everything', {}],
  ['Waiting on me', { waiting: 'include' }],
  ['Unread', { unread: 'include' }],
  ['Agents only', { agent: 'include' }],
  ['Humans only', { agent: 'exclude' }],
];

it.each(presets)('applies the %s preset as canonical filters', (label, filter) => {
  const onApply = vi.fn();
  const getCurrentState = vi.fn(createDefaultThreadFilterState);
  render(
    <PresetsAndSavedViewsMenu userId={alice} onApply={onApply} getCurrentState={getCurrentState} />
  );
  fireEvent.click(open().getByRole('button', { name: label }));
  expect(onApply).toHaveBeenCalledWith({ ...createDefaultThreadFilterState(), ...filter });
  expect(getCurrentState).not.toHaveBeenCalled();
  expect(screen.queryByRole('dialog', { name: 'Views' })).toBeNull();
});

it('reads the current state at Save submission and applies it after reopening from storage', () => {
  let state = { ...createDefaultThreadFilterState(), freeText: 'before submission' };
  const getCurrentState = vi.fn(() => state);
  const onApply = vi.fn();
  const { unmount } = render(
    <PresetsAndSavedViewsMenu userId={alice} onApply={onApply} getCurrentState={getCurrentState} />
  );
  const panel = open();
  const saveCurrent = panel.getByRole('button', { name: 'Save current view…' });
  fireEvent.click(saveCurrent);
  const name = panel.getByRole('textbox', { name: 'View name' });
  expect(document.activeElement).toBe(name);
  expect(getCurrentState).not.toHaveBeenCalled();

  state = { ...state, freeText: 'after submission', unread: 'include' };
  fireEvent.change(name, { target: { value: '  Example view  ' } });
  fireEvent.click(panel.getByRole('button', { name: 'Save' }));
  expect(getCurrentState).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(saveCurrent);
  expect(panel.getByRole('button', { name: 'Example view' })).toBeTruthy();
  expect(onApply).not.toHaveBeenCalled();

  unmount();
  render(
    <PresetsAndSavedViewsMenu userId={alice} onApply={onApply} getCurrentState={getCurrentState} />
  );
  fireEvent.click(open().getByRole('button', { name: 'Example view' }));
  expect(onApply).toHaveBeenCalledWith(state);
});

it('deletes a view without applying it and closes the panel when the account changes', () => {
  const state = createDefaultThreadFilterState();
  saveThreadView(alice, 'Shared name', state);
  saveThreadView(alice, 'Alice only', state);
  saveThreadView(bob, 'Shared name', state);
  const onApply = vi.fn();
  const view = (userId: string) => (
    <PresetsAndSavedViewsMenu
      userId={userId}
      onApply={onApply}
      getCurrentState={createDefaultThreadFilterState}
    />
  );
  const { rerender } = render(view(alice));
  const panel = open();
  fireEvent.click(panel.getByRole('button', { name: 'Delete Shared name' }));
  expect(panel.queryByRole('button', { name: 'Shared name' })).toBeNull();
  expect(readSavedThreadViews(alice).map(({ name }) => name)).toEqual(['Alice only']);
  expect(onApply).not.toHaveBeenCalled();

  rerender(view(bob));
  expect(screen.queryByRole('dialog')).toBeNull();
  const bobPanel = open();
  expect(bobPanel.getByRole('button', { name: 'Shared name' })).toBeTruthy();
  expect(bobPanel.queryByRole('button', { name: 'Alice only' })).toBeNull();
});
