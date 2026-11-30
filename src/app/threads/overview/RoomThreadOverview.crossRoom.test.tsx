// @vitest-environment jsdom
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { afterEach, expect, it, vi } from 'vitest';
import {
  applyThreadSearchQuery,
  createDefaultThreadFilterState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import {
  pendingSavedThreadViewsAtom,
  savedThreadViewsAccountAtom,
  saveSavedThreadView,
} from '../../event-store/threads/savedThreadViews';
import { RoomThreadOverview } from './RoomThreadOverview';
import { useDebouncedThreadSearch } from './useDebouncedThreadSearch';

const noop = () => undefined;
const overviewProps = {
  crossRoomDsl: true,
  hasMindroomAgents: false,
  threadCount: 1,
  totalThreadCount: 3,
  availableTags: [],
  onSortDirectionChange: noop,
  onToggleThreadSortFreeze: noop,
  onReset: noop,
  onAddTag: noop,
  onRemoveTag: noop,
};
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('offers cross-room search and a single Time filter without agents', () => {
  const initialQuery = 'in:"sample space"';
  function Overview() {
    const [state, setState] = useState(() =>
      applyThreadSearchQuery(createDefaultThreadFilterState(), initialQuery, false, {
        crossRoom: true,
      })
    );
    return (
      <RoomThreadOverview
        {...overviewProps}
        state={state}
        onSearchQueryChange={(query) =>
          setState((prev) => applyThreadSearchQuery(prev, query, false, { crossRoom: true }))
        }
      />
    );
  }
  render(<Overview />);

  const toolbar = within(screen.getByRole('toolbar', { name: 'Thread filters' }));
  expect(toolbar.getAllByRole('button', { name: 'Time' })).toHaveLength(1);
  expect(toolbar.queryByRole('button', { name: 'Activity recency' })).toBeNull();
  fireEvent.click(toolbar.getByRole('button', { name: 'Search threads' }));

  const input = toolbar.getByRole<HTMLInputElement>('textbox', { name: 'Search threads' });
  expect(input.placeholder).toBe('Search: in:… from:…');
  expect(input.value).toBe(initialQuery);

  // The committed query normalizes whitespace, but the input must not overwrite the draft.
  const draft = 'from:"sample person" ';
  fireEvent.change(input, { target: { value: draft } });
  expect(input.value).toBe(draft);
});

it('saves draft searches, reapplies views, and restores focus on chip removal', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const defaults = createDefaultThreadFilterState();
  const garden = { ...defaults, freeText: 'Garden Club' };
  const store = createStore();
  const userId = '@tester:example.org';
  store.set(savedThreadViewsAccountAtom, { userId, views: {}, legacyViews: {} });
  store.set(pendingSavedThreadViewsAtom, { userId, deviceId: 'GARDEN', edits: {} });
  saveSavedThreadView(store, 'Garden Club', garden);
  saveSavedThreadView(store, 'Design System', { ...defaults, freeText: 'Design System' });

  function Overview() {
    const [state, setState] = useState(garden);
    const [searchResetKey, setSearchResetKey] = useState(0);
    const { update, search, clear, read } = useDebouncedThreadSearch(setState, false, {
      crossRoom: true,
      delayMs: 250,
    });
    const applyView = (filter: ThreadFilterState) => {
      clear();
      setState(filter);
      setSearchResetKey((key) => key + 1);
    };
    return (
      <RoomThreadOverview
        {...overviewProps}
        view="space"
        state={state}
        searchResetKey={searchResetKey}
        savedViewsControls={{
          getCurrentViewState: () => read(state),
          onApplyView: applyView,
        }}
        onSearchQueryChange={search}
        onUpdateFilters={update}
        onReset={() => applyView(defaults)}
      />
    );
  }
  render(
    <Provider store={store}>
      <Overview />
    </Provider>
  );

  const chips = () => within(screen.getByRole('group', { name: 'Active thread filters' }));
  expect(screen.queryByRole('group', { name: 'Active thread filters' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Filters Garden Club' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Search threads' }));
  const input = screen.getByRole('textbox', { name: 'Search threads' });
  const type = (value: string) => {
    act(() => input.focus());
    fireEvent.change(input, { target: { value } });
  };
  const openFilters = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

  type('Design System');
  expect(screen.getByRole('button', { name: 'Filters Design System' })).toBeTruthy();

  type('Weekly Triage');
  openFilters('Filters');
  expect(chips().queryByRole('button', { name: 'Design System' })).toBeNull();
  const popover = within(screen.getByRole('dialog', { name: 'Filters' }));
  fireEvent.click(popover.getByRole('button', { name: 'Save filter' }));
  const name = screen.getByRole('textbox', { name: 'View name' });
  expect(document.activeElement).toBe(name);
  fireEvent.change(name, { target: { value: 'Weekly Triage' } });
  fireEvent.submit(name.closest('form')!);
  expect(chips().getByRole('button', { name: 'Weekly Triage' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Weekly Triage', pressed: true })).toBeTruthy();

  fireEvent.keyDown(name, { key: 'Escape' });
  // Reverting to the canonical query must replace the match from the previous draft.
  type('Garden Club');
  expect(screen.getByRole('button', { name: 'Filters Garden Club' })).toBeTruthy();

  type('');
  openFilters('Filters');
  expect(screen.getByRole('button', { name: 'Everything', pressed: true })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Garden Club', pressed: false }));
  expect(input).toHaveProperty('value', 'Garden Club');
  expect(screen.getByRole('button', { name: 'Filters Garden Club' })).toBeTruthy();

  type('Design System ');
  act(() => void vi.runOnlyPendingTimers());
  expect(input).toHaveProperty('value', 'Design System ');
  const activateWithKeyboard = (button: HTMLElement) => {
    button.focus();
    // JSDOM does not synthesize the native click from a keypress.
    fireEvent.click(button, { detail: 0 });
  };
  openFilters('Filters Design System');
  activateWithKeyboard(chips().getByRole('button', { name: 'Remove filter: Design System' }));
  expect(input).toHaveProperty('value', '');
  expect(screen.queryByRole('group', { name: 'Active thread filters' })).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Saved', selected: true }));

  type('Garden Club from:"Design System"');
  act(() => void vi.runOnlyPendingTimers());
  openFilters('Filters');
  activateWithKeyboard(
    chips().getByRole('button', { name: 'Remove filter: from:"Design System"' })
  );
  expect(input).toHaveProperty('value', 'Garden Club');
  expect(document.activeElement).toBe(chips().getByRole('button', { name: 'Garden Club' }));
});
