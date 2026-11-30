// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState, type ComponentProps } from 'react';
import {
  createDefaultRoomThreadFilterState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { ActiveFilterChips, useActiveFilterChips } from './ActiveFilterChips';
import type { UpdateThreadFilters } from './threadFilterFacets';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn, i18n: { language: 'en' } }) };
});

afterEach(cleanup);

function TestChips({
  state,
  view,
  grouped,
  roomsFacet,
  personLabels,
  matchedSavedView,
  ...props
}: Parameters<typeof useActiveFilterChips>[0] &
  Omit<ComponentProps<typeof ActiveFilterChips>, 'chips'>) {
  const chips = useActiveFilterChips({
    state,
    view,
    grouped,
    roomsFacet,
    personLabels,
    matchedSavedView,
  });
  return <ActiveFilterChips {...props} chips={chips} />;
}

it.each([
  ['compact', false],
  ['threads', false],
  ['space', false],
  ['space', true],
] as const)('renders no chip group without active chips in %s (For me: %s)', (view, forMe) => {
  const { container } = render(
    <TestChips
      state={{ ...createDefaultRoomThreadFilterState(view), forMe }}
      view={view}
      grouped={false}
      onUpdate={vi.fn()}
      onClear={vi.fn()}
    />
  );
  expect(container.firstChild).toBeNull();
});

it('names each non-default filter and lets it be removed independently', () => {
  const defaults = createDefaultRoomThreadFilterState('compact');
  const openFacet = vi.fn();
  function Example() {
    const [state, setState] = useState<ThreadFilterState>({
      ...defaults,
      scope: { include: ['room:!garden:example.org'] },
      forMe: true,
      people: ['@sam:example.org'],
      resolved: 'include',
      snoozed: 'any',
      unread: 'exclude',
      streaming: 'include',
      time: { kind: 'within', days: 7 },
      tags: new Map([['Design System', 'exclude']]),
      unsupportedQuery: 'example:value',
    });
    return (
      <TestChips
        state={state}
        view="compact"
        grouped={false}
        onUpdate={setState}
        onClear={() => setState(defaults)}
        canOpenRoomsFacet
        canOpenPeopleFacet
        onOpenFacet={openFacet}
        personLabels={new Map([['@sam:example.org', 'Sam']])}
        roomsFacet={{
          panel: null,
          labelOf: () => 'Garden Club',
        }}
      />
    );
  }
  render(<Example />);
  const chips = within(screen.getByRole('group', { name: 'Active thread filters' }));
  for (const label of [
    'Include: Garden Club',
    'Person: Sam',
    'Excluded tag: Design System',
    'Time: Last 7 days',
    'Include Snoozed',
    'Done',
    'Streaming',
    'Read only',
    'Unsupported query: example:value',
  ]) {
    expect(chips.getByRole('button', { name: `Remove filter: ${label}` })).toBeDefined();
  }
  expect(chips.queryByRole('button', { name: /For me/ })).toBeNull();
  const room = chips.getByRole('button', { name: 'Include: Garden Club' });
  expect(within(room).getByText('Garden Club').getAttribute('title')).toBe('Garden Club');
  fireEvent.click(room);
  expect(openFacet).toHaveBeenLastCalledWith('rooms');
  const person = chips.getByRole('button', { name: 'Person: Sam' });
  expect(within(person).getByText('Sam').getAttribute('dir')).toBe('auto');
  fireEvent.click(person);
  expect(openFacet).toHaveBeenLastCalledWith('people');
  fireEvent.click(chips.getByRole('button', { name: 'Remove filter: Include: Garden Club' }));
  expect(document.activeElement).toBe(document.body);
  expect(chips.queryByRole('button', { name: /Garden Club/ })).toBeNull();
  fireEvent.click(chips.getByRole('button', { name: 'Remove filter: Time: Last 7 days' }));
  expect(chips.queryByRole('button', { name: /Time/ })).toBeNull();
  expect(chips.getByRole('button', { name: 'Remove filter: Done' })).toBeDefined();
  expect(chips.queryByRole('button', { name: /^(Clear|Save filter)$/ })).toBeNull();
});

