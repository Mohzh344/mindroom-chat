import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it } from 'vitest';
import { RoomThreadOverview } from './RoomThreadOverview';
import { createDefaultThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';

const noop = () => undefined;

let renderer: ReactTestRenderer | undefined;
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

describe('the thread filter bar search', () => {
  it('starts collapsed even while a query filters the threads', () => {
    act(() => {
      renderer = create(
        <RoomThreadOverview
          hasMindroomAgents
          threadCount={1}
          totalThreadCount={4}
          state={{ ...createDefaultThreadFilterState(), freeText: 'launch', resolved: 'exclude' }}
          availableTags={[]}
          onSortDirectionChange={noop}
          onToggleThreadSortFreeze={noop}
          onReset={noop}
          onAddTag={noop}
          onRemoveTag={noop}
          onSearchQueryChange={noop}
        />
      );
    });
    const find = (name: string) =>
      renderer?.root.findAll((node) => typeof node.type === 'string' && name in node.props) ?? [];
    const one = (name: string) => {
      const [node] = find(name);
      if (!node) throw new Error(`no ${name}`);
      return node;
    };
    expect(find('data-search-input')).toHaveLength(0);
    expect(one('data-search-toggle').props['aria-expanded']).toBe(false);

    act(() => {
      one('data-search-toggle').props.onClick();
    });

    expect(one('data-search-input').props.value).toContain('launch');
  });
});
