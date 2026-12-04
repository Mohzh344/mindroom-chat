// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createDefaultThreadFilterState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import {
  pendingSavedThreadViewsAtom,
  savedThreadViewsAccountAtom,
  saveSavedThreadView,
} from '../../event-store/threads/savedThreadViews';
import { SavedViewsPanel } from './SavedViewsPanel';
import { useSavedViewsFacet } from './useSavedViewsFacet';
import { ToolbarPopover } from './ToolbarPopover';
import type { ThreadFilterView } from './threadFilterFacets';

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn }) };
});
afterEach(cleanup);

const defaults = createDefaultThreadFilterState();
const unread = { ...defaults, unread: 'include' } as const;
const button = (name: string) => screen.getByRole('button', { name });
const field = (name = 'View name') => screen.getByRole<HTMLInputElement>('textbox', { name });
const change = (field: HTMLInputElement, value: string) =>
  fireEvent.change(field, { target: { value } });
const clickViewButton = (target: Element) => {
  expect(fireEvent.mouseDown(target)).toBe(false);
  return fireEvent.click(target);
};

function openPanel(
  state: ThreadFilterState,
  entries: [string, ThreadFilterState][] = [],
  getCurrentViewState = () => state,
  view: ThreadFilterView = 'threads',
  hasMindroomAgents = true
) {
  const store = createStore();
  const userId = '@garden:example.test';
  store.set(savedThreadViewsAccountAtom, { userId, views: {}, legacyViews: {} });
  store.set(pendingSavedThreadViewsAtom, { userId, deviceId: 'GARDEN', edits: {} });
  for (const [name, filter] of entries) saveSavedThreadView(store, name, filter);
  const onApplyView = vi.fn();
  const TestPanel = () => {
    const facet = useSavedViewsFacet({ onApplyView, getCurrentViewState }, state, view, {
      crossRoomDsl: view === 'space',
      hasMindroomAgents,
      grouped: false,
    })!;
    return (
      <ToolbarPopover name="filters" label="Filters" trigger="Filters">
        {(onClose) => (
          <SavedViewsPanel facet={facet} autoFocusSave={facet.canSave} onClose={onClose} />
        )}
      </ToolbarPopover>
    );
  };
  render(
    <Provider store={store}>
      <TestPanel />
    </Provider>
  );
  fireEvent.click(button('Filters'));
  return { onApplyView, store };
}

it.each([
  ['threads', 'natural'],
  ['compact', 'lastReply'],
  ['space', 'lastReply'],
] as const)('applies Everything with the default sort for %s', (view, sortBy) => {
  const { onApplyView } = openPanel(
    {
      ...unread,
      resolved: 'include',
      snoozed: 'exclude',
      sortBy: sortBy === 'natural' ? 'lastReply' : 'natural',
      sortDirection: sortBy === 'natural' ? 'asc' : 'desc',
    },
    [],
    undefined,
    view
  );

  fireEvent.click(button('Everything'));

  expect(onApplyView).toHaveBeenCalledExactlyOnceWith({
    ...defaults,
    sortBy,
    sortDirection: 'desc',
    resolved: 'any',
    snoozed: 'any',
  });
});

it('keeps focus on pointer Save and snapshots the latest search draft only on submit', () => {
  let draft: ThreadFilterState = unread;
  const readDraft = vi.fn(() => draft);
  const { onApplyView } = openPanel(unread, [], readDraft, 'space');
  const name = field();
  expect(document.activeElement).toBe(name);
  expect(fireEvent.mouseDown(name)).toBe(true);
  expect(readDraft).not.toHaveBeenCalled();

  clickViewButton(screen.getByText('Save'));
  expect(screen.getByRole('alert').textContent).toBe('Enter a view name.');
  readDraft.mockClear();
  draft = { ...unread, freeText: 'Garden Club' };
  change(name, 'Weekly Triage');
  clickViewButton(screen.getByText('Save'));
  expect(document.activeElement).toBe(name);
  expect(name.value).toBe('');
  expect(readDraft).toHaveBeenCalledOnce();

  const saved = screen.getByRole('button', { name: 'Weekly Triage', pressed: false });
  clickViewButton(within(saved).getByText('Weekly Triage'));
  expect(onApplyView).toHaveBeenCalledWith(draft);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('renames inline, keeps Escape inside the editor, and restores focus when deleting', () => {
  openPanel(defaults, [
    ['Garden Club', unread],
    ['Weekly Triage', { ...unread, forMe: true }],
  ]);
  expect(field().disabled).toBe(true);
  expect(clickViewButton(button('Rename Garden Club'))).toBe(false);
  const edit = field('Rename Garden Club');
  expect(document.activeElement).toBe(edit);
  change(edit, 'Design System');
  fireEvent.keyDown(edit, { key: 'Escape' });
  expect(document.activeElement).toBe(button('Rename Garden Club'));

  clickViewButton(button('Rename Garden Club'));
  const rename = field('Rename Garden Club');
  const row = rename.form!;
  change(rename, 'Weekly Triage');
  fireEvent.submit(row);
  expect(screen.getByRole('alert').textContent).toBe('A view with that name already exists.');
  expect(document.activeElement).toBe(rename);
  change(rename, 'Design System');
  clickViewButton(within(row).getByRole('button', { name: 'Save' }));
  expect(document.activeElement).toBe(button('Rename Design System'));
  clickViewButton(button('Delete Design System'));
  expect(document.activeElement).toBe(button('Weekly Triage'));
  clickViewButton(button('Delete Weekly Triage'));
  expect(document.activeElement).toBe(
    screen.getByRole('button', { name: 'Everything', pressed: true })
  );
});

it('keeps the saved row and keyboard focus when local storage refuses deletion', () => {
  const { store } = openPanel(defaults, [
    ['Garden Club', unread],
    ['Weekly Triage', { ...unread, forMe: true }],
  ]);
  act(() => {
    const account = store.get(savedThreadViewsAccountAtom)!;
    store.set(savedThreadViewsAccountAtom, { ...account, replacePending: () => false });
  });
  const remove = button('Delete Garden Club');
  act(() => remove.focus());
  clickViewButton(remove);
  expect(screen.getByRole('alert').textContent).toBe(
    'Could not update saved views on this device.'
  );
  expect(button('Garden Club')).toBeTruthy();
  expect(document.activeElement).toBe(remove);
});

it.each([true, false])(
  'projects agent presets and saved views for hasMindroomAgents=%s',
  (hasAgents) => {
    const humans = { ...unread, agent: 'exclude' } as const;
    const { onApplyView } = openPanel(
      hasAgents ? humans : unread,
      [
        ['Garden Club', { ...defaults, waiting: 'include' }],
        ['Design System', { ...defaults, agent: 'include' }],
        ['Weekly Triage', humans],
      ],
      undefined,
      'threads',
      hasAgents
    );
    expect(screen.queryByRole('button', { name: 'Garden Club' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Waiting on me' })).toBeNull();
    for (const name of ['Design System', 'Agents only', 'Humans only']) {
      expect(Boolean(screen.queryByRole('button', { name }))).toBe(hasAgents);
    }
    fireEvent.click(screen.getByRole('button', { name: 'Weekly Triage', pressed: true }));
    expect(onApplyView).toHaveBeenCalledWith(hasAgents ? humans : unread);
    expect(screen.queryByRole('dialog')).toBeNull();
  }
);
