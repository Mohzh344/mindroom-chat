// @vitest-environment jsdom
import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { translateFromEn } from '../../../test/utils/i18n';
import type { ThreadScopeRules } from '../../event-store/threads/roomThreadOverviewModel';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { scopeFixture } from './roomScopeGroups.test.shared';
import { getScopeRuleLabel, SCOPE_GROUP_LABELS, toggleScopeRule } from './roomScopeGroups';
import { ScopeRoomFilter } from './ScopeRoomFilter';

const renderFilter = (spaceId?: string) => {
  const { mx, groups } = scopeFixture(spaceId);
  function Filter() {
    const [rules, setRules] = useState<ThreadScopeRules>();
    return (
      <ScopeRoomFilter
        appWide={!spaceId}
        groups={groups}
        labelOf={(id) =>
          getScopeRuleLabel(id, groups.options, (group) => translateFromEn(SCOPE_GROUP_LABELS[group]))
        }
        rules={rules}
        roomCounts={new Map([['!api', 4]])}
        onToggle={(id, mode) => setRules((prev) => toggleScopeRule(prev, mode, id))}
      />
    );
  }
  const view = render(
    <MatrixClientProvider value={mx}>
      <Filter />
    </MatrixClientProvider>
  );
  return view;
};

afterEach(cleanup);

it('shows the app-wide groups, searches nested rooms by alias, and matches descendant rows for a Space name', () => {
  const { container } = renderFilter();
  expect(screen.getByText('Spaces')).toBeTruthy();
  for (const name of [
    'Technology',
    'Platform',
    'Writing',
    'Unspaced Rooms',
    'Direct messages',
    'Agents',
  ]) {
    expect(screen.getByRole('checkbox', { name: `Include: ${name}` })).toBeTruthy();
    expect(screen.getByRole('button', { name: `Exclude: ${name}` })).toBeTruthy();
  }
  expect(screen.getByRole('checkbox', { name: 'Include: DM · Taylor' })).toBeTruthy();
  expect(screen.getByRole('checkbox', { name: 'Include: Agent · Helper' })).toBeTruthy();
  const search = screen.getByRole('searchbox');
  fireEvent.change(search, { target: { value: '#service' } });
  expect(screen.getByRole('checkbox', { name: 'Include: Technology' })).toBeTruthy();
  expect(screen.getByRole('checkbox', { name: 'Include: Platform' })).toBeTruthy();
  expect(screen.queryByRole('checkbox', { name: 'Include: Writing' })).toBeNull();
  expect(container.querySelector('[data-room-option="!api"] img')).toBeTruthy();
  expect(container.querySelector('[data-room-option="!api"]')?.textContent).toBe('API4');
  fireEvent.change(search, { target: { value: 'platform' } });
  expect(screen.getByRole('checkbox', { name: 'Include: Shared' })).toBeTruthy();
  expect(screen.queryByRole('checkbox', { name: 'Include: Drafts' })).toBeNull();
});

it('limits the Space picker to that subtree and switches an individual rule between Include and Exclude', () => {
  renderFilter('!tech');
  for (const label of ['Writing', 'Unspaced Rooms', 'Direct messages', 'Agents']) {
    expect(screen.queryByRole('checkbox', { name: `Include: ${label}` })).toBeNull();
  }
  const include = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Include: Shared' });
  const exclude = screen.getByRole('button', { name: 'Exclude: Shared' });
  fireEvent.click(include);
  expect(include.checked).toBe(true);
  fireEvent.click(exclude);
  expect(include.checked).toBe(false);
  expect(exclude.getAttribute('aria-pressed')).toBe('true');
  expect(screen.queryByRole('button', { name: /clear/i })).toBeNull();
  fireEvent.click(exclude);
  expect(exclude.getAttribute('aria-pressed')).toBe('false');
});
