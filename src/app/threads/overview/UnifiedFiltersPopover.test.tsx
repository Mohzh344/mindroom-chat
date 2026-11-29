// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import {
  addTagFilter,
  applyThreadSearchQuery,
  createDefaultRoomThreadFilterState,
  serializeThreadFilterState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { filterThreadRecordRootIds } from '../../event-store/threads/threadRecordOverview';
import type { ThreadRecord } from '../../event-store/threads/types';
import { serializeThreadFilterQuery } from '../../event-store/threads/threadFilterDsl';
import { listedThreadFilterState } from '../../event-store/timeline/roomTimelineViewState';
import { ActiveFilterChips } from './ActiveFilterChips';
import { UnifiedFiltersPopover } from './UnifiedFiltersPopover';
import type { ThreadFilterView } from './threadFilterFacets';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn, i18n: { language: 'en' } }) };
});

afterEach(cleanup);

const TestFilters = ({
  initial,
  view = 'compact',
  grouped = false,
  rooms = false,
  hasMindroomAgents,
  showChips = false,
}: {
  initial?: ThreadFilterState;
  view?: ThreadFilterView;
  grouped?: boolean;
  rooms?: boolean;
  hasMindroomAgents?: boolean;
  showChips?: boolean;
}) => {
  const [state, setState] = useState(initial ?? createDefaultRoomThreadFilterState(view));
  return (
    <>
      <UnifiedFiltersPopover
        state={state}
        view={view}
        grouped={grouped}
        hasMindroomAgents={hasMindroomAgents}
        onUpdate={setState}
        roomsFacet={rooms ? { panel: <span>Room options</span>, labels: new Map() } : undefined}
        tagsFacet={{
          tags: ['sample'],
          selected: state.tags,
          onAdd: (tag) => setState(addTagFilter(state, tag)),
          onRemove: vi.fn(),
        }}
      />
      {showChips && (
        <ActiveFilterChips
          state={state}
          view={view}
          grouped={grouped}
          onUpdate={setState}
          onClear={vi.fn()}
        />
      )}
      <output data-testid="matches">
        {filterThreadRecordRootIds(
          [...records.keys()],
          listedThreadFilterState(state, grouped),
          records,
          now
        ).join(' ')}
      </output>
      <output data-testid="query">{serializeThreadFilterQuery(state)}</output>
      <output data-testid="state">{JSON.stringify(serializeThreadFilterState(state))}</output>
    </>
  );
};

it('counts only owned facets, switches them with the keyboard, and clears them without resetting Time or For me', () => {
  render(
    <TestFilters
      rooms
      initial={{
        ...createDefaultRoomThreadFilterState('compact'),
        scope: { exclude: ['room:!sample:example.org'] },
        forMe: true,
        time: { kind: 'within', days: 7 },
      }}
    />
  );
  const button = screen.getByRole('button', { name: 'Filters (1)' });
  fireEvent.click(button);
  const panel = screen.getByRole('dialog');
  expect(panel.hasAttribute('data-owns-focus')).toBe(true);
  const rooms = within(panel).getByRole('tab', { name: 'Rooms (1)', selected: true });
  expect(document.activeElement).toBe(rooms);
  expect(within(panel).getByRole('tabpanel').textContent).toBe('Room options');
  fireEvent.keyDown(rooms, { key: 'ArrowRight' });
  const tags = within(panel).getByRole('tab', { name: 'Tags', selected: true });
  expect(document.activeElement).toBe(tags);
  expect(within(panel).queryAllByRole('dialog')).toHaveLength(0);
  fireEvent.click(within(panel).getByRole('checkbox', { name: 'sample' }));
  expect(button.getAttribute('aria-label')).toBe('Filters (2)');
  fireEvent.click(within(panel).getByRole('button', { name: 'Clear facet filters' }));
  expect(button.getAttribute('aria-label')).toBe('Filters');
  expect(screen.getByTestId('state').textContent).not.toContain('"scope"');
  expect(screen.getByTestId('state').textContent).toContain('"forMe":true');
  expect(screen.getByTestId('state').textContent).toContain('"time":{"kind":"within","days":7}');
  fireEvent.keyDown(tags, { key: 'Escape' });
  expect(document.activeElement).toBe(button);
  expect(screen.queryByRole('dialog')).toBeNull();
});

