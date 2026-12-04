import React from 'react';
import { act, create, type ReactTestInstance } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { RoomThreadOverview } from './RoomThreadOverview';
import type { ThreadFilterState } from './RoomThreadOverview';
import { normalizeThreadSearchText } from '../../event-store/threads/roomThreadOverviewModel';
import {
  applyParsedThreadFilterQuery,
  parseThreadFilterQuery,
} from '../../event-store/threads/threadFilterDsl';

const { passthrough } = vi.hoisted(() => ({
  passthrough: 'div',
}));

vi.mock('folds', async (importOriginal) => {
  const actual = await importOriginal<typeof import('folds')>();

  return {
    ...actual,
    Box: passthrough,
    Chip: passthrough,
    Icon: passthrough,
    Text: passthrough,
    Tooltip: passthrough,
    TooltipProvider: ({ children }: { children: (ref: null) => React.ReactNode }) => children(null),
  };
});

vi.mock('./RoomThreadOverview.css', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./RoomThreadOverview.css')>()),
  Overview: 'Overview',
  ToolbarHeader: 'ToolbarHeader',
  ToggleButton: 'ToggleButton',
  CompactCount: 'CompactCount',
  CompactCountValue: 'CompactCountValue',
  SortButton: 'SortButton',
  SortButtonActive: 'SortButtonActive',
  BarToggleLabel: 'BarToggleLabel',
  TightTriggerLabel: 'TightTriggerLabel',
  TightTriggerIcon: 'TightTriggerIcon',
  NARROW_BAR: '(max-width: 40rem)',
  PauseButtonActive: 'PauseButtonActive',
  EmptyState: 'EmptyState',
  ResetLink: 'ResetLink',
  FilterContainer: 'FilterContainer',
  FilterButton: 'FilterButton',
  FilterButtonBase: 'FilterButtonBase',
  SplitFilterContainer: 'SplitFilterContainer',
  SplitFilterShrink: 'SplitFilterShrink',
  SplitFilterButton: 'SplitFilterButton',
  FilterDropdown: 'FilterDropdown',
  BoundedPopover: 'BoundedPopover',
  InfoContainer: 'InfoContainer',
  InfoButton: 'InfoButton',
  SearchButtonFiltering: 'SearchButtonFiltering',
  InfoPopover: 'InfoPopover',
  InfoStatRow: 'InfoStatRow',
  InfoSectionDivider: 'InfoSectionDivider',
  SearchContainer: 'SearchContainer',
  SearchInput: 'SearchInput',
}));

vi.mock('../../messages/ThreadIndicator.css', () => ({
  ThreadStreamingDot: 'ThreadStreamingDot',
  ThreadScheduledIcon: 'ThreadScheduledIcon',
}));

vi.mock('@tabler/icons-react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tabler/icons-react')>();

  return {
    ...actual,
    IconCalendarEvent: 'icon-calendar-event',
    IconChevronDown: 'icon-chevron-down',
    IconInfoCircle: 'icon-info-circle',
    IconLayoutList: 'icon-layout-list',
    IconLayoutRows: 'icon-layout-rows',
    IconLock: 'icon-lock',
    IconLockOpen: 'icon-lock-open',
    IconMessages: 'icon-messages',
    IconSortAscending: 'icon-sort-ascending',
    IconSortDescending: 'icon-sort-descending',
    IconZzz: 'icon-zzz',
  };
});

vi.mock('classnames', () => ({
  default: (...args: (string | boolean | undefined | null)[]) => args.filter(Boolean).join(' '),
}));

// Resolve t() keys against the real en.json so the aria/tooltip assertions
// below keep checking user-visible English copy.
vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return {
    useTranslation: () => ({ t: translateFromEn, i18n: { language: 'en' } }),
  };
});

const textOf = (node: ReactTestInstance): string =>
  node.children.map((child) => (typeof child === 'string' ? child : textOf(child))).join('');

