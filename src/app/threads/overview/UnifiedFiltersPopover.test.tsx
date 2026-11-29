// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { useState } from 'react';
import {
  addTagFilter,
  applyThreadSearchQuery,
  createDefaultRoomThreadFilterState,
  serializeThreadFilterState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import {
  pendingSavedThreadViewsAtom,
  savedThreadViewsAccountAtom,
  saveSavedThreadView,
} from '../../event-store/threads/savedThreadViews';
import { filterThreadRecordRootIds } from '../../event-store/threads/threadRecordOverview';
import type { ThreadRecord } from '../../event-store/threads/types';
import { serializeThreadFilterQuery } from '../../event-store/threads/threadFilterDsl';
import { listedThreadFilterState } from '../../event-store/timeline/roomTimelineViewState';
import { ActiveFilterChips } from './ActiveFilterChips';
import { UnifiedFiltersPopover, useFiltersPopover } from './UnifiedFiltersPopover';
import { useSavedViewsFacet } from './useSavedViewsFacet';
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
  ignoredCount = 0,
  showChips = false,
  savedViewsEnabled = false,
}: {
  initial?: ThreadFilterState;
  view?: ThreadFilterView;
  grouped?: boolean;
  rooms?: boolean;
  hasMindroomAgents?: boolean;
  ignoredCount?: number;
  showChips?: boolean;
  savedViewsEnabled?: boolean;
}) => {
  const [state, setState] = useState(initial ?? createDefaultRoomThreadFilterState(view));
  const { popover, openFacet } = useFiltersPopover();
  const savedViewsFacet = useSavedViewsFacet(
    savedViewsEnabled ? { onApplyView: setState, getCurrentViewState: () => state } : undefined,
    state,
    view,
    { crossRoomDsl: view === 'space', grouped, hasMindroomAgents: hasMindroomAgents ?? true }
  );
  return (
    <>
      <UnifiedFiltersPopover
        state={state}
        view={view}
        grouped={grouped}
        hasMindroomAgents={hasMindroomAgents}
        ignoredCount={ignoredCount}
        onUpdate={setState}
        savedViewsFacet={savedViewsFacet}
        popover={popover}
        roomsFacet={rooms ? { panel: <span>Room options</span>, labelOf: (id) => id } : undefined}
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
          onOpenFacet={openFacet}
          onSaveFilter={
            savedViewsFacet?.canSave ? () => openFacet('saved', { focusSave: true }) : undefined
          }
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
  const button = screen.getByRole('button', { name: 'Filters 1' });
  expect(button.hasAttribute('aria-label')).toBe(false);
  fireEvent.click(button);
  const panel = screen.getByRole('dialog', { name: 'Filters (1)' });
  expect(panel.hasAttribute('data-owns-focus')).toBe(true);
  const rooms = within(panel).getByRole('tab', { name: 'Rooms 1', selected: true });
  expect(rooms.hasAttribute('aria-label')).toBe(false);
  expect(document.activeElement).toBe(rooms);
  expect(within(panel).getByRole('tabpanel').textContent).toBe('Room options');
  fireEvent.keyDown(rooms, { key: 'ArrowRight' });
  const tags = within(panel).getByRole('tab', { name: 'Tags', selected: true });
  expect(document.activeElement).toBe(tags);
  expect(within(panel).queryAllByRole('dialog')).toHaveLength(0);
  fireEvent.click(within(panel).getByRole('checkbox', { name: 'sample' }));
  expect(screen.getByRole('button', { name: 'Filters 2' })).toBe(button);
  fireEvent.click(within(panel).getByRole('button', { name: 'Clear facet filters' }));
  expect(screen.getByRole('button', { name: 'Filters' })).toBe(button);
  expect(screen.getByTestId('state').textContent).not.toContain('"scope"');
  expect(screen.getByTestId('state').textContent).toContain('"forMe":true');
  expect(screen.getByTestId('state').textContent).toContain('"time":{"kind":"within","days":7}');
  fireEvent.keyDown(tags, { key: 'Escape' });
  expect(document.activeElement).toBe(button);
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.keyDown(button, { key: 'ArrowDown' });
  expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Tags', selected: true }));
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
  ['seed-order', record('seed-order', { isIgnored: true, isResolved: true })],
]);

const openVisibility = (count = 0) => {
  const countSuffix = count ? ` ${count}` : '';
  const trigger = screen.getByRole('button', { name: `Filters${countSuffix}` });
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole('tab', { name: `Visibility${countSuffix}` }));
  return { trigger, panel: within(screen.getByRole('tabpanel')) };
};