const now = 1_000;
const record = (id: string, overrides: Partial<ThreadRecord['status']> = {}): ThreadRecord => ({
  roomId: '!sample:example.org',
  threadRootId: id,
  rootEventId: id,
  presentation: {
    summaryInfo: undefined,
    summaryText: undefined,
    rootPreviewText: undefined,
    latestReplyPreviewText: undefined,
    lastSenderId: undefined,
    lastSenderDisplayName: undefined,
    primarySummaryText: undefined,
    recentThreadSummaryText: undefined,
    messageCount: 0,
    participantIds: [],
    replyParticipantIds: [],
  },
  status: {
    isKnownThreadRoot: true,
    replyCount: 0,
    isResolved: false,
    isUnread: false,
    isStreaming: false,
    scheduledTaskCount: 0,
    tags: [],
    ...overrides,
  },
  cache: { eventCount: 0, relationSnapshotComplete: true, tailLoaded: false },
  absoluteIndex: 0,
});
const records = new Map([
  ['open', record('open')],
  ['done', record('done', { isResolved: true })],
  ['later', record('later', { snoozedUntilTs: now + 1_000 })],
  ['unread', record('unread', { isUnread: true })],
  ['stream', record('stream', { isStreaming: true })],
  ['scheduled', record('scheduled', { scheduledTaskCount: 1 })],
]);

const openVisibility = (count = 0) => {
  const countSuffix = count ? ` (${count})` : '';
  const trigger = screen.getByRole('button', { name: `Filters${countSuffix}` });
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole('tab', { name: `Visibility${countSuffix}` }));
  return { trigger, panel: within(screen.getByRole('tabpanel')) };
};

it.each<[ThreadFilterView, boolean, boolean, string[]]>([
  ['compact', false, true, ['Status', 'Schedule', 'Read', 'Activity']],
  ['compact', true, true, ['Status', 'Schedule', 'Read', 'Activity']],
  ['threads', false, true, ['Status', 'Schedule', 'Read', 'Activity']],
  ['space', true, true, ['Status', 'Schedule', 'Read', 'Activity']],
  ['compact', false, false, ['Status', 'Schedule', 'Read']],
])(
  'projects visibility for %s (grouped=%s, agents=%s)',
  (view, grouped, hasMindroomAgents, names) => {
    render(<TestFilters view={view} grouped={grouped} hasMindroomAgents={hasMindroomAgents} />);
    const { panel } = openVisibility();
    expect(panel.getAllByRole('group')).toEqual(
      names.map((name) => panel.getByRole('group', { name }))
    );
  }
);

it.each([
  ['Status', 'Done', 'done'],
  ['Status', 'Open', 'open later unread stream scheduled'],
  ['Schedule', 'Later', 'later'],
  ['Read', 'Unread', 'unread'],
  ['Activity', 'Streaming', 'stream'],
])('applies %s → %s to thread records', (group, name, matches) => {
  render(<TestFilters view="space" />);
  const { trigger, panel } = openVisibility();
  const segment = within(panel.getByRole('group', { name: group })).getByRole('button', { name });
  fireEvent.click(segment);
  expect(segment.getAttribute('aria-pressed')).toBe('true');
  expect(document.activeElement).toBe(segment);
  expect(screen.getByTestId('matches').textContent).toBe(matches);
  expect(trigger.getAttribute('aria-label')).toBe('Filters (1)');
  expect(screen.getByRole('tab', { name: 'Visibility (1)' })).toBeDefined();
});

it('counts a grouped inclusion and a DSL Read-only restriction, but not lifted List overrides', () => {
  render(
    <TestFilters
      view="space"
      grouped
      initial={{
        ...createDefaultRoomThreadFilterState('space'),
        resolved: 'exclude',
        snoozed: 'include',
        unread: 'exclude',
      }}
    />
  );
  const { panel } = openVisibility(2);
  expect(
    within(panel.getByRole('group', { name: 'Status' })).getByRole('button', {
      name: 'All',
      pressed: true,
    })
  ).toBeTruthy();
  expect(
    within(panel.getByRole('group', { name: 'Schedule' })).getByRole('button', {
      name: 'Later',
      pressed: true,
    })
  ).toBeTruthy();
  expect(
    within(panel.getByRole('group', { name: 'Read' })).queryByRole('button', { pressed: true })
  ).toBeNull();
});

