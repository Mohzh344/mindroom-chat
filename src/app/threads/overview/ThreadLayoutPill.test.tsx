// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { ThreadLayoutPill } from './ThreadLayoutPill';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn, i18n: { language: 'en' } }) };
});

afterEach(cleanup);

it('shows only available layouts and reports the pressed one', () => {
  const onSelect = vi.fn();
  const { rerender } = render(
    <ThreadLayoutPill layout="list" showColumns={false} onSelect={onSelect} />
  );
  const group = screen.getByRole('group', { name: 'Thread layout' });
  expect(within(group).queryByRole('button', { name: 'Columns' })).toBeNull();
  expect(
    within(group).getByRole('button', { name: 'List', pressed: true }).dataset.layoutOption
  ).toBe('list');
  rerender(<ThreadLayoutPill layout="group" showColumns onSelect={onSelect} />);
  expect(
    within(group).getByRole('button', { name: 'Group', pressed: true }).dataset.layoutOption
  ).toBe('group');
  fireEvent.click(within(group).getByRole('button', { name: 'Columns', pressed: false }));
  expect(onSelect).toHaveBeenCalledWith('columns');
});

it.each(['List', 'Group', 'Columns'])('sizes the %s glyph in rem for Page Zoom', (name) => {
  render(<ThreadLayoutPill layout="list" showColumns onSelect={vi.fn()} />);
  const glyph = screen.getByRole('button', { name }).querySelector('svg');
  expect(glyph?.style.width).toBe('0.875rem');
  expect(glyph?.style.height).toBe('0.875rem');
});

it('supports arrow, Home and End navigation without accidentally switching layout', () => {
  const onSelect = vi.fn();
  render(<ThreadLayoutPill layout="list" showColumns onSelect={onSelect} />);
  const list = screen.getByRole('button', { name: 'List' });
  const group = screen.getByRole('button', { name: 'Group' });
  const columns = screen.getByRole('button', { name: 'Columns' });
  list.focus();
  fireEvent.keyDown(list, { key: 'ArrowRight' });
  expect(document.activeElement).toBe(group);
  fireEvent.keyDown(group, { key: 'End' });
  expect(document.activeElement).toBe(columns);
  fireEvent.keyDown(columns, { key: 'Home' });
  expect(document.activeElement).toBe(list);
  expect(onSelect).not.toHaveBeenCalled();
});
