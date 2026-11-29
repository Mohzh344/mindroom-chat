// @vitest-environment jsdom
import { useState } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import {
  createDefaultThreadFilterState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { ActiveFilterChips } from './ActiveFilterChips';
import { scopeFixture } from './roomScopeGroups.test.shared';

afterEach(cleanup);

it('shows stale scope rules and removes exactly one active filter before Reset clears the rest', () => {
  const { groups } = scopeFixture();
  const initial: ThreadFilterState = {
    ...createDefaultThreadFilterState(),
    scope: { include: ['room:!gone'], exclude: ['space:!tech'] },
    unread: 'include',
    recency: '7d',
    waiting: 'exclude',
    dm: 'include',
    agent: 'exclude',
    inTerms: [{ value: 'Sample Space', state: 'include' }],
    fromTerms: [{ value: 'Sample Person', state: 'exclude' }],
    tags: new Map([['review', 'exclude']]),
    freeText: 'sample',
    forMe: true,
    people: ['@taylor:example.org'],
  };
  function Filters() {
    const [state, setState] = useState(initial);
    return (
      <ActiveFilterChips
        state={state}
        groups={groups}
        rooms={[]}
        onChange={setState}
        onReset={() => setState(createDefaultThreadFilterState())}
      />
    );
  }
  render(<Filters />);
  const bar = within(screen.getByRole('group', { name: 'Active thread filters' }));
  const chip = (label: string) => bar.getByRole('button', { name: `Remove filter: ${label}` });
  fireEvent.click(chip('Include: !gone'));
  expect(bar.queryByText('Include: !gone')).toBeNull();
  for (const label of [
    'Exclude: Technology',
    'Unread',
    'Last 7 days',
    'Exclude: Waiting on me',
    'Direct messages',
    'Humans only',
    'in:"Sample Space"',
    '-from:"Sample Person"',
    'Exclude: Tag: review',
    'Search: sample',
    'For me',
    '@taylor:example.org',
  ]) {
    expect(chip(label)).toBeTruthy();
  }
  fireEvent.click(chip('in:"Sample Space"'));
  expect(bar.queryByText('in:"Sample Space"')).toBeNull();
  expect(chip('-from:"Sample Person"')).toBeTruthy();
  fireEvent.click(chip('Search: sample'));
  expect(bar.queryByText('Search: sample')).toBeNull();
  expect(chip('Exclude: Tag: review')).toBeTruthy();
  fireEvent.click(bar.getByRole('button', { name: 'Reset' }));
  expect(screen.queryByRole('group', { name: 'Active thread filters' })).toBeNull();
});