it('preserves Arabic DM label isolates and reveals controls in a raw scope ID', () => {
  const label = 'رسالة مباشرة · \u2068Sam\u2069';
  const state: ThreadFilterState = {
    ...createDefaultRoomThreadFilterState('space'),
    scope: { include: ['room:!dm\u2068Sam\u2069:example.org'] },
  };
  const props = {
    state,
    view: 'space' as const,
    grouped: false,
    onUpdate: vi.fn(),
    onClear: vi.fn(),
  };
  const { rerender } = render(
    <TestChips {...props} roomsFacet={{ panel: null, labelOf: () => label }} />
  );

  const chipLabel = screen.getByTitle(label);
  expect(chipLabel.textContent).toBe(label);
  expect(chipLabel.getAttribute('dir')).toBe('auto');
  expect(screen.queryByText(/<U\+206[89]>/)).toBeNull();

  rerender(<TestChips {...props} />);
  const fallback = '!dm<U+2068>Sam<U+2069>:example.org';
  expect(screen.getByTitle(fallback).textContent).toBe(fallback);
});

it('keeps grouped Space chips aligned with the effective restrictions', () => {
  const { rerender } = render(
    <TestChips
      view="space"
      grouped
      state={{
        ...createDefaultRoomThreadFilterState('space'),
        resolved: 'exclude',
        snoozed: 'exclude',
      }}
      onUpdate={vi.fn()}
      onClear={vi.fn()}
    />
  );
  expect(screen.queryByRole('group', { name: 'Active thread filters' })).toBeNull();
  rerender(
    <TestChips
      view="space"
      grouped
      state={{ ...createDefaultRoomThreadFilterState('space'), resolved: 'include' }}
      onUpdate={vi.fn()}
      onClear={vi.fn()}
    />
  );
  expect(screen.getByRole('button', { name: 'Remove filter: Done' })).toBeTruthy();
});

it('removes stale scope rules and each cross-room search filter individually', () => {
  const defaults = createDefaultRoomThreadFilterState('space');
  function Example() {
    const [state, setState] = useState<ThreadFilterState>({
      ...defaults,
      scope: { exclude: ['room:!gone'] },
      waiting: 'exclude',
      dm: 'include',
      agent: 'exclude',
      inTerms: [{ value: 'Garden Club', state: 'include' }],
      fromTerms: [{ value: 'Sam', state: 'exclude' }],
      time: { kind: 'within', days: 7 },
    });
    return (
      <TestChips
        state={state}
        view="space"
        grouped={false}
        roomsFacet={{ panel: null, labelOf: () => '!gone' }}
        onUpdate={setState}
        onClear={() => setState(defaults)}
      />
    );
  }
  render(<Example />);
  const row = screen.getByRole('group', { name: 'Active thread filters' });
  const chips = within(row);
  expect(chips.getByText('in:"Garden Club"').getAttribute('title')).toBe('in:"Garden Club"');
  expect(chips.getByText('Exclude: !gone').getAttribute('title')).toBe('Exclude: !gone');
  for (const value of [
    'Exclude: !gone',
    'Exclude: Waiting on me',
    'Direct messages',
    'Humans only',
    'in:"Garden Club"',
    '-from:Sam',
  ]) {
    const name = `Remove filter: ${value}`;
    fireEvent.click(chips.getByRole('button', { name }));
    expect(chips.queryByRole('button', { name })).toBeNull();
    expect(screen.getByRole('group', { name: 'Active thread filters' })).toBe(row);
    expect(chips.getByRole('button', { name: 'Remove filter: Time: Last 7 days' })).toBeTruthy();
  }
  fireEvent.click(chips.getByRole('button', { name: 'Remove filter: Time: Last 7 days' }));
  expect(screen.queryByRole('group', { name: 'Active thread filters' })).toBeNull();
});