const makeDefaultState = (overrides?: Partial<ThreadFilterState>): ThreadFilterState => ({
  resolved: 'any',
  snoozed: 'any',
  streaming: 'any',
  scheduled: 'any',
  unread: 'any',
  idle: 'any',
  sortBy: 'natural',
  sortDirection: 'desc',
  tags: new Map(),
  freeText: '',
  unsupportedQuery: '',
  statusMode: 'and',
  ...overrides,
});

const defaultProps = {
  hasMindroomAgents: true,
  threadCount: 5,
  totalThreadCount: 5,
  state: makeDefaultState(),
  availableTags: [] as string[],
  isThreadSortFrozen: false,
  onSortDirectionChange: vi.fn(),
  onToggleThreadSortFreeze: vi.fn(),
  onReset: vi.fn(),
  onAddTag: vi.fn(),
  onRemoveTag: vi.fn(),
  onSearchQueryChange: vi.fn(),
};

describe('RoomThreadOverview', () => {
  it('offers count, sort lock, Time, Filters, and search in agentless rooms', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(RoomThreadOverview, {
          ...defaultProps,
          hasMindroomAgents: false,
          state: makeDefaultState({ sortBy: 'lastReply' }),
        })
      );
    });
    for (const attr of [
      'data-thread-count',
      'data-info-button',
      'data-thread-sort-freeze',
      'data-time-filter-button',
      'data-filters-button',
      'data-search-toggle',
    ]) {
      expect(
        renderer.root.findAll((node) => node.type === 'button' && node.props[attr] === 'true')
      ).toHaveLength(1);
    }
    renderer.unmount();
  });

  it('sort button shows Natural by default', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(React.createElement(RoomThreadOverview, defaultProps));
    });

    const sortBtn = renderer.root.find((node) => node.props['data-sort-by'] !== undefined);
    expect(sortBtn.props['data-sort-by']).toBe('natural');

    renderer.unmount();
  });

  it('sort button shows Last Reply when sortBy is lastReply', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(RoomThreadOverview, {
          ...defaultProps,
          state: makeDefaultState({ sortBy: 'lastReply', sortDirection: 'desc' }),
        })
      );
    });

    const sortBtn = renderer.root.find((node) => node.props['data-sort-by'] !== undefined);
    expect(sortBtn.props['data-sort-by']).toBe('lastReply');
    expect(sortBtn.props['data-sort-direction']).toBe('desc');

    renderer.unmount();
  });

  it('sort button calls onSortDirectionChange on click', () => {
    const onSortDirectionChange = vi.fn();
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(RoomThreadOverview, {
          ...defaultProps,
          onSortDirectionChange,
        })
      );
    });

    const sortBtn = renderer.root.find((node) => node.props['data-sort-by'] !== undefined);

    act(() => {
      sortBtn.props.onClick();
    });

    expect(onSortDirectionChange).toHaveBeenCalled();

    renderer.unmount();
  });

  it('hides the freeze button when sort is natural', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(React.createElement(RoomThreadOverview, defaultProps));
    });

    expect(
      renderer.root.findAll((node) => node.props['data-thread-sort-freeze'] === 'true')
    ).toHaveLength(0);

    renderer.unmount();
  });

  it('shows an inactive freeze button for non-natural sorting', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(RoomThreadOverview, {
          ...defaultProps,
          state: makeDefaultState({ sortBy: 'lastReply', sortDirection: 'desc' }),
        })
      );
    });

    const freezeButton = renderer.root.find(
      (node) => node.props['data-thread-sort-freeze'] === 'true'
    );
    expect(freezeButton.props['aria-pressed']).toBe(false);
    expect(freezeButton.props['aria-label']).toBe('Lock sort order (currently Last Reply)');
    expect(freezeButton.findAllByType('icon-lock' as never)).toHaveLength(1);

    renderer.unmount();
  });

  it('shows the active freeze button state when sorting is paused', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(RoomThreadOverview, {
          ...defaultProps,
          isThreadSortFrozen: true,
          state: makeDefaultState({ sortBy: 'lastReply', sortDirection: 'desc' }),
        })
      );
    });

    const freezeButton = renderer.root.find(
      (node) => node.props['data-thread-sort-freeze'] === 'true'
    );
    expect(freezeButton.props.className).toContain('PauseButtonActive');
    expect(freezeButton.props['aria-pressed']).toBe(true);
    expect(freezeButton.props['aria-label']).toBe('Unlock sort order (currently Last Reply)');
    expect(freezeButton.findAllByType('icon-lock-open' as never)).toHaveLength(1);

    renderer.unmount();
  });

  it('freeze button calls onToggleThreadSortFreeze on click', () => {
    const onToggleThreadSortFreeze = vi.fn();
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(RoomThreadOverview, {
          ...defaultProps,
          state: makeDefaultState({ sortBy: 'lastReply', sortDirection: 'desc' }),
          onToggleThreadSortFreeze,
        })
      );
    });

    const freezeButton = renderer.root.find(
      (node) => node.props['data-thread-sort-freeze'] === 'true'
    );

    act(() => {
      freezeButton.props.onClick();
    });

    expect(onToggleThreadSortFreeze).toHaveBeenCalledTimes(1);

    renderer.unmount();
  });

  // The sort is not a filter: an active filter lights its own control, not the sort button.
  it('sort button stays plain while a filter is active', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(RoomThreadOverview, {
          ...defaultProps,
          state: makeDefaultState({ resolved: 'include' }),
        })
      );
    });

    const sortBtn = renderer.root.find((node) => node.props['data-sort-by'] !== undefined);
    expect(sortBtn.props.className).not.toContain('SortButtonActive');

    renderer.unmount();
  });

  it('collapsed search button lights up only for filters just the query shows', () => {
    const searchButtonClass = (state: ThreadFilterState) => {
      let renderer!: ReturnType<typeof create>;
      act(() => {
        renderer = create(React.createElement(RoomThreadOverview, { ...defaultProps, state }));
      });
      const button = renderer.root.find((node) => node.props['data-search-toggle'] === 'true');
      const className = String(button.props.className);
      renderer.unmount();
      return className;
    };

    expect(searchButtonClass(makeDefaultState({ freeText: 'deploy' }))).toContain(
      'SearchButtonFiltering'
    );
    expect(searchButtonClass(makeDefaultState({ unread: 'include' }))).not.toContain(
      'SearchButtonFiltering'
    );
    expect(
      searchButtonClass(makeDefaultState({ time: { kind: 'within', days: 7 } }))
    ).not.toContain('SearchButtonFiltering');
  });

  it('renders compact thread count instead of Threads (N)', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(RoomThreadOverview, {
          ...defaultProps,
          threadCount: 42,
        })
      );
    });

    // Should NOT render old format
    const oldFormat = renderer.root.findAll(
      (node) => typeof node.children[0] === 'string' && node.children[0] === 'Threads (42)'
    );
    expect(oldFormat).toHaveLength(0);

    // Should render compact count with data attribute
    const countElement = renderer.root.find((node) => node.props['data-thread-count'] === 'true');
    expect(countElement).toBeTruthy();

    renderer.unmount();
  });

  it('shows zero-results empty state with reset link', () => {
    const onReset = vi.fn();

    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(RoomThreadOverview, {
          ...defaultProps,
          threadCount: 0,
          state: makeDefaultState({ resolved: 'include' }),
          onReset,
        })
      );
    });

    const resetBtn = renderer.root.find(
      (node) => node.props['aria-label'] === 'Reset all thread filters'
    );
    expect(resetBtn).toBeTruthy();

    act(() => {
      resetBtn.props.onClick();
    });

    expect(onReset).toHaveBeenCalled();

    renderer.unmount();
  });

  it('does NOT show empty state when threadCount > 0', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(RoomThreadOverview, {
          ...defaultProps,
          threadCount: 3,
          state: makeDefaultState({ resolved: 'include' }),
        })
      );
    });

    const resetBtns = renderer.root.findAll(
      (node) => node.props['aria-label'] === 'Reset all thread filters'
    );
    expect(resetBtns).toHaveLength(0);

    renderer.unmount();
  });

  it('does NOT show empty state when no filters active', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(RoomThreadOverview, {
          ...defaultProps,
          threadCount: 0,
        })
      );
    });

    const resetBtns = renderer.root.findAll(
      (node) => node.props['aria-label'] === 'Reset all thread filters'
    );
    expect(resetBtns).toHaveLength(0);

    renderer.unmount();
  });

  // ═══ No count badges ═══════════════════════════════════════════════════

  it('does NOT render per-icon count badges', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(RoomThreadOverview, {
          ...defaultProps,
          statusCounts: {
            resolved: 42,
            snoozed: 2,
            streaming: 3,
            scheduled: 5,
            unread: 12,
            idle: 28,
          },
        })
      );
    });

    const countNodes = renderer.root.findAll(
      (node) => node.props['data-status-count'] !== undefined
    );
    expect(countNodes).toHaveLength(0);

    renderer.unmount();
  });

  // ═══ Filter bar ═══════════════════════════════════════════════════════

  it('renders info button', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(React.createElement(RoomThreadOverview, defaultProps));
    });

    const infoBtn = renderer.root.findAll((node) => node.props['data-info-button'] === 'true');
    expect(infoBtn).toHaveLength(1);
    expect(infoBtn[0]?.props['data-thread-count']).toBe('true');

    renderer.unmount();
  });

  it('opens info popover on click', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(RoomThreadOverview, {
          ...defaultProps,
          statusCounts: {
            resolved: 10,
            snoozed: 1,
            streaming: 2,
            scheduled: 1,
            unread: 3,
            idle: 5,
          },
          tagCounts: { bug: 3, feature: 2 },
        })
      );
    });

    const infoBtn = renderer.root.find((node) => node.props['data-info-button'] === 'true');

    act(() => {
      infoBtn.props.onClick();
    });

    const popover = renderer.root.findAll((node) => node.props['data-info-popover'] === 'true');
    expect(popover).toHaveLength(1);

    renderer.unmount();
  });

  // ═══ Search bar ═══════════════════════════════════════════════════════

  it('renders search toggle button', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(React.createElement(RoomThreadOverview, defaultProps));
    });

    const searchBtn = renderer.root.findAll((node) => node.props['data-search-toggle'] === 'true');
    expect(searchBtn).toHaveLength(1);

    renderer.unmount();
  });

  it('expands search input on click', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(React.createElement(RoomThreadOverview, defaultProps));
    });

    // Initially no input
    let inputs = renderer.root.findAll((node) => node.props['data-search-input'] === 'true');
    expect(inputs).toHaveLength(0);

    // Click search toggle
    const searchBtn = renderer.root.find((node) => node.props['data-search-toggle'] === 'true');
    act(() => {
      searchBtn.props.onClick();
    });

    // Now input should be visible
    inputs = renderer.root.findAll((node) => node.props['data-search-input'] === 'true');
    expect(inputs).toHaveLength(1);

    renderer.unmount();
  });

  it('calls onSearchQueryChange when search input changes', () => {
    const onSearchQueryChange = vi.fn();

    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(RoomThreadOverview, {
          ...defaultProps,
          onSearchQueryChange,
          state: makeDefaultState({ freeText: '' }),
        })
      );
    });

    // Expand search
    const searchBtn = renderer.root.find((node) => node.props['data-search-toggle'] === 'true');
    act(() => {
      searchBtn.props.onClick();
    });

    // Type in input
    const input = renderer.root.find((node) => node.props['data-search-input'] === 'true');
    act(() => {
      input.props.onChange({ target: { value: 'test query' } });
    });

    expect(onSearchQueryChange).toHaveBeenCalledWith('test query');

    renderer.unmount();
  });

  it('preserves spaces across controlled sequential search keystrokes', () => {
    function Harness() {
      const [state, setState] = React.useState(makeDefaultState());
      return React.createElement(RoomThreadOverview, {
        ...defaultProps,
        state,
        onSearchQueryChange: (query: string) =>
          setState((current) =>
            applyParsedThreadFilterQuery(current, parseThreadFilterQuery(query))
          ),
      });
    }

    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(React.createElement(Harness));
    });
    act(() => {
      renderer.root.find((node) => node.props['data-search-toggle'] === 'true').props.onClick();
    });

    for (const value of ['hello', 'hello ', 'hello w', 'hello world']) {
      act(() => {
        renderer.root
          .find((node) => node.props['data-search-input'] === 'true')
          .props.onChange({ target: { value } });
      });
      expect(
        renderer.root.find((node) => node.props['data-search-input'] === 'true').props.value
      ).toBe(value);
    }

    expect(
      renderer.root.find((node) => node.props['data-search-input'] === 'true').props.value
    ).toBe('hello world');

    renderer.unmount();
  });

  it.each([
    ['updated:7d', '', 'hello'],
    ['updated:7d foo', 'foo', 'foo bar'],
  ])(
    'does not restore Time on the next keystroke after removing its chip (%s)',
    (query, remaining, edited) => {
      let state = makeDefaultState();
      function Harness() {
        const [current, setState] = React.useState(state);
        state = current;
        return React.createElement(RoomThreadOverview, {
          ...defaultProps,
          state: current,
          onUpdateFilters: setState,
          onSearchQueryChange: (next: string) =>
            setState((prev) => applyParsedThreadFilterQuery(prev, parseThreadFilterQuery(next))),
        });
      }
      let renderer!: ReturnType<typeof create>;
      act(() => {
        renderer = create(React.createElement(Harness));
      });
      const data = (name: string) => renderer.root.find((node) => node.props[name] === 'true');
      act(() => {
        data('data-search-toggle').props.onClick();
      });
      const type = (value: string) => {
        act(() => {
          data('data-search-input').props.onChange({ target: { value } });
        });
      };

      type(query);
      expect(data('data-search-input').props.value).toBe(query);
      expect(state.time).toEqual({ kind: 'within', days: 7 });
      expect(renderer.root.findAllByProps({ 'data-active-filter-chips': 'true' })).toHaveLength(0);
      openTags(renderer);
      act(() => {
        renderer.root
          .findByProps({ 'aria-label': 'Remove filter: Time: Last 7 days' })
          .props.onClick({ currentTarget: { closest: () => null } });
      });
      expect(data('data-search-input').props.value).toBe(remaining);
      type(`${data('data-search-input').props.value}${remaining ? ' bar' : ' hello'}`);
      expect(state.time).toBeUndefined();
      expect(state.freeText).toBe(edited);
      act(() => {
        renderer.unmount();
      });
    }
  );

  it('preserves an agentless plain-text search draft while canonical state updates', () => {
    function Harness() {
      const [state, setState] = React.useState(makeDefaultState());
      return React.createElement(RoomThreadOverview, {
        ...defaultProps,
        hasMindroomAgents: false,
        state,
        onSearchQueryChange: (query: string) =>
          setState((current) => ({
            ...current,
            freeText: normalizeThreadSearchText(query),
            unsupportedQuery: '',
          })),
      });
    }

    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(React.createElement(Harness));
    });
    act(() => {
      renderer.root.find((node) => node.props['data-search-toggle'] === 'true').props.onClick();
    });

    act(() => {
      renderer.root
        .find((node) => node.props['data-search-input'] === 'true')
        .props.onChange({ target: { value: 'hello is:streaming ' } });
    });

    expect(
      renderer.root.find((node) => node.props['data-search-input'] === 'true').props.value
    ).toBe('hello is:streaming ');

    renderer.unmount();
  });

  it('renders the search placeholder as visible text instead of a raw unicode escape', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(RoomThreadOverview, {
          ...defaultProps,
          state: makeDefaultState({ freeText: '' }),
        })
      );
    });

    const searchBtn = renderer.root.find((node) => node.props['data-search-toggle'] === 'true');
    act(() => {
      searchBtn.props.onClick();
    });

    const input = renderer.root.find((node) => node.props['data-search-input'] === 'true');
    expect(input.props.placeholder).toBe('Search threads...');
    expect(input.props.placeholder).not.toContain('\\u2026');

    renderer.unmount();
  });

  // ═══ Tags dropdown ═══════════════════════════════════════════════════

  const openTags = (renderer: ReturnType<typeof create>) => {
    const button = renderer.root.find((node) => node.props['data-filters-button'] === 'true');
    act(() => {
      button.props.onClick();
    });
  };
  const tagRow = (renderer: ReturnType<typeof create>, tag: string) =>
    renderer.root.find((node) => node.type === 'label' && node.props['data-tag-option'] === tag);
  const tagBox = (renderer: ReturnType<typeof create>, tag: string) =>
    tagRow(renderer, tag).find((node) => node.type === 'input');

  it('lists the room tags in the Tags dropdown, checked as the tag filters have them', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(RoomThreadOverview, {
          ...defaultProps,
          availableTags: ['blocked', 'priority', 'resolved'],
          tagCounts: { blocked: 2, priority: 4, resolved: 1 },
          state: makeDefaultState({
            tags: new Map([
              ['resolved', 'include'],
              ['blocked', 'exclude'],
            ]),
          }),
        })
      );
    });

    const button = renderer.root.find((node) => node.props['data-filters-button'] === 'true');
    expect(textOf(button).trim().replace(/\s+/g, ' ')).toBe('Filters 2');
    expect(button.props['aria-label']).toBeUndefined();

    openTags(renderer);
    const rows = renderer.root.findAll(
      (node) => node.type === 'label' && node.props['data-tag-option'] !== undefined
    );
    expect(rows.map((row) => row.props['data-tag-option'])).toEqual([
      'priority',
      'blocked',
      'resolved',
    ]);
    expect(tagBox(renderer, 'resolved').props.checked).toBe(true);
    expect(tagBox(renderer, 'blocked').props.checked).toBe(true);
    expect(tagBox(renderer, 'priority').props.checked).toBe(false);
    expect(tagRow(renderer, 'blocked').findAllByProps({ children: 'Excluded' })).not.toHaveLength(
      0
    );
    expect(tagRow(renderer, 'resolved').findAllByProps({ children: 'Excluded' })).toHaveLength(0);

    renderer.unmount();
  });

  it('checks a tag with onAddTag and unchecks one with onRemoveTag, staying open', () => {
    const onAddTag = vi.fn();
    const onRemoveTag = vi.fn();

    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(RoomThreadOverview, {
          ...defaultProps,
          onAddTag,
          onRemoveTag,
          availableTags: ['blocked', 'resolved'],
          state: makeDefaultState({
            tags: new Map([['resolved', 'include']]),
          }),
        })
      );
    });

    openTags(renderer);
    act(() => {
      tagBox(renderer, 'blocked').props.onClick();
    });
    expect(onAddTag).toHaveBeenCalledWith('blocked');
    act(() => {
      tagBox(renderer, 'resolved').props.onClick();
    });
    expect(onRemoveTag).toHaveBeenCalledWith('resolved');
    expect(
      renderer.root.findAll((node) => node.props['data-tag-filter-panel'] === 'true')
    ).toHaveLength(1);

    renderer.unmount();
  });

  it('keeps the Tags dropdown while a tag filter is active, even with no tags left', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(RoomThreadOverview, {
          ...defaultProps,
          availableTags: [],
          state: makeDefaultState({
            tags: new Map([['gone', 'include']]),
          }),
        })
      );
    });

    expect(
      renderer.root.findAll((node) => node.props['data-filters-button'] === 'true')
    ).toHaveLength(1);
    openTags(renderer);
    expect(tagBox(renderer, 'gone').props.checked).toBe(true);

    renderer.unmount();
  });
});