const agentVisibilityRows = ['Status', 'Schedule', 'Read', 'Activity', 'Ignored'];
it.each<[ThreadFilterView, boolean, boolean, string[]]>([
  ['compact', false, true, agentVisibilityRows],
  ['compact', true, true, agentVisibilityRows],
  ['threads', false, true, agentVisibilityRows],
  ['space', true, true, agentVisibilityRows],
  ['compact', false, false, ['Status', 'Schedule', 'Read', 'Ignored']],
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
  expect(screen.getByRole('button', { name: 'Filters 1' })).toBe(trigger);
  expect(screen.getByRole('tab', { name: 'Visibility 1' })).toBeDefined();
});

it('shows or isolates ignored threads in an agentless grouped view and removes the filter by its chip', () => {
  render(<TestFilters view="space" grouped hasMindroomAgents={false} ignoredCount={1} showChips />);
  const { panel, trigger } = openVisibility();
  const row = within(panel.getByRole('group', { name: 'Ignored (1)' }));
  const hide = row.getByRole('button', { name: 'Hide', pressed: true });
  const show = row.getByRole('button', { name: 'Show' });
  const only = row.getByRole('button', { name: 'Only' });
  expect([hide, show, only].map((button) => button.getAttribute('data-visibility-option'))).toEqual(
    ['ignored:exclude', 'ignored:any', 'ignored:include']
  );
  expect(screen.getByTestId('matches').textContent).not.toContain('seed-order');

  fireEvent.click(show);
  expect(screen.getByTestId('matches').textContent).toContain('seed-order');
  expect(screen.getByRole('button', { name: 'Remove filter: Show ignored' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Filters 1' })).toBe(trigger);
  expect(screen.getByRole('tab', { name: 'Visibility 1' })).toBeTruthy();

  fireEvent.click(only);
  expect(screen.getByTestId('matches').textContent).toBe('seed-order');
  fireEvent.keyDown(only, { key: 'Escape' });
  fireEvent.click(screen.getByRole('button', { name: 'Remove filter: Only ignored' }));
  expect(screen.getByRole('button', { name: 'Filters' })).toBe(trigger);
  expect(screen.getByTestId('matches').textContent).not.toContain('seed-order');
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
      expect(screen.getByRole('button', { name: 'Filters 1' })).toBe(trigger);
      fireEvent.click(group.getByRole('button', { name: 'All', pressed: false }));
      expect(screen.getByTestId('state').textContent).toBe(atRest);
      expect(screen.getByRole('button', { name: 'Filters' })).toBe(trigger);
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

it.each(['is:scheduled', 'is:idle', 'is:scheduled -is:idle'])(
  'clears a tag and Visibility but retains %s, Time and search text',
  (status) => {
    const initial = applyThreadSearchQuery(
      { ...createDefaultRoomThreadFilterState('threads'), time: { kind: 'within', days: 7 } },
      `${status} is:unread tag:garden-club Design System is:unknown`,
      true
    );
    render(<TestFilters view="threads" initial={initial} />);
    fireEvent.click(screen.getByRole('button', { name: 'Filters 2' }));
    fireEvent.click(screen.getByRole('button', { name: 'Clear facet filters' }));
    expect(screen.getByTestId('query').textContent).toBe(`${status} Design System is:unknown`);
    expect(screen.getByTestId('state').textContent).toContain('"time":{"kind":"within","days":7}');
  }
);

it('clears facets without changing an OR search, and clears the OR search separately', () => {
  const query = 'is:resolved OR is:scheduled';
  render(
    <TestFilters
      view="threads"
      ignoredCount={1}
      initial={applyThreadSearchQuery(
        createDefaultRoomThreadFilterState('threads'),
        `${query} tag:garden-club`,
        true
      )}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: 'Filters 2' }));
  fireEvent.click(screen.getByRole('tab', { name: 'Visibility 1' }));
  const panel = within(screen.getByRole('tabpanel'));
  expect(panel.getByText(/An OR search is active/)).toBeTruthy();
  expect(panel.getByRole<HTMLButtonElement>('button', { name: 'Unread' }).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Clear facet filters' }));
  expect(screen.getByTestId('query').textContent).toBe(query);
  expect(screen.getByTestId('matches').textContent).toBe('done scheduled');
  expect(screen.getByTestId('state').textContent).toContain('"statusMode":"or"');
  expect(screen.queryByRole('button', { name: 'Clear facet filters' })).toBeNull();

  const ignored = within(panel.getByRole('group', { name: 'Ignored (1)' }));
  fireEvent.click(ignored.getByRole('button', { name: 'Only' }));
  expect(ignored.getByRole('button', { name: 'Only', pressed: true })).toBeTruthy();
  expect(screen.getByRole('tab', { name: 'Visibility 2' })).toBeTruthy();
  expect(screen.getByTestId('matches').textContent).toBe('seed-order');
  fireEvent.click(screen.getByRole('button', { name: 'Clear facet filters' }));
  expect(ignored.getByRole('button', { name: 'Hide', pressed: true })).toBeTruthy();
  expect(screen.getByTestId('query').textContent).toBe(query);
  expect(screen.getByTestId('matches').textContent).toBe('done scheduled');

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
  const remove = screen.getByRole('button', { name: 'Remove filter: Streaming' });
  act(() => remove.focus());
  fireEvent.click(remove);
  expect(screen.getByTestId('query').textContent).toBe('is:unread');
  expect(screen.getByTestId('state').textContent).toContain('"statusMode":"and"');
  const { panel: reopened } = openVisibility(1);
  expect(
    reopened.getByRole<HTMLButtonElement>('button', { name: 'Unread', pressed: true }).disabled
  ).toBe(false);
});

it('applies and matches a saved OR without locking Visibility in a room without agents', () => {
  const defaults = createDefaultRoomThreadFilterState('compact');
  const state = applyThreadSearchQuery(defaults, 'is:unread OR is:streaming', true);
  const userId = '@sam:example.test';
  const store = createStore();
  store.set(savedThreadViewsAccountAtom, { userId, views: {}, legacyViews: {} });
  store.set(pendingSavedThreadViewsAtom, { userId, deviceId: 'GARDEN', edits: {} });
  expect(saveSavedThreadView(store, 'Weekly Triage', state).ok).toBe(true);
  render(
    <Provider store={store}>
      <TestFilters hasMindroomAgents={false} savedViewsEnabled />
    </Provider>
  );
  fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
  fireEvent.click(screen.getByRole('tab', { name: 'Saved' }));
  fireEvent.click(screen.getByRole('button', { name: 'Weekly Triage' }));
  expect(screen.getByTestId('state').textContent).toContain('"statusMode":"and"');
  expect(screen.getByTestId('query').textContent).toBe('is:unread');

  const { panel } = openVisibility(3);
  const read = within(panel.getByRole('group', { name: 'Read' }));
  expect(
    read.getByRole<HTMLButtonElement>('button', { name: 'Unread', pressed: true }).disabled
  ).toBe(false);
  expect(read.getByRole<HTMLButtonElement>('button', { name: 'All' }).disabled).toBe(false);
  fireEvent.click(screen.getByRole('tab', { name: 'Saved' }));
  expect(screen.getByRole('button', { name: 'Weekly Triage', pressed: true })).toBeTruthy();
});

it('switches controlled facets from chips without closing and focuses Save only on request', () => {
  render(
    <TestFilters
      showChips
      savedViewsEnabled
      initial={{ ...createDefaultRoomThreadFilterState('compact'), unread: 'include' }}
    />
  );
  const trigger = screen.getByRole('button', { name: 'Filters 1' });
  fireEvent.click(trigger);
  const dialog = screen.getByRole('dialog');
  const chip = screen.getByRole('button', { name: 'Unread only' });
  expect(fireEvent.mouseDown(chip)).toBe(false);
  fireEvent.click(chip);
  expect(screen.getByRole('dialog')).toBe(dialog);
  expect(document.activeElement).toBe(
    screen.getByRole('tab', { name: 'Visibility 1', selected: true })
  );
  const save = screen.getByRole('button', { name: 'Save filter' });
  fireEvent.click(save);
  const saved = screen.getByRole('tab', { name: 'Saved', selected: true });
  expect(screen.getAllByRole('tab').at(-1)).toBe(saved);
  const name = screen.getByRole('textbox', { name: 'View name' });
  expect(document.activeElement).toBe(name);
  act(() => saved.focus());
  fireEvent.click(save);
  expect(document.activeElement).toBe(name);
  fireEvent.click(screen.getByRole('tab', { name: 'Tags' }));
  fireEvent.click(saved);
  expect(document.activeElement).toBe(saved);
  expect(saved.hasAttribute('data-initial-focus')).toBe(true);
  fireEvent.keyDown(saved, { key: 'Escape' });
  expect(document.activeElement).toBe(trigger);
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(save);
  const reopenedName = screen.getByRole('textbox', { name: 'View name' });
  expect(document.activeElement).toBe(reopenedName);
  fireEvent.keyDown(reopenedName, { key: 'Escape' });
  fireEvent.click(trigger);
  expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Saved', selected: true }));
  fireEvent.click(screen.getByRole('button', { name: 'Clear facet filters' }));
  expect(screen.getByRole('button', { name: 'Filters' })).toBe(trigger);
  expect(screen.queryByRole('button', { name: 'Clear facet filters' })).toBeNull();
});
