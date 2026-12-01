// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createDefaultRoomThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import { RoomThreadOverview, type RoomThreadOverviewProps } from './RoomThreadOverview';

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn, i18n: { language: 'en' } }) };
});

afterEach(cleanup);
const props: RoomThreadOverviewProps = {
  view: 'compact',
  hasMindroomAgents: true,
  threadCount: 3,
  totalThreadCount: 3,
  state: createDefaultRoomThreadFilterState('compact'),
  availableTags: [],
  onSortDirectionChange: vi.fn(),
  onToggleThreadSortFreeze: vi.fn(),
  onReset: vi.fn(),
  onAddTag: vi.fn(),
  onRemoveTag: vi.fn(),
  onSearchQueryChange: vi.fn(),
};

it('hides only sort and freeze while grouped, and keeps the rest of the toolbar', () => {
  const onSelectLayout = vi.fn();
  const onToggleForMe = vi.fn();
  const { container, rerender } = render(
    <RoomThreadOverview {...props} onToggleForMe={onToggleForMe} onSelectLayout={onSelectLayout} />
  );
  expect(container.querySelector('[data-sort-by]')).not.toBeNull();
  expect(container.querySelector('[data-thread-sort-freeze]')).not.toBeNull();
  expect(container.querySelector('[data-active-filter-chips]')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Columns' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Group' }));
  expect(onSelectLayout).toHaveBeenCalledWith('group');
  rerender(
    <RoomThreadOverview
      {...props}
      layout="group"
      onSelectLayout={onSelectLayout}
      onToggleForMe={onToggleForMe}
      showColumns
    />
  );
  expect(container.querySelector('[data-sort-by]')).toBeNull();
  expect(container.querySelector('[data-thread-sort-freeze]')).toBeNull();
  expect(screen.getByRole('button', { name: 'Group', pressed: true })).toBeDefined();
  expect(screen.getByRole('button', { name: 'Columns', pressed: false })).toBeDefined();
  expect(screen.getByRole('button', { name: 'Filters' })).toBeDefined();
  expect(screen.getByRole('button', { name: 'Time' })).toBeDefined();
  expect(screen.getByRole('button', { name: 'Search threads' })).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: 'For me', pressed: false }));
  expect(onToggleForMe).toHaveBeenCalledOnce();
});

it('opens statistics from the count and returns focus on Escape', () => {
  const { container, rerender } = render(<RoomThreadOverview {...props} ignoredCount={2} />);
  const count = screen.getByRole('button', { name: 'Thread statistics: 3 threads' });
  expect(count).toBe(container.querySelector('[data-thread-count][data-info-button]'));
  fireEvent.click(count);
  const stats = screen.getByRole('dialog');
  expect(stats.hasAttribute('data-owns-focus')).toBe(true);
  expect(document.activeElement).toBe(stats);
  expect(within(stats).getByText('Ignored').parentElement?.textContent).toBe('Ignored2');
  rerender(<RoomThreadOverview {...props} ignoredCount={0} />);
  expect(within(stats).queryByText('Ignored')).toBeNull();
  fireEvent.keyDown(stats, { key: 'Escape' });
  expect(document.activeElement).toBe(count);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('offers cleanup before search only when there are eligible threads', () => {
  const onOpen = vi.fn();
  const { rerender } = render(<RoomThreadOverview {...props} />);
  expect(screen.queryByRole('button', { name: /Clean up/ })).toBeNull();
  rerender(<RoomThreadOverview {...props} staleCleanup={{ count: 0, days: 30, onOpen }} />);
  expect(screen.queryByRole('button', { name: /Clean up/ })).toBeNull();
  rerender(<RoomThreadOverview {...props} staleCleanup={{ count: 4, days: 30, onOpen }} />);
  const button = screen.getByRole('button', { name: 'Clean up · 4' });
  expect(button.dataset.staleCleanupTrigger).toBe('toolbar');
  expect(
    button.compareDocumentPosition(screen.getByRole('button', { name: 'Search threads' }))
  ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  fireEvent.click(button);
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(button);
});