it('collapses facet rules and keeps focus on the next chip or selected tab after removal', () => {
  const defaults = createDefaultRoomThreadFilterState('space');
  function Example() {
    const [state, setState] = useState<ThreadFilterState>({
      ...defaults,
      scope: { include: ['room:!garden:example.org'], exclude: ['room:!design:example.org'] },
      people: ['@garden:example.org', '@design:example.org'],
      tags: new Map([
        ['design', 'include'],
        ['garden', 'exclude'],
        ['triage', 'any'],
      ]),
    });
    return (
      <div data-filters-popover="true">
        <div role="tablist">
          <button type="button" role="tab" aria-selected="true">
            Tags
          </button>
        </div>
        <TestChips
          state={state}
          view="space"
          grouped={false}
          onUpdate={setState}
          onClear={() => setState(defaults)}
        />
      </div>
    );
  }
  render(<Example />);
  const chips = within(screen.getByRole('group', { name: 'Active thread filters' }));
  const remove = (label: string) =>
    chips.getByRole('button', { name: `Remove filter: ${label} (2)` });
  const people = remove('People');
  expect(chips.getAllByRole('button')).toHaveLength(3);
  for (const label of ['Tags', 'Rooms']) {
    const button = remove(label);
    button.focus();
    fireEvent.click(button);
    expect(document.activeElement).toBe(people);
  }
  fireEvent.click(people);
  expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Tags', selected: true }));
  expect(screen.queryByRole('group', { name: 'Active thread filters' })).toBeNull();
});

it('keeps Scheduled and Idle remove-only and still resets status OR mode', () => {
  const state = {
    ...createDefaultRoomThreadFilterState('space'),
    scheduled: 'include',
    idle: 'exclude',
    unread: 'include',
    statusMode: 'or',
  } as const;
  const onUpdate = vi.fn<UpdateThreadFilters>();
  render(
    <TestChips
      state={state}
      view="space"
      grouped={false}
      onOpenFacet={vi.fn()}
      onUpdate={onUpdate}
      onClear={vi.fn()}
    />
  );
  for (const label of ['Scheduled', 'Excluded status: Idle']) {
    const button = screen.getByRole('button', { name: `Remove filter: ${label}` });
    expect(within(button).getByText(label)).toBeTruthy();
    expect(screen.queryByRole('button', { name: label })).toBeNull();
  }
  fireEvent.click(screen.getByRole('button', { name: 'Remove filter: Scheduled' }));
  expect(onUpdate.mock.calls[0]?.[0](state)).toEqual({
    ...state,
    scheduled: 'any',
    statusMode: 'and',
  });
});

it('moves focus to the saved view name when removing an extra chip restores the match', () => {
  const state = { ...createDefaultRoomThreadFilterState('space'), unread: 'include' } as const;
  const view = { id: 'weekly-triage', name: 'Weekly Triage', state, createdAt: 1, updatedAt: 1 };
  const onOpenFacet = vi.fn();
  const onClear = vi.fn();
  function Example() {
    const [active, setActive] = useState<ThreadFilterState>({
      ...state,
      tags: new Map([['Design System', 'include']]),
    });
    return (
      <TestChips
        state={active}
        view="space"
        grouped={false}
        matchedSavedView={active.tags.size ? undefined : view}
        onOpenFacet={onOpenFacet}
        onUpdate={setActive}
        onClear={onClear}
      />
    );
  }
  render(<Example />);
  const onUnreadFocus = vi.fn();
  screen.getByRole('button', { name: 'Unread only' }).addEventListener('focus', onUnreadFocus);
  const extra = screen.getByRole('button', { name: 'Remove filter: Tag: Design System' });
  extra.focus();
  fireEvent.click(extra);
  const saved = screen.getByRole('button', { name: 'Weekly Triage' });
  expect(screen.getAllByRole('button')).toHaveLength(2);
  expect(onUnreadFocus).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(saved);
  fireEvent.click(saved);
  expect(onOpenFacet).toHaveBeenCalledWith('saved');
  const remove = screen.getByRole('button', { name: 'Remove filter: Weekly Triage' });
  remove.focus();
  fireEvent.click(remove);
  expect(document.activeElement).toBe(remove);
  expect(onClear).toHaveBeenCalledOnce();
});
