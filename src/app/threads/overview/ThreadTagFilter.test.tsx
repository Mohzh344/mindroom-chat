// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TriState } from '../../event-store/threads/roomThreadOverviewModel';
import { TagFilterPanel } from './ThreadTagFilter';

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn }) };
});

afterEach(cleanup);

const TAGS = ['backend', 'bug', 'docs', 'frontend', 'urgent'];
const COUNTS = { backend: 2, bug: 5, frontend: 2, urgent: 9 };

const setup = (selected: Array<[string, TriState]> = []) => {
  const handlers = { onAdd: vi.fn(), onRemove: vi.fn() };
  const view = (chosen: Array<[string, TriState]>) => (
    <TagFilterPanel tags={TAGS} counts={COUNTS} selected={new Map(chosen)} {...handlers} />
  );
  const { container } = render(view(selected));
  const panel = () => container.querySelector<HTMLElement>('[data-tag-filter-panel]');
  const search = () => container.querySelector<HTMLInputElement>('[data-tag-filter-search]')!;
  const option = (tag: string) =>
    container.querySelector<HTMLElement>(`[data-tag-option="${tag}"]`)!;
  const box = (tag: string) => within(option(tag)).getByRole<HTMLInputElement>('checkbox');
  const listed = () =>
    [...container.querySelectorAll<HTMLElement>('[data-tag-option]')].map(
      (row) => row.dataset.tagOption
    );
  return {
    ...handlers,
    panel,
    search,
    option,
    box,
    listed,
  };
};

describe('the Tags panel', () => {
  it('lists every tag, most used first, with thread counts', () => {
    const tags = setup();
    expect(tags.listed()).toEqual(['urgent', 'bug', 'backend', 'frontend', 'docs']);
    expect(tags.option('urgent').textContent).toBe('urgent9');
    // A tag no thread carries shows no count.
    expect(tags.option('docs').textContent).toBe('docs');
    expect(tags.box('docs').checked).toBe(false);
  });

  it('narrows the list as the search is typed, and says when nothing matches', () => {
    const tags = setup();
    fireEvent.change(tags.search(), { target: { value: 'END' } });
    expect(tags.listed()).toEqual(['backend', 'frontend']);
    fireEvent.change(tags.search(), { target: { value: 'nothing' } });
    expect(tags.listed()).toEqual([]);
    expect(tags.panel()?.textContent).toContain('No tags match');
  });

  it('checks and unchecks tags, staying open for more choices', () => {
    const tags = setup([['bug', 'include']]);
    expect(tags.box('bug').checked).toBe(true);
    fireEvent.click(tags.box('urgent'));
    expect(tags.onAdd).toHaveBeenCalledWith('urgent');
    fireEvent.click(tags.box('bug'));
    expect(tags.onRemove).toHaveBeenCalledWith('bug');
    expect(tags.panel()).not.toBeNull();
  });

  it('shows a tag the filter hides as checked and excluded; unchecking drops that filter', () => {
    const tags = setup([['docs', 'exclude']]);
    expect(tags.box('docs').checked).toBe(true);
    expect(tags.option('docs').textContent).toContain('Excluded');
    expect(tags.option('bug').textContent).not.toContain('Excluded');
    fireEvent.click(tags.box('docs'));
    expect(tags.onRemove).toHaveBeenCalledWith('docs');
    expect(tags.onAdd).not.toHaveBeenCalled();
  });

  it('moves through the search and the tags with the arrow keys and toggles with Enter', () => {
    const tags = setup();
    fireEvent.keyDown(tags.search(), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(tags.box('urgent'));
    fireEvent.keyDown(tags.box('urgent'), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(tags.box('bug'));
    fireEvent.keyDown(tags.box('bug'), { key: 'Enter' });
    expect(tags.onAdd).toHaveBeenCalledWith('bug');
    fireEvent.keyDown(tags.box('bug'), { key: 'ArrowUp' });
    fireEvent.keyDown(tags.box('urgent'), { key: 'ArrowUp' });
    expect(document.activeElement).toBe(tags.search());
    // Up from the search wraps to the last tag.
    fireEvent.keyDown(tags.search(), { key: 'ArrowUp' });
    expect(document.activeElement).toBe(tags.box('docs'));
  });

  it('clears the tag search on the first Escape', () => {
    const tags = setup();
    fireEvent.change(tags.search(), { target: { value: 'bug' } });
    fireEvent.keyDown(tags.search(), { key: 'Escape' });
    expect(tags.search().value).toBe('');
  });

  it('names the search field and each checkbox', () => {
    const tags = setup();
    expect(screen.getByRole('searchbox', { name: 'Search tags' })).toBe(tags.search());
    expect(screen.getByRole('checkbox', { name: 'urgent' })).toBe(tags.box('urgent'));
  });
});

it('embeds the same searchable tag options without a nested dialog', () => {
  const onAdd = vi.fn();
  const { container } = render(
    <TagFilterPanel tags={TAGS} selected={new Map()} onAdd={onAdd} onRemove={vi.fn()} />
  );
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(container.querySelector('[data-tag-filter-panel]')).not.toBeNull();
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'urgent' } });
  fireEvent.click(screen.getByRole('checkbox', { name: 'urgent' }));
  expect(onAdd).toHaveBeenCalledWith('urgent');
});
