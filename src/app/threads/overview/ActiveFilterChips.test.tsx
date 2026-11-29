// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import {
  createDefaultRoomThreadFilterState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { ActiveFilterChips } from './ActiveFilterChips';
import type { ThreadFilterView } from './threadFilterFacets';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn, i18n: { language: 'en' } }) };
});

afterEach(cleanup);

it.each<ThreadFilterView>(['compact', 'threads', 'space'])(
  'has no second row at rest in %s',
  (view) => {
    const { container } = render(
      <ActiveFilterChips
        state={createDefaultRoomThreadFilterState(view)}
        view={view}
        grouped={false}
        onUpdate={vi.fn()}
        onClear={vi.fn()}
      />
    );
    expect(container.firstChild).toBeNull();
  }
);

it('names each non-default filter and lets it be removed independently', () => {
  const defaults = createDefaultRoomThreadFilterState('compact');
  function Example() {
    const [state, setState] = useState<ThreadFilterState>({
      ...defaults,
      scope: { include: ['room:!sample:example.org'] },
      forMe: true,
      people: ['@sample:example.org'],
      resolved: 'include',
      snoozed: 'any',
      unread: 'exclude',
      streaming: 'include',
      time: { kind: 'within', days: 7 },
      tags: new Map([['sample', 'exclude']]),
      unsupportedQuery: 'example:value',
    });
    return (
      <ActiveFilterChips
        state={state}
        view="compact"
        grouped={false}
        onUpdate={setState}
        onClear={() => setState(defaults)}
        personLabels={new Map([['@sample:example.org', 'Sample Person']])}
        roomsFacet={{
          panel: null,
          labels: new Map([['room:!sample:example.org', 'Sample Room']]),
        }}
      />
    );
  }
  render(<Example />);
  const chips = within(screen.getByRole('group', { name: 'Active thread filters' }));
  for (const label of [
    'Include: Sample Room',
    'Person: Sample Person',
    'Excluded tag: sample',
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
  fireEvent.click(chips.getByRole('button', { name: 'Remove filter: Include: Sample Room' }));
  expect(chips.queryByRole('button', { name: /Sample Room/ })).toBeNull();
  fireEvent.click(chips.getByRole('button', { name: 'Remove filter: Time: Last 7 days' }));
  expect(chips.queryByRole('button', { name: /Time/ })).toBeNull();
  expect(chips.getByRole('button', { name: 'Remove filter: Done' })).toBeDefined();
  fireEvent.click(chips.getByRole('button', { name: 'Clear' }));
  expect(screen.queryByRole('group', { name: 'Active thread filters' })).toBeNull();
});

it('keeps grouped Space chips aligned with the effective restrictions', () => {
  const { rerender } = render(
    <ActiveFilterChips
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
    <ActiveFilterChips
      view="space"
      grouped
      state={{ ...createDefaultRoomThreadFilterState('space'), resolved: 'include' }}
      onUpdate={vi.fn()}
      onClear={vi.fn()}
    />
  );
  expect(screen.getByRole('button', { name: 'Remove filter: Done' })).toBeTruthy();
});

it('removes stale scope rules and each cross-room search filter from the same row', () => {
  const defaults = createDefaultRoomThreadFilterState('space');
  function Example() {
    const [state, setState] = useState<ThreadFilterState>({
      ...defaults,
      scope: { include: ['room:!gone'], exclude: ['space:!tech'] },
      waiting: 'exclude',
      dm: 'include',
      agent: 'exclude',
      inTerms: [{ value: 'Sample Space', state: 'include' }],
      fromTerms: [{ value: 'Sample Person', state: 'exclude' }],
      time: { kind: 'within', days: 7 },
    });
    return (
      <ActiveFilterChips
        state={state}
        view="space"
        grouped={false}
        roomsFacet={{ panel: null, labels: new Map([['space:!tech', 'Technology']]) }}
        onUpdate={setState}
        onClear={() => setState(defaults)}
      />
    );
  }
  render(<Example />);
  const row = screen.getByRole('group', { name: 'Active thread filters' });
  const chips = within(row);
  for (const value of [
    'Include: !gone',
    'Exclude: Technology',
    'Exclude: Waiting on me',
    'Direct messages',
    'Humans only',
    'in:"Sample Space"',
    '-from:"Sample Person"',
  ]) {
    const name = `Remove filter: ${value}`;
    fireEvent.click(chips.getByRole('button', { name }));
    expect(chips.queryByRole('button', { name })).toBeNull();
    expect(screen.getByRole('group', { name: 'Active thread filters' })).toBe(row);
    expect(chips.getByRole('button', { name: 'Remove filter: Time: Last 7 days' })).toBeTruthy();
  }
  fireEvent.click(chips.getByRole('button', { name: 'Clear' }));
  expect(screen.queryByRole('group', { name: 'Active thread filters' })).toBeNull();
});