it.each(['compact', 'space'] as const)(
  'can select Done and Later in grouped %s and restore List defaults with All',
  (view) => {
    const initial = createDefaultRoomThreadFilterState(view);
    render(<TestFilters view={view} grouped initial={initial} showChips />);
    const { panel, trigger } = openVisibility();
    const status = within(panel.getByRole('group', { name: 'Status' }));
    const schedule = within(panel.getByRole('group', { name: 'Schedule' }));
    expect(status.queryByRole('button', { name: 'Open' })).toBeNull();
    expect(schedule.queryByRole('button', { name: 'Active' })).toBeNull();
    const cases = [
      { group: status, label: 'Done', match: 'done' },
      { group: schedule, label: 'Later', match: 'later' },
    ];
    const atRest = screen.getByTestId('state').textContent;
    cases.forEach(({ group, label, match }) => {
      const all = group.getByRole('button', { name: 'All', pressed: true });
      fireEvent.click(all);
      expect(screen.getByTestId('state').textContent).toBe(atRest);
      fireEvent.click(group.getByRole('button', { name: label }));
      expect(screen.getByTestId('matches').textContent).toBe(match);
      expect(trigger.getAttribute('aria-label')).toBe('Filters (1)');
      fireEvent.click(group.getByRole('button', { name: 'All', pressed: false }));
      expect(screen.getByTestId('state').textContent).toBe(atRest);
      expect(trigger.getAttribute('aria-label')).toBe('Filters');
      expect(screen.queryByRole('group', { name: 'Active thread filters' })).toBeNull();
    });
  }
);

it('preserves Space List Open when clearing a tag in Group', () => {
  const { rerender } = render(<TestFilters view="space" />);
  const { panel } = openVisibility();
  fireEvent.click(
    within(panel.getByRole('group', { name: 'Status' })).getByRole('button', { name: 'Open' })
  );
  rerender(<TestFilters view="space" grouped />);
  fireEvent.click(screen.getByRole('tab', { name: 'Tags' }));
  fireEvent.click(screen.getByRole('checkbox', { name: 'sample' }));
  fireEvent.click(screen.getByRole('button', { name: 'Clear facet filters' }));
  rerender(<TestFilters view="space" />);
  fireEvent.click(screen.getByRole('tab', { name: /^Visibility/ }));
  expect(
    within(panel.getByRole('group', { name: 'Status' })).getByRole('button', {
      name: 'Open',
      pressed: true,
    })
  ).toBeTruthy();
});

it.each(['is:scheduled', 'is:idle'])(
  'clears a tag and Visibility but retains %s, Time and search text',
  (status) => {
    const initial = applyThreadSearchQuery(
      { ...createDefaultRoomThreadFilterState('threads'), time: { kind: 'within', days: 7 } },
      `${status} is:unread tag:billing invoice is:unknown`,
      true
    );
    render(<TestFilters view="threads" initial={initial} />);
    fireEvent.click(screen.getByRole('button', { name: 'Filters (2)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Clear facet filters' }));
    expect(screen.getByTestId('query').textContent).toBe(`${status} invoice is:unknown`);
    expect(screen.getByTestId('state').textContent).toContain('"time":{"kind":"within","days":7}');
  }
);

it('clears facets without changing an OR search, and clears the OR search separately', () => {
  const query = 'is:resolved OR is:scheduled';
  render(
    <TestFilters
      view="threads"
      initial={applyThreadSearchQuery(
        createDefaultRoomThreadFilterState('threads'),
        `${query} tag:billing`,
        true
      )}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: 'Filters (2)' }));
  fireEvent.click(screen.getByRole('tab', { name: 'Visibility (1)' }));
  const panel = within(screen.getByRole('tabpanel'));
  expect(panel.getByText(/An OR search is active/)).toBeTruthy();
  expect(panel.getByRole<HTMLButtonElement>('button', { name: 'Unread' }).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Clear facet filters' }));
  expect(screen.getByTestId('query').textContent).toBe(query);
  expect(screen.getByTestId('matches').textContent).toBe('done scheduled');
  expect(screen.getByTestId('state').textContent).toContain('"statusMode":"or"');
  expect(screen.queryByRole('button', { name: 'Clear facet filters' })).toBeNull();

  fireEvent.click(panel.getByRole('button', { name: 'Clear OR search' }));
  expect(screen.getByTestId('state').textContent).toContain('"statusMode":"and"');
  expect(screen.getByTestId('query').textContent).toBe('');
  expect(panel.getByRole<HTMLButtonElement>('button', { name: 'Unread' }).disabled).toBe(false);
  expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Visibility' }));
});

it('re-enables Visibility when removing an OR operand leaves one included status', () => {
  render(
    <TestFilters
      view="threads"
      showChips
      initial={applyThreadSearchQuery(
        createDefaultRoomThreadFilterState('threads'),
        'is:unread OR is:streaming',
        true
      )}
    />
  );
  const { panel } = openVisibility(2);
  expect(panel.getByRole<HTMLButtonElement>('button', { name: 'Unread' }).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Remove filter: Streaming' }));
  expect(screen.getByTestId('query').textContent).toBe('is:unread');
  expect(screen.getByTestId('state').textContent).toContain('"statusMode":"and"');
  const { panel: reopened } = openVisibility(1);
  expect(
    reopened.getByRole<HTMLButtonElement>('button', { name: 'Unread', pressed: true }).disabled
  ).toBe(false);
});
