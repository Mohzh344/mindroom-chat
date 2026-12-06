// @vitest-environment jsdom
import { createClient, EventType, MatrixEvent, Room } from 'matrix-js-sdk';
import { Profiler } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultRoomThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import { getRoomPinnedEventIds, setRoomEventPinned } from '../../event-store/threads/threadPinning';
import type { CompactThreadCardViewModel, ThreadRecord } from '../../event-store/threads/types';
import { standInForListMotion } from '../../ui/__tests__/listMotionStandIn';
import type { ScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import { makeSpaceThreadEntry } from '../all/allThreads.test.shared';
import {
  resetPendingThreadTagsForTests,
  setPendingThreadTag,
  settlePendingThreadTags,
} from '../tags/threadTagPending';
import type { ThreadActionsMenuProps } from '../ThreadActionsMenu';
import {
  type CompactFocusRequest,
  isCompactFocusRequestOpen,
  takeCompactFocusRequest,
} from './compactFocusRequest';
import {
  buildCompactThreadSections,
  KEEP_EMPTY_NEEDS_YOU,
  type CompactThreadSection,
} from './compactThreadSections';
import { clearCompactRoomSectionsStore } from './compactRoomSections';
import { CompactRoomView, type CompactRoomViewProps } from './CompactRoomView';
import type { useCompactThreadSections } from './useCompactThreadSections';
import { ScrollExtentStrut } from './CompactRoomView.css';
import { stubCompactLayout, tickFrames } from './compactBlocks.test.shared';
import * as scrollFallback from './useCompactScrollFallback';
import { focusCompactCard } from './compactCardKeys';
import { COMPACT_COLUMN_INITIAL_CARDS } from './compactColumnsLayout';

const ROOM_ID = '!room:example.org';
const ME = '@me:example.org';
const NOW = 1_000;

const state = vi.hoisted(() => ({
  pinned: [] as string[],
  sections: undefined as CompactThreadSection[] | undefined,
  needsYouActivityTs: undefined as ReadonlyMap<string, number> | undefined,
  enabled: [] as boolean[],
  lastViewModelIds: [] as string[],
  unreachable: false,
  canResolve: false,
  resolvedId: undefined as string | undefined,
  setResolved: vi.fn(),
}));
vi.mock('../../matrix/client/homeserverReachability', () => ({
  useHomeserverUnreachable: () => state.unreachable,
}));

const viewModel = (threadRootId: string): CompactThreadCardViewModel => ({
  id: { roomId: ROOM_ID, threadRootId },
  titleText: threadRootId,
  displayTitleText: threadRootId,
  previewText: 'No replies yet',
  messageCount: 0,
  messageCountLabel: '0 replies',
  messageCountText: '0',
  attentionState: 'idle',
  attentionStatusText: 'Idle',
  participants: [],
  tags: [],
  isResolved: threadRootId === state.resolvedId,
  isUnread: false,
  isStreaming: false,
});

vi.mock('./useCompactThreadSections', () => ({
  useCompactThreadSections: (input: Parameters<typeof useCompactThreadSections>[0]) => {
    const { now, threadRecordMap, keepEmptyNeedsYou } = input;
    state.enabled.push(now !== undefined);
    if (now === undefined) return undefined;
    if (state.sections)
      return { sections: state.sections, needsYouActivityTs: state.needsYouActivityTs };
    return buildCompactThreadSections({
      ...input,
      now,
      recordMap: threadRecordMap,
      entryOf: () => undefined,
      signalsOf: () => undefined,
      keepEmpty: keepEmptyNeedsYou ? KEEP_EMPTY_NEEDS_YOU : undefined,
    });
  },
}));
vi.mock('./compactThreadCardViewModel', () => ({
  useCompactThreadCardViewModels: ({ threadRootIds }: { threadRootIds: string[] }) => {
    state.lastViewModelIds = threadRootIds;
    return threadRootIds.map(viewModel);
  },
}));
vi.mock('../tags/useRoomThreadTags', () => ({
  useToggleThreadResolution: () => ({
    canToggle: state.canResolve,
    setResolved: state.setResolved,
    updatingThreadRootIds: new Set(),
    error: undefined,
  }),
}));
vi.mock('../../event-store/threads/useThreadPinning', () => ({
  useThreadPinning: () => ({
    canPin: true,
    pinnedEventIds: state.pinned,
    setPinned: vi.fn(),
    updating: false,
    error: undefined,
  }),
}));
vi.mock('../useInitializeShownThread', () => ({ useInitializeShownThread: () => undefined }));
vi.mock('./useThreadRootLiveCallRow', () => ({ useThreadRootLiveCallRow: () => undefined }));
vi.mock('./ThreadCardBadges', () => ({ ThreadCardBadges: () => null }));
vi.mock('../../ui/InsetScrollbar', () => ({ InsetScrollbar: () => null }));
vi.mock('../ThreadActionsMenu', () => ({
  ThreadActionsMenu: ({ onClose }: ThreadActionsMenuProps) => (
    <button type="button" onClick={() => onClose()}>
      Close menu
    </button>
  ),
}));
vi.mock('../../i18n/useRelativeTime', () => ({ useRelativeTime: () => '' }));
vi.mock('./ThreadCardDetails', () => ({ ThreadCardDetails: () => null }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'en' }, t: (key: string) => key }),
}));

const room = { roomId: ROOM_ID, myUserId: ME } as unknown as Room;
const viewMemory: ScrollAnchorMemory = new Map();
const view = (
  threadRootIds: string[],
  sections = true,
  activeRoom = room,
  filterScopeKey?: string,
  columnsMode = false,
  listTimeBandsEnabled = false,
  threadRecordMap: ReadonlyMap<string, ThreadRecord> = new Map()
) => (
  <CompactRoomView
    room={activeRoom}
    threadRootIds={threadRootIds}
    threadRecordMap={threadRecordMap}
    listTimeBandsEnabled={listTimeBandsEnabled}
    onThreadClick={vi.fn()}
    compactRoomScrollStateRef={{ current: viewMemory }}
    sectionsNow={sections ? NOW : undefined}
    columnsMode={columnsMode}
    filterScopeKey={filterScopeKey}
  />
);

/** The list's rows in order: a section's header as `#id count`, a card as its root ID. */
const rows = () =>
  [...document.querySelectorAll<HTMLElement>('[data-compact-section], [data-scroll-anchor]')].map(
    (row) =>
      row.dataset.compactSection !== undefined
        ? `#${row.dataset.compactSection} ${row.textContent?.split(' · ')[1] ?? ''}`
        : row.dataset.scrollAnchor
  );
const header = (id: string) => {
  const row = document.querySelector(`[data-compact-section="${id}"]`);
  const button = row?.querySelector('button');
  if (!button) throw new Error(`no ${id} header`);
  return button;
};

beforeEach(() => {
  viewMemory.clear();
  state.pinned = [];
  state.canResolve = false;
  state.resolvedId = undefined;
  state.setResolved.mockReset();
  state.enabled = [];
  state.needsYouActivityTs = undefined;
  state.sections = [
    { id: 'needsYou', rootIds: ['$read'] },
    { id: 'working', rootIds: ['$job', '$streaming'] },
    { id: 'later', rootIds: ['$snoozed'] },
    { id: 'done', rootIds: ['$done'] },
  ];
});

afterEach(() => {
  cleanup();
  resetPendingThreadTagsForTests();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  clearCompactRoomSectionsStore(ME);
  localStorage.clear();
});

describe('Compact order while scanning with the mouse', () => {
  const ids = ['$a', '$b', '$c'];
  const mouse = { pointerType: 'mouse', pointerId: 1, isPrimary: true };
  const list = () => document.querySelector<HTMLElement>('[data-compact-room-view] > div')!;
  const move = () => fireEvent.pointerMove(list(), mouse);
  const rest = (ms = scrollFallback.MOUSE_REST_HOLD_MS) =>
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  const regroup = () => {
    state.sections = [
      { id: 'needsYou', rootIds: ['$c', '$b'] },
      { id: 'done', rootIds: ['$a'] },
    ];
  };

  it('moves the thread I resolved into folded Done without letting background cards catch up', () => {
    vi.useFakeTimers();
    state.sections = [{ id: 'needsYou', rootIds: ids }];
    state.canResolve = true;
    state.setResolved.mockImplementation(() =>
      setPendingThreadTag(ROOM_ID, '$a', 'resolved', null)
    );
    const { rerender } = render(view(ids));
    move();
    const resolve = list().querySelector(
      '[data-scroll-anchor="$a"] [data-compact-thread-resolve]'
    )!;
    fireEvent.pointerDown(resolve, mouse);
    regroup();
    rerender(view(ids));
    expect(rows()).toEqual(['#needsYou 2', '$a', '$b', '$c']);

    fireEvent.pointerUp(resolve, mouse);
    fireEvent.click(resolve);
    expect(state.setResolved).toHaveBeenCalledWith('$a', true);
    expect(rows()).toEqual(['#needsYou 2', '$b', '$c', '#done 1']);
    rest(600);
    move();
    rest(600);
    expect(list().hasAttribute('data-order-held')).toBe(true);
    expect(rows()).toEqual(['#needsYou 2', '$b', '$c', '#done 1']);
    rest();
    expect(rows()).toEqual(['#needsYou 2', '$c', '$b', '#done 1']);
  });

  it('reorders the scheduled thread I unsnoozed within Later while keeping untouched cards held', () => {
    vi.useFakeTimers();
    state.sections = undefined;
    const draw = (snoozedUntilTs: number | undefined, replyTs: number) => {
      const entries = [
        { threadRootId: '$a', lastActivityTs: NOW - 20 },
        { threadRootId: '$b', lastActivityTs: replyTs },
        { threadRootId: '$scheduled', nextScheduledTs: NOW + 10, snoozedUntilTs },
        { threadRootId: '$other-scheduled', nextScheduledTs: NOW + 20 },
      ].map((entry) =>
        makeSpaceThreadEntry({
          roomId: ROOM_ID,
          scheduledTaskCount: entry.nextScheduledTs === undefined ? 0 : 1,
          ...entry,
        })
      );
      const records = new Map(
        entries.map(({ threadRootId, threadRecord }) => [threadRootId, threadRecord])
      );
      return view([...records.keys()], true, room, undefined, false, false, records);
    };
    const { rerender } = render(draw(NOW + 90, NOW - 30));
    expect(rows()).toEqual(['#needsYou 2', '$a', '$b', '#later 2', '$other-scheduled', '$scheduled']);

    move();
    act(() => setPendingThreadTag(ROOM_ID, '$scheduled', 'snoozed', null));
    rerender(draw(undefined, NOW - 10));
    expect(list().hasAttribute('data-order-held')).toBe(true);
    expect(rows()).toEqual(['#needsYou 2', '$a', '$b', '#later 2', '$scheduled', '$other-scheduled']);
    rest();
    expect(rows()).toEqual(['#needsYou 2', '$b', '$a', '#later 2', '$scheduled', '$other-scheduled']);
  });

  it('holds a menu mutation until dismissal, then bypasses while the mouse is still moving', async () => {
    state.sections = [{ id: 'needsYou', rootIds: ids }];
    const { rerender } = render(view(ids));
    fireEvent.click(screen.getAllByRole('button', { name: 'threadActions.more' })[0]!);
    const dismiss = await screen.findByRole('button', { name: 'Close menu' });
    expect(list().hasAttribute('data-order-held')).toBe(true);
    act(() => setPendingThreadTag(ROOM_ID, '$a', 'resolved', null));
    regroup();
    rerender(view(ids));
    move();
    expect(rows()).toEqual(['#needsYou 2', '$a', '$b', '$c']);
    fireEvent.click(dismiss);
    expect(list().hasAttribute('data-order-held')).toBe(true);
    expect(rows()).toEqual(['#needsYou 2', '$b', '$c', '#done 1']);
  });

  it('does not bypass on an older tag echo or on a local update in another room', () => {
    vi.useFakeTimers();
    setPendingThreadTag(ROOM_ID, '$a', 'resolved', null);
    const { rerender } = render(view(ids, false));
    move();
    act(() => {
      settlePendingThreadTags(ROOM_ID, '$a', { tags: {} });
      setPendingThreadTag('!other:example.org', '$c', 'resolved', null);
    });
    rerender(view(['$c', '$b', '$a'], false));
    expect(rows()).toEqual(ids);
    rest();
    expect(rows()).toEqual(['$c', '$b', '$a']);
  });

  it('starts flat from live order and discards prior bypass IDs when the filter changes', () => {
    const { rerender } = render(view(ids, false, room, 'old'));
    move();
    act(() => setPendingThreadTag(ROOM_ID, '$a', 'resolved', null));
    const filtered = ['$c', '$b', '$a'];
    rerender(view(filtered, false, room, 'new'));
    expect(rows()).toEqual(filtered);
    rerender(view(ids, false, room, 'new'));
    expect(rows()).toEqual(filtered);
  });

  const pinRoom = (initialPins: string[] = []) => {
    const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
    const activeRoom = new Room(ROOM_ID, mx, ME);
    const sync = (type: EventType, content: object) => {
      activeRoom.currentState.setStateEvents([
        new MatrixEvent({
          type,
          event_id: `$${type}`,
          room_id: ROOM_ID,
          state_key: '',
          sender: ME,
          content,
        }),
      ]);
    };
    sync(EventType.RoomCreate, { room_version: '11', creator: ME });
    let serverPins: string[] = [];
    const readPins = vi.spyOn(mx, 'getStateEvent').mockImplementation(async () => ({
      pinned: serverPins,
    }));
    const put = vi.spyOn(mx, 'sendStateEvent').mockImplementation(async (_room, _type, content) => {
      serverPins = (content as { pinned: string[] }).pinned;
      return { event_id: '$pins-state' };
    });
    const syncPins = (pinned: string[]) => {
      serverPins = pinned;
      sync(EventType.RoomPinnedEvents, { pinned });
    };
    syncPins(initialPins);
    state.pinned = getRoomPinnedEventIds(activeRoom);
    return { mx, activeRoom, readPins, put, syncPins };
  };

  it('holds remote pin placement, but shows local pin, unpin and rollback in the displayed order', async () => {
    vi.useFakeTimers();
    const fallback = vi.spyOn(scrollFallback, 'useCompactScrollFallback');
    const { mx, activeRoom, readPins, put, syncPins } = pinRoom();
    const draw = () => view([...ids], false, activeRoom);
    const { rerender } = render(draw());
    const check = (expected: string[]) => {
      state.pinned = getRoomPinnedEventIds(activeRoom);
      rerender(draw());
      expect(list().hasAttribute('data-order-held')).toBe(true);
      expect(rows()).toEqual(expected);
      expect(fallback.mock.lastCall?.[0]).toEqual(expected);
    };
    try {
      move();
      syncPins(['$c']);
      check(ids);
      expect(screen.getByRole('button', { name: 'threadNav.unpin' })).toBeTruthy();
      await act(async () => setRoomEventPinned(mx, activeRoom, '$b', true));
      check(['$b', '$a', '$c']);
      rest();
      move();
      await act(async () => setRoomEventPinned(mx, activeRoom, '$b', false));
      check(['$c', '$a', '$b']);

      let rejectWrite!: (error: Error) => void;
      put.mockReturnValueOnce(
        new Promise<never>((_resolve, reject) => {
          rejectWrite = reject;
        })
      );
      let pin!: Promise<void>;
      await act(async () => {
        pin = setRoomEventPinned(mx, activeRoom, '$b', true);
      });
      check(['$b', '$c', '$a']);
      // Start a new hold so rollback must bypass on its own.
      rest();
      move();
      readPins.mockClear();
      await act(async () => {
        rejectWrite(new Error('Write rejected'));
        await expect(pin).rejects.toThrow('Write rejected');
      });
      expect(readPins).toHaveBeenCalledExactlyOnceWith(ROOM_ID, EventType.RoomPinnedEvents, '');
      check(['$c', '$a', '$b']);
    } finally {
      fallback.mockRestore();
    }
  });

  it('keeps List order held when another thread gets a reply after a local unpin', async () => {
    vi.useFakeTimers();
    const { mx, activeRoom } = pinRoom(['$b']);
    const { rerender } = render(view(ids, false, activeRoom));
    expect(rows()).toEqual(['$b', '$a', '$c']);
    move();
    await act(async () => setRoomEventPinned(mx, activeRoom, '$b', false));
    state.pinned = getRoomPinnedEventIds(activeRoom);
    rerender(view(ids, false, activeRoom));
    expect(rows()).toEqual(ids);

    move();
    const live = ['$c', '$a', '$b'];
    rerender(view(live, false, activeRoom));
    expect(rows()).toEqual(ids);
    rest();
    expect(rows()).toEqual(live);
  });

  it('applies a Needs you pin after release and applies its rollback during the same hover', async () => {
    vi.useFakeTimers();
    const { mx, activeRoom, put, syncPins } = pinRoom();
    state.sections = [{ id: 'needsYou', rootIds: ids }];
    const { rerender } = render(view(ids, true, activeRoom));
    const draw = (live: string[]) => {
      state.pinned = getRoomPinnedEventIds(activeRoom);
      state.sections = [{ id: 'needsYou', rootIds: live }];
      rerender(view(ids, true, activeRoom));
    };
    move();
    fireEvent.pointerDown(list(), mouse);
    let rejectWrite!: (error: Error) => void;
    put.mockReturnValueOnce(
      new Promise<never>((_resolve, reject) => {
        rejectWrite = reject;
      })
    );
    let pin!: Promise<void>;
    await act(async () => {
      pin = setRoomEventPinned(mx, activeRoom, '$b', true);
    });
    draw(['$b', '$a', '$c']);
    expect(rows()).toEqual(['#needsYou 3', ...ids]);
    fireEvent.pointerUp(list(), mouse);
    fireEvent.click(list());
    expect(rows()).toEqual(['#needsYou 3', '$b', '$a', '$c']);

    move();
    draw(['$b', '$c', '$a']);
    expect(rows()).toEqual(['#needsYou 3', '$b', '$a', '$c']);
    await act(async () => {
      rejectWrite(new Error('Write rejected'));
      await expect(pin).rejects.toThrow('Write rejected');
    });
    draw(['$c', '$a', '$b']);
    expect(list().hasAttribute('data-order-held')).toBe(true);
    expect(rows()).toEqual(['#needsYou 3', '$a', '$c', '$b']);

    rest();
    expect(rows()).toEqual(['#needsYou 3', '$c', '$a', '$b']);
    move();
    syncPins(['$b']);
    draw(['$b', '$c', '$a']);
    expect(rows()).toEqual(['#needsYou 3', '$c', '$a', '$b']);
    rest();
    expect(rows()).toEqual(['#needsYou 3', '$b', '$c', '$a']);
  });
});

describe('Compact workflow time bands', () => {
  const ids = ['$pin', '$today', '$week', '$older'];
  const now = new Date(2026, 10, 29, 13).getTime();
  const timestamps = [now - 10 * 86_400_000, now, now - 86_400_000, now - 8 * 86_400_000];
  const bandRows = () =>
    Array.from(
      document.querySelectorAll<HTMLElement>(
        '[data-time-band], [data-compact-section], [data-scroll-anchor]'
      ),
      (row) => row.dataset.timeBand ?? row.dataset.compactSection ?? row.dataset.scrollAnchor
    );

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    state.pinned = ['$pin'];
    state.needsYouActivityTs = new Map(ids.map((id, index) => [id, timestamps[index]!]));
    state.sections = [{ id: 'needsYou', rootIds: ids }];
  });

  it('bands List only in newest-activity sort, with pins above and no extra card anchors', () => {
    const records = new Map(
      ids.map((id, index) => [
        id,
        {
          status: { lastActivityTs: index === 2 ? undefined : timestamps[index] },
          cache: { oldestTs: timestamps[index] },
        } as ThreadRecord,
      ])
    );
    const { container, rerender } = render(view(ids, false, room, undefined, false, true, records));
    expect(
      container.querySelector('[data-pinned-threads] [data-scroll-anchor="$pin"]')
    ).not.toBeNull();
    expect(bandRows()).toEqual(['$pin', 'today', '$today', 'thisWeek', '$week', 'older', '$older']);
    const dividers = [...container.querySelectorAll('[data-time-band]')];
    expect(dividers.map((node) => node.textContent)).toEqual([
      'threadFilter.timeBand.today',
      'threadFilter.timeBand.thisWeek',
      'threadFilter.timeBand.older',
    ]);
    for (const divider of dividers) {
      expect(
        divider.matches('[data-scroll-anchor], [data-compact-card], [data-motion-row], [tabindex]')
      ).toBe(false);
    }
    const selected = container.querySelector('[data-scroll-anchor="$week"]');
    rerender(view(ids, false, room, undefined, false, false, records));
    expect(bandRows()).toEqual(ids);
    expect(container.querySelector('[data-scroll-anchor="$week"]')).toBe(selected);
  });

  it('keeps one Group header, puts the pin before time bands, and hides bands when folded', () => {
    const { container } = render(view(ids));
    expect(bandRows()).toEqual([
      'needsYou',
      '$pin',
      'today',
      '$today',
      'thisWeek',
      '$week',
      'older',
      '$older',
    ]);
    expect(container.querySelectorAll('[data-compact-section="needsYou"]')).toHaveLength(1);
    fireEvent.click(header('needsYou'));
    expect(bandRows()).toEqual(['needsYou']);
  });
});

describe('the Compact room in sections', () => {
  it('keeps a 730-card room bounded on every commit while discovering its extent', () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
    });
    const ids = Array.from({ length: 730 }, (_, index) => `$card${index}`);
    state.sections = [
      { id: 'needsYou', rootIds: ids.slice(0, 40) },
      { id: 'done', rootIds: ids.slice(40) },
    ];
    localStorage.setItem(`compactRoomSections:${ME}`, JSON.stringify({ on: true, folded: [] }));
    stubCompactLayout({
      width: () => 390,
      clientHeight: 810,
      gap: 4.25,
      rowHeight: (row) =>
        row.hasAttribute('data-scroll-anchor')
          ? 81.25 + (Number(row.dataset.scrollAnchor?.slice(5)) % 3) * 7.5
          : Number.parseFloat(row.style.height) || 32.25,
    });
    const commits: number[] = [];
    try {
      render(
        <Profiler
          id="compact"
          onRender={() => {
            commits.push(document.querySelectorAll('button[data-thread-root-id]').length);
          }}
        >
          {view(ids)}
        </Profiler>
      );
      tickFrames(75);
      expect(header('needsYou').textContent).toContain('· 40');
      expect(header('done').textContent).toContain('· 690');
      expect(document.querySelector('[data-cards-pending]')).toBeNull();
      expect(Math.max(...commits)).toBeLessThanOrEqual(60);
    } finally {
      cleanup();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  }, 30_000);

  it('lists the cards under their headers, with counts, and Done folded at first', () => {
    render(view(['$streaming', '$job', '$snoozed', '$read', '$done']));

    expect(rows()).toEqual([
      '#needsYou 1',
      '$read',
      '#working 2',
      '$job',
      '$streaming',
      '#later 1',
      '$snoozed',
      '#done 1',
    ]);
    // Each header names its section as the workflow tab that shows it.
    expect(header('needsYou').textContent).toBe('thread.workflow.needsYou · 1');
    expect(header('working').getAttribute('aria-expanded')).toBe('true');
    expect(header('done').getAttribute('aria-expanded')).toBe('false');
    // A header is no card: the scroll position is never restored against it.
    expect(document.querySelector('[data-compact-section][data-scroll-anchor]')).toBeNull();
  });

  it.each([false, true])(
    'keeps empty Needs you next to working cards (columns: %s)',
    (columnsMode) => {
      state.sections = undefined;
      const defaults = createDefaultRoomThreadFilterState('compact');
      const records = new Map(
        ['$job', '$done'].map((threadRootId) => [
          threadRootId,
          {
            threadRootId,
            presentation: { peopleIds: [] },
            status: { isStreaming: threadRootId === '$job', isResolved: threadRootId === '$done' },
            cache: {},
          } as unknown as ThreadRecord,
        ])
      );
      const renderView = (props: Partial<CompactRoomViewProps> = {}) => (
        <CompactRoomView
          room={room}
          onThreadClick={vi.fn()}
          compactRoomScrollStateRef={{ current: viewMemory }}
          sectionsNow={NOW}
          threadRootIds={['$job', '$done']}
          columnsMode={columnsMode}
          threadRecordMap={records}
          {...props}
        />
      );
      const { container, rerender } = render(
        renderView({ indexPending: true, countsSettled: true })
      );
      const section = () =>
        container.querySelector(`[data-compact-${columnsMode ? 'column' : 'section'}="needsYou"]`);
      expect(section()?.querySelector('[data-workflow-count]')?.textContent).toBe('0');
      expect(screen.queryByText('threadNav.emptyNeedsYou')).toBeNull();

      rerender(renderView());
      expect(section()?.contains(screen.getByText('threadNav.emptyNeedsYou'))).toBe(true);
      if (!columnsMode) expect(section()?.querySelector('button')).toBeNull();
      rerender(renderView({ effectiveFilterState: { ...defaults, freeText: 'job' } }));
      expect(section()?.contains(screen.getByText('threadNav.emptyNeedsYouFiltered'))).toBe(true);
      rerender(
        renderView({
          threadRootIds: ['$done'],
          effectiveFilterState: { ...defaults, resolved: 'include' },
        })
      );
      expect(section()).toBeNull();

      const filterState = { ...defaults, freeText: 'no match' };
      rerender(
        renderView({
          threadRootIds: [],
          effectiveFilterState: filterState,
          emptyState: {
            filterState,
            now: NOW,
            canCompose: false,
            onReset: vi.fn(),
            onShowSnoozed: vi.fn(),
          },
        })
      );
      expect(container.querySelector('[data-compact-room-empty-state="filtered"]')).not.toBeNull();
      expect(section()).toBeNull();
    }
  );

  it.each([false, true])(
    'reveals Done without changing its stored fold (columns: %s)',
    (columnsMode) => {
      state.sections = [{ id: 'done', rootIds: ['$done'] }];
      const grouped = (expandDone: boolean) => (
        <CompactRoomView
          room={room}
          threadRootIds={['$done']}
          threadRecordMap={new Map()}
          onThreadClick={vi.fn()}
          compactRoomScrollStateRef={{ current: viewMemory }}
          sectionsNow={NOW}
          columnsMode={columnsMode}
          expandDone={expandDone}
        />
      );
      const { container, rerender } = render(grouped(false));
      const doneCard = () => container.querySelector('[data-thread-root-id="$done"]');
      expect(doneCard()).toBeNull();
      const key = `compactRoomSections:${ME}`;
      const storedFold = localStorage.getItem(key);
      rerender(grouped(true));
      expect(doneCard()).not.toBeNull();
      expect(
        container.querySelector(
          '[data-compact-section="done"] button, button[data-compact-column-header="done"]'
        )
      ).toBeNull();
      expect(localStorage.getItem(key)).toBe(storedFold);
      rerender(grouped(false));
      expect(doneCard()).toBeNull();
    }
  );

  it('folds and opens a section from its header, for the whole account', () => {
    render(view(['$streaming', '$job', '$snoozed', '$read', '$done']));

    act(() => {
      fireEvent.click(header('done'));
      fireEvent.click(header('working'));
    });

    expect(rows()).toEqual([
      '#needsYou 1',
      '$read',
      '#working 2',
      '#later 1',
      '$snoozed',
      '#done 1',
      '$done',
    ]);
    expect(JSON.parse(localStorage.getItem(`compactRoomSections:${ME}`) ?? 'null')).toEqual({
      v: 3,
      on: false,
      columns: false,
      folded: ['quiet', 'working'],
      order: ['needsYou', 'working', 'later', 'quiet', 'done'],
    });
  });

  it('fades cards in the folded section, not cards swapped for a spacer', () => {
    vi.useFakeTimers();
    vi.stubGlobal('CSS', { supports: () => true });
    const layout = stubCompactLayout();
    const rect = vi.mocked(HTMLElement.prototype.getBoundingClientRect).getMockImplementation()!;
    const motion = standInForListMotion();
    motion.rects.mockImplementation(function rectInList(this: HTMLElement) {
      return rect.call(this.closest<HTMLElement>('[data-scroll-anchor]') ?? this);
    });
    const folding = Array.from({ length: 24 }, (_, i) => `$fold${i}`);
    const staying = Array.from({ length: 36 }, (_, i) => `$stay${i}`);
    state.sections = [
      { id: 'needsYou', rootIds: folding },
      { id: 'working', rootIds: staying },
    ];
    try {
      const { container } = render(view([...folding, ...staying]));
      const scroller = container.querySelector<HTMLElement>('[data-compact-room-view]')!;
      const card = (id: string) => scroller.querySelector(`[data-scroll-anchor="${id}"]`);
      tickFrames(8);
      // At the section boundary, one card above and one below the viewport are still mounted.
      layout.scroll(scroller, 2400);
      expect(card('$fold23')).not.toBeNull();
      expect(card('$stay3')).not.toBeNull();

      fireEvent.click(header('needsYou'));

      expect(card('$stay3')).toBeNull();
      expect(scroller.querySelector('[data-compact-spacer]')).not.toBeNull();
      const leaving = motion.left();
      const faded = leaving.map((copy) =>
        copy.querySelector('[data-thread-root-id]')?.getAttribute('data-thread-root-id')
      );
      expect(faded).toContain('$fold23');
      expect(faded).not.toContain('$stay3');

      for (const copy of leaving) {
        for (const propertyName of ['opacity', 'scale']) {
          copy.dispatchEvent(
            Object.assign(new Event('transitionend', { bubbles: true }), { propertyName })
          );
        }
        expect(copy.isConnected).toBe(false);
      }
      layout.scroll(scroller, 0);
      expect(card('$stay3')).not.toBeNull();
    } finally {
      cleanup();
      motion.restore();
      vi.restoreAllMocks();
    }
  });

  it('starts Quiet folded and expands on click', () => {
    state.sections = [
      { id: 'needsYou', rootIds: ['$active'] },
      { id: 'quiet', rootIds: ['$old'] },
    ];
    const { rerender } = render(view(['$active', '$old'], true, room, 'needsYou'));

    expect(rows()).toEqual(['#needsYou 1', '$active', '#quiet 1']);
    expect(header('needsYou').getAttribute('aria-expanded')).toBe('true');
    expect(header('quiet').getAttribute('aria-expanded')).toBe('false');

    act(() => {
      fireEvent.click(header('quiet'));
    });
    expect(rows()).toEqual(['#needsYou 1', '$active', '#quiet 1', '$old']);
    expect(header('quiet').getAttribute('aria-expanded')).toBe('true');

    // When all threads are quiet, only the collapsed Quiet header shows.
    act(() => {
      fireEvent.click(header('quiet'));
    });
    state.sections = [{ id: 'quiet', rootIds: ['$old', '$older'] }];
    rerender(view(['$old', '$older'], true, room, 'needsYou'));
    expect(rows()).toEqual(['#quiet 2']);
    expect(header('quiet').getAttribute('aria-expanded')).toBe('false');

    act(() => {
      fireEvent.click(header('quiet'));
    });
    expect(rows()).toEqual(['#quiet 2', '$old', '$older']);
  });

  it('allows collapsing a lone section when not on a single-bucket tab and persists the fold', () => {
    state.sections = [{ id: 'working', rootIds: ['$job', '$streaming'] }];
    render(view(['$job', '$streaming']));

    expect(rows()).toEqual(['#working 2', '$job', '$streaming']);
    expect(header('working').getAttribute('aria-expanded')).toBe('true');

    act(() => {
      fireEvent.click(header('working'));
    });

    expect(rows()).toEqual(['#working 2']);
    expect(header('working').getAttribute('aria-expanded')).toBe('false');
    expect(JSON.parse(localStorage.getItem(`compactRoomSections:${ME}`) ?? 'null')).toEqual({
      v: 3,
      on: false,
      columns: false,
      folded: ['quiet', 'done', 'working'],
      order: ['needsYou', 'working', 'later', 'quiet', 'done'],
    });
  });

  it('starts a lone section folded when its bucket is stored folded and opens it on click', () => {
    localStorage.setItem(
      `compactRoomSections:${ME}`,
      JSON.stringify({ on: true, folded: ['working', 'done'] })
    );
    state.sections = [{ id: 'working', rootIds: ['$job'] }];
    render(view(['$job']));

    expect(rows()).toEqual(['#working 1']);
    expect(header('working').getAttribute('aria-expanded')).toBe('false');

    act(() => {
      fireEvent.click(header('working'));
    });

    expect(rows()).toEqual(['#working 1', '$job']);
    expect(header('working').getAttribute('aria-expanded')).toBe('true');
  });

  it('leads each section with its pinned cards instead of a Pinned list of their own', () => {
    state.pinned = ['$read'];
    render(view(['$read', '$streaming', '$job', '$snoozed', '$done']));

    expect(document.querySelector('[data-pinned-threads]')).toBeNull();
    expect(screen.queryByText('threadNav.pinned')).toBeNull();
    expect(rows()).toContain('$read');
  });

  it('keeps the rows in place through the press, and regroups after the click', () => {
    const { rerender } = render(view(['$streaming', '$job', '$snoozed', '$read', '$done']));
    const list = header('working').closest<HTMLElement>('[data-compact-room-view] > div')!;
    act(() => {
      fireEvent.pointerDown(list, { isPrimary: true });
    });

    // The job ends: its thread needs you now.
    state.sections = [
      { id: 'needsYou', rootIds: ['$job', '$read'] },
      { id: 'working', rootIds: ['$streaming'] },
      { id: 'later', rootIds: ['$snoozed'] },
      { id: 'done', rootIds: ['$done'] },
    ];
    rerender(view(['$streaming', '$job', '$snoozed', '$read', '$done']));
    expect(rows().slice(0, 5)).toEqual([
      '#needsYou 2',
      '$read',
      '#working 1',
      '$job',
      '$streaming',
    ]);

    act(() => {
      fireEvent.pointerUp(document.body);
      fireEvent.click(document.body);
    });
    expect(rows()).toEqual([
      '#needsYou 2',
      '$job',
      '$read',
      '#working 1',
      '$streaming',
      '#later 1',
      '$snoozed',
      '#done 1',
    ]);
  });

  describe('while the pointer holds the order', () => {
    /** Renders `initial`, holds the order, then gives the list `next` with `added` threads. */
    const holdThenRegroup = (
      initial: CompactThreadSection[],
      next: CompactThreadSection[],
      added: string[] = [],
      pressed?: string
    ) => {
      state.sections = initial;
      const rootIds = initial.flatMap(({ rootIds: ids }) => ids);
      const { rerender } = render(view(rootIds));
      const list = document.querySelector<HTMLElement>('[data-compact-room-view] > div')!;
      const target = pressed ? list.querySelector(`[data-scroll-anchor="${pressed}"]`)! : list;
      act(() => {
        fireEvent.pointerDown(target, { isPrimary: true });
      });
      state.sections = next;
      rerender(view([...added, ...rootIds]));
      return () =>
        act(() => {
          fireEvent.pointerUp(document.body);
          fireEvent.click(document.body);
        });
    };

    it('keeps the header of a section its last card left, with no count, until let go', () => {
      const release = holdThenRegroup(
        [
          { id: 'needsYou', rootIds: ['$read'] },
          { id: 'working', rootIds: ['$job'] },
        ],
        [{ id: 'needsYou', rootIds: ['$job', '$read'] }]
      );

      expect(rows()).toEqual(['#needsYou 2', '$read', '#working 0', '$job']);

      release();
      expect(rows()).toEqual(['#needsYou 2', '$job', '$read']);
    });

    it('keeps a card that moves into folded Done in view until let go', () => {
      const release = holdThenRegroup(
        [
          { id: 'needsYou', rootIds: ['$a', '$b'] },
          { id: 'done', rootIds: ['$done'] },
        ],
        [
          { id: 'needsYou', rootIds: ['$b'] },
          { id: 'done', rootIds: ['$a', '$done'] },
        ]
      );

      expect(rows()).toEqual(['#needsYou 1', '$a', '$b', '#done 2']);

      release();
      expect(rows()).toEqual(['#needsYou 1', '$b', '#done 2']);
    });

    it('shows no header for a section a shown card moves into until let go', () => {
      const release = holdThenRegroup(
        [{ id: 'needsYou', rootIds: ['$a', '$b'] }],
        [
          { id: 'needsYou', rootIds: ['$b'] },
          { id: 'later', rootIds: ['$a'] },
        ]
      );

      expect(rows()).toEqual(['#needsYou 1', '$a', '$b']);

      release();
      expect(rows()).toEqual(['#needsYou 1', '$b', '#later 1', '$a']);
    });

    it('keeps B in place under the pointer while A starts working, until let go', () => {
      const release = holdThenRegroup(
        [
          { id: 'needsYou', rootIds: ['$a', '$b'] },
          { id: 'working', rootIds: ['$w'] },
        ],
        [
          { id: 'needsYou', rootIds: ['$b'] },
          { id: 'working', rootIds: ['$a', '$w'] },
        ],
        [],
        '$b'
      );

      expect(rows()).toEqual(['#needsYou 1', '$a', '$b', '#working 2', '$w']);

      release();
      expect(rows()).toEqual(['#needsYou 1', '$b', '#working 2', '$a', '$w']);
    });

    it('keeps a folded lone section folded when a second section arrives while held and after release', () => {
      localStorage.setItem(
        `compactRoomSections:${ME}`,
        JSON.stringify({ on: true, folded: ['needsYou'] })
      );
      const release = holdThenRegroup(
        [{ id: 'needsYou', rootIds: ['$b'] }],
        [
          { id: 'needsYou', rootIds: ['$b'] },
          { id: 'working', rootIds: ['$a'] },
        ],
        ['$a']
      );

      expect(rows()).toEqual(['#needsYou 1', '#working 1', '$a']);
      expect(header('needsYou').getAttribute('aria-expanded')).toBe('false');

      release();
      expect(rows()).toEqual(['#needsYou 1', '#working 1', '$a']);
      expect(header('needsYou').getAttribute('aria-expanded')).toBe('false');
    });

    it('keeps a folded Done section and waits for a departing Needs you card before showing the hint', () => {
      const release = holdThenRegroup(
        [
          { id: 'needsYou', rootIds: ['$a'] },
          { id: 'done', rootIds: ['$done'] },
        ],
        [
          { id: 'needsYou', rootIds: [] },
          { id: 'done', rootIds: ['$a', '$done'] },
        ],
        [],
        '$a'
      );

      expect(rows()).toEqual(['#needsYou 0', '$a', '#done 2']);
      expect(screen.queryByText('threadNav.emptyNeedsYou')).toBeNull();
      expect(header('done').getAttribute('aria-expanded')).toBe('false');

      release();
      expect(screen.getByText('threadNav.emptyNeedsYou').parentElement?.textContent).toContain(
        '· 0'
      );
      expect(rows()).not.toContain('$a');
      expect(header('done').getAttribute('aria-expanded')).toBe('false');
    });

    it('removes the hint when Working gains a result, before the reader lets that card move', () => {
      const release = holdThenRegroup(
        [
          { id: 'needsYou', rootIds: [] },
          { id: 'working', rootIds: ['$job'] },
        ],
        [{ id: 'needsYou', rootIds: ['$job'] }],
        [],
        '$job'
      );
      expect(rows()).toEqual(['#needsYou 1', '#working 0', '$job']);
      expect(screen.queryByText('threadNav.emptyNeedsYou')).toBeNull();
      release();
      expect(rows()).toEqual(['#needsYou 1', '$job']);
    });

    it('keeps a held section in its shown order while a new section comes in before it', () => {
      const release = holdThenRegroup(
        [
          { id: 'working', rootIds: ['$a', '$b'] },
          { id: 'done', rootIds: ['$done'] },
        ],
        // $a finished and a new thread $n came in: both need you now, and Needs you sorts $n first.
        [
          { id: 'needsYou', rootIds: ['$n', '$a'] },
          { id: 'working', rootIds: ['$b'] },
          { id: 'done', rootIds: ['$done'] },
        ],
        ['$n']
      );

      expect(rows()).toEqual(['#needsYou 2', '$n', '#working 1', '$a', '$b', '#done 1']);

      release();
      expect(rows()).toEqual(['#needsYou 2', '$n', '$a', '#working 1', '$b', '#done 1']);
    });

    it('holds no section of the room before when the next room opens under the pointer', () => {
      const { rerender } = render(view(['$streaming', '$job', '$snoozed', '$read', '$done']));
      const list = document.querySelector<HTMLElement>('[data-compact-room-view] > div')!;
      act(() => {
        fireEvent.pointerDown(list, { isPrimary: true });
      });

      // The same view shows the next room (Alt+Down), the pointer still on the cards.
      const nextRoom = { roomId: '!next:example.org', myUserId: ME } as unknown as Room;
      state.sections = [{ id: 'needsYou', rootIds: ['$b1', '$b2'] }];
      rerender(
        <CompactRoomView
          room={nextRoom}
          threadRootIds={['$b1', '$b2']}
          threadRecordMap={new Map()}
          onThreadClick={vi.fn()}
          compactRoomScrollStateRef={{ current: new Map() }}
          sectionsNow={NOW}
        />
      );

      expect(rows()).toEqual(['#needsYou 2', '$b1', '$b2']);
    });

    it('shows a new thread under its own header, which comes with it', () => {
      state.sections = [{ id: 'needsYou', rootIds: ['$a'] }];
      const { rerender } = render(view(['$a']));
      const list = document.querySelector<HTMLElement>('[data-compact-room-view] > div')!;
      act(() => {
        fireEvent.pointerDown(list, { isPrimary: true });
      });

      state.sections = [
        { id: 'needsYou', rootIds: ['$a'] },
        { id: 'working', rootIds: ['$new'] },
      ];
      rerender(view(['$new', '$a']));

      expect(rows()).toEqual(['#needsYou 1', '$a', '#working 1', '$new']);
    });
  });

  it('retains the first visible card when it moves to a different section during discovery', () => {
    const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(450);
    const bounds = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function row(this: HTMLElement) {
        return new DOMRect(
          0,
          this.hasAttribute('data-scroll-anchor') && this.dataset.scrollAnchor !== '$a' ? 500 : 0,
          390,
          100
        );
      });
    const waiting = Array.from({ length: 100 }, (_unused, index) => `$waiting${index}`);
    const ids = ['$a', ...waiting];
    state.sections = [{ id: 'needsYou', rootIds: ids }];
    const { rerender } = render(view(ids));
    expect(rows()).toContain('$a');

    // $a starts working below the Needs you cards before the rest of those cards mount.
    state.sections = [
      { id: 'needsYou', rootIds: waiting },
      { id: 'working', rootIds: ['$a'] },
    ];
    rerender(view(ids));

    expect(document.querySelector('[data-cards-pending]')).not.toBeNull();
    expect(rows().slice(-2)).toEqual(['#working 1', '$a']);
    bounds.mockRestore();
    height.mockRestore();
  });

  it('mounts the first screenful on the way back from a card in folded Done', () => {
    const waiting = Array.from({ length: 60 }, (_unused, index) => `$waiting${index}`);
    state.sections = [
      { id: 'needsYou', rootIds: waiting },
      { id: 'done', rootIds: ['$done'] },
    ];
    const place = { scrollTop: 9000, anchors: [{ key: '$done', offset: 0 }] };
    // jsdom has none; the list follows the place the reader left while its cards mount.
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe = vi.fn();
        disconnect = vi.fn();
      }
    );
    render(
      <CompactRoomView
        room={room}
        threadRootIds={[...waiting, '$done']}
        threadRecordMap={new Map()}
        onThreadClick={vi.fn()}
        compactRoomScrollStateRef={{ current: new Map([[ROOM_ID, place]]) }}
        sectionsNow={NOW}
      />
    );

    // The first screenful of cards, under their headers, and Done stays folded.
    expect(rows().filter((row) => !row?.startsWith('#'))).toHaveLength(24);
    expect(rows()).not.toContain('$done');
  });

  it("meets the address's request for a card once the card shows, not while its section is folded", () => {
    const memory: ScrollAnchorMemory = new Map();
    // What a return to the entry finds: the place the reader left, unless its request is unmet.
    const placeOnReturn = (eventId: string) => {
      const left = { scrollTop: 0, anchors: [] };
      memory.set(ROOM_ID, left);
      takeCompactFocusRequest(memory, ROOM_ID, { eventId, entryKey: 'entry' });
      return memory.get(ROOM_ID) === left ? 'left' : 'focused';
    };
    const focusing = (eventId: string) => (
      <CompactRoomView
        room={room}
        threadRootIds={['$read', '$done']}
        threadRecordMap={new Map()}
        onThreadClick={vi.fn()}
        compactRoomScrollStateRef={{ current: memory }}
        focusRequest={{ eventId, entryKey: 'entry' }}
        sectionsNow={NOW}
      />
    );

    const { rerender } = render(focusing('$done'));
    expect(rows()).not.toContain('$done');
    expect(placeOnReturn('$done')).toBe('focused');

    rerender(focusing('$read'));
    expect(rows()).toContain('$read');
    expect(placeOnReturn('$read')).toBe('left');
    expect(placeOnReturn('$done')).toBe('focused');
  });

  it('moves keyboard focus to the next open Grouped card when a live resolve folds its card away', () => {
    const renderGrouped = () => view(['$read', '$job', '$streaming', '$snoozed', '$done']);
    const { container, rerender } = render(renderGrouped());
    const card = (id: string) =>
      container.querySelector<HTMLButtonElement>(`[data-thread-root-id="${id}"]`)!;
    act(() => {
      focusCompactCard(card('$read'));
    });

    state.sections = [
      { id: 'working', rootIds: ['$job', '$streaming'] },
      { id: 'later', rootIds: ['$snoozed'] },
      { id: 'done', rootIds: ['$read', '$done'] },
    ];
    rerender(renderGrouped());
    expect(header('done').getAttribute('aria-expanded')).toBe('false');
    expect(card('$read')).toBeNull();
    expect(document.activeElement).toBe(card('$job'));
    fireEvent.keyDown(card('$job'), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(card('$streaming'));
    fireEvent.keyDown(card('$streaming'), { key: 'Home' });
    expect(document.activeElement).toBe(card('$job'));
  });

  it('keeps keyboard navigation when a focused card changes columns or moves into folded Done', () => {
    const ids = ['$read', '$job', '$streaming', '$snoozed', '$done'];
    const renderBoard = () => view(ids, true, room, undefined, true);
    const { container, rerender } = render(renderBoard());
    const card = (id: string) =>
      container.querySelector<HTMLButtonElement>(`[data-thread-root-id="${id}"]`)!;
    const jobInWorking = card('$job');
    expect(jobInWorking.closest('[data-compact-column="working"]')).not.toBeNull();
    act(() => {
      focusCompactCard(jobInWorking);
    });

    state.sections = [
      { id: 'needsYou', rootIds: ['$read', '$job'] },
      { id: 'working', rootIds: ['$streaming'] },
      { id: 'later', rootIds: ['$snoozed'] },
      { id: 'done', rootIds: ['$done'] },
    ];
    rerender(renderBoard());
    const jobInNeedsYou = card('$job');
    expect(jobInNeedsYou).not.toBe(jobInWorking);
    expect(jobInNeedsYou.closest('[data-compact-column="needsYou"]')).not.toBeNull();
    expect(document.activeElement).toBe(jobInNeedsYou);
    expect(jobInNeedsYou.hasAttribute('data-key-focus')).toBe(true);
    fireEvent.keyDown(jobInNeedsYou, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(card('$streaming'));
    fireEvent.keyDown(card('$streaming'), { key: 'ArrowUp' });
    expect(document.activeElement).toBe(jobInNeedsYou);

    state.sections = [
      { id: 'needsYou', rootIds: ['$read'] },
      { id: 'working', rootIds: ['$streaming'] },
      { id: 'later', rootIds: ['$snoozed'] },
      { id: 'done', rootIds: ['$done', '$job'] },
    ];
    rerender(renderBoard());
    expect(container.querySelector('[data-compact-column-rail="done"]')).not.toBeNull();
    expect(card('$job')).toBeNull();
    expect(document.activeElement).toBe(card('$streaming'));
  });

  it.each([false, true])(
    'does not reclaim focus after the reader blurs a card (columns: %s)',
    (columnsMode) => {
      const ids = ['$read', '$job', '$streaming', '$snoozed', '$done'];
      const renderView = () => view(ids, true, room, undefined, columnsMode);
      const { container, rerender } = render(renderView());
      const job = container.querySelector<HTMLButtonElement>('[data-thread-root-id="$job"]')!;
      act(() => {
        focusCompactCard(job);
      });
      expect(document.activeElement).toBe(job);
      // A click on unfocusable background leaves no new focus target.
      act(() => job.blur());
      expect(document.activeElement).toBe(document.body);

      state.sections = [
        { id: 'needsYou', rootIds: ['$read'] },
        { id: 'working', rootIds: ['$streaming'] },
        { id: 'later', rootIds: ['$snoozed'] },
        { id: 'done', rootIds: ['$job', '$done'] },
      ];
      rerender(renderView());
      expect(job.isConnected).toBe(false);
      expect(document.activeElement).toBe(document.body);
    }
  );

  it('keeps the focused Columns action after a live move, or focuses the card if the action disappears', () => {
    const needsYou = Array.from({ length: COMPACT_COLUMN_INITIAL_CARDS }, (_, i) => `$read-${i}`);
    const ids = [...needsYou, '$job', '$done'];
    state.canResolve = true;
    state.sections = [
      { id: 'needsYou', rootIds: needsYou },
      { id: 'working', rootIds: ['$job'] },
      { id: 'done', rootIds: ['$done'] },
    ];
    const renderBoard = () => view(ids, true, room, undefined, true);
    const { container, rerender } = render(renderBoard());
    const job = (selector: string) =>
      container.querySelector<HTMLButtonElement>(`[data-scroll-anchor="$job"] ${selector}`)!;
    const more = '[data-compact-thread-more]';
    const resolve = '[data-compact-thread-resolve]';
    fireEvent.click(container.querySelector('[data-compact-column-rail="done"]')!);
    const workingMore = job(more);
    act(() => {
      focusCompactCard(workingMore);
    });
    expect(document.activeElement).toBe(workingMore);

    // Finishing the run moves the card past the destination's initial cap.
    state.sections = [
      { id: 'needsYou', rootIds: [...needsYou, '$job'] },
      { id: 'done', rootIds: ['$done'] },
    ];
    rerender(renderBoard());
    expect(job(more)).not.toBe(workingMore);
    expect(job(more).closest('[data-compact-column="needsYou"]')).not.toBeNull();
    expect(document.activeElement).toBe(job(more));
    expect(job(more).hasAttribute('data-key-focus')).toBe(true);

    act(() => {
      focusCompactCard(job(resolve));
    });
    expect(document.activeElement).toBe(job(resolve));
    state.resolvedId = '$job';
    state.sections = [
      { id: 'needsYou', rootIds: needsYou },
      { id: 'done', rootIds: ['$job', '$done'] },
    ];
    rerender(renderBoard());
    expect(job(resolve)).toBeNull();
    expect(job('[data-thread-root-id]').closest('[data-compact-column="done"]')).not.toBeNull();
    expect(document.activeElement).toBe(job('[data-thread-root-id]'));
  });

  it('renders Columns board when columnsMode is true, passes only open column card IDs to view models, and preserves the empty state', () => {
    const { rerender } = render(
      view(['$read', '$job', '$streaming', '$snoozed', '$done'], true, room, undefined, true)
    );
    expect(document.querySelector('[data-compact-columns-board="true"]')).not.toBeNull();
    // Done starts folded -> 0 cards mounted in Done and $done is omitted from view models!
    expect(
      document.querySelector('[data-compact-column="done"][data-collapsed="true"]')
    ).not.toBeNull();
    expect(state.lastViewModelIds).toEqual(['$read', '$job', '$streaming', '$snoozed']);
    expect(state.lastViewModelIds).not.toContain('$done');

    // Clicking the collapsed Done rail expands it and requests $done view model.
    fireEvent.click(document.querySelector('[data-compact-column-rail="done"]')!);
    expect(state.lastViewModelIds).toContain('$done');

    // Empty list falls back to empty state instead of an empty board.
    rerender(view([], true, room, undefined, true));
    expect(document.querySelector('[data-compact-columns-board]')).toBeNull();
    expect(screen.getByText('mindroomUi.threads.compactRoomView.noThreads')).toBeTruthy();
  });

  it('renders Columns mode with real layout geometry without render loops, preserves per-column scroll, releases touch pointerCancel hold, reveals End/focusRequest past 40 cards', () => {
    const manyIds = Array.from({ length: 75 }, (_, i) => `$col-${i}`);
    state.sections = [
      { id: 'needsYou', rootIds: ['$need-0'] },
      { id: 'working', rootIds: manyIds },
    ];
    stubCompactLayout({
      width: () => 1000,
      clientHeight: 700,
      gap: 4,
      rowHeight: () => 84,
    });
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;

    const commits: number[] = [];
    const renderView = (columnsMode: boolean, focusRequest?: CompactFocusRequest) => (
      <Profiler id="columns-loop-guard" onRender={() => commits.push(1)}>
        <CompactRoomView
          room={room}
          threadRootIds={['$need-0', ...manyIds]}
          threadRecordMap={new Map()}
          onThreadClick={vi.fn()}
          compactRoomScrollStateRef={{ current: viewMemory }}
          sectionsNow={NOW}
          columnsMode={columnsMode}
          focusRequest={focusRequest}
        />
      </Profiler>
    );

    const { rerender } = render(renderView(true));
    // Nonzero card/viewport geometry must NOT trigger a virtualizer render loop.
    expect(commits.length).toBeLessThanOrEqual(4);
    expect(document.querySelectorAll('button[data-thread-root-id]')).toHaveLength(41);

    // Complete pointerHandlers forwarding: pointerCancel and prevented touchEnd release orderHeld.
    const board = document.querySelector<HTMLElement>('[data-compact-columns-board="true"]')!;
    fireEvent.pointerDown(board, { isPrimary: true, pointerType: 'touch' });
    expect(board.getAttribute('data-order-held')).toBe('true');
    fireEvent.pointerCancel(board, { pointerType: 'touch' });
    expect(board.getAttribute('data-order-held')).toBeNull();

    fireEvent.pointerDown(board, { isPrimary: true, pointerType: 'touch' });
    expect(board.getAttribute('data-order-held')).toBe('true');
    const touchEnd = new TouchEvent('touchend', { bubbles: true, cancelable: true });
    touchEnd.preventDefault();
    act(() => {
      board.dispatchEvent(touchEnd);
    });
    expect(board.getAttribute('data-order-held')).toBeNull();

    // Pressing End from the first card expands the last open column past 40 cards and focuses $col-74.
    expect(document.querySelector('button[data-thread-root-id="$col-74"]')).toBeNull();
    const firstCard = document.querySelector<HTMLButtonElement>(
      'button[data-thread-root-id="$need-0"]'
    )!;
    act(() => firstCard.focus());
    fireEvent.keyDown(firstCard, { key: 'End' });
    const lastCard = document.querySelector<HTMLButtonElement>(
      'button[data-thread-root-id="$col-74"]'
    )!;
    expect(lastCard).not.toBeNull();
    expect(document.activeElement).toBe(lastCard);

    // Per-column limit (>40) and deep scrollTop are BOTH preserved across Columns -> Vertical -> Columns remounts.
    const workingBody = document.querySelector<HTMLDivElement>(
      '[data-compact-column-body="working"]'
    )!;
    workingBody.scrollTop = 4_200;
    fireEvent.scroll(workingBody);
    rerender(renderView(false));
    expect(document.querySelector('[data-compact-columns-board]')).toBeNull();
    rerender(renderView(true));
    // All 75 working cards (+ 1 needsYou card = 76) stay revealed immediately on return before scrollTop restore.
    expect(document.querySelectorAll('button[data-thread-root-id]')).toHaveLength(76);
    expect(
      document.querySelector<HTMLDivElement>('[data-compact-column-body="working"]')?.scrollTop
    ).toBe(4_200);

    // Pushed focusRequest on a fresh memory targeting card >40 reveals & meets it.
    const freshMemory: ScrollAnchorMemory = new Map();
    const renderFresh = (focusRequest?: CompactFocusRequest) => (
      <CompactRoomView
        room={room}
        threadRootIds={['$need-0', ...manyIds]}
        threadRecordMap={new Map()}
        onThreadClick={vi.fn()}
        compactRoomScrollStateRef={{ current: freshMemory }}
        sectionsNow={NOW}
        columnsMode
        focusRequest={focusRequest}
      />
    );
    cleanup();
    scrollIntoView.mockClear();
    const pushedRender = render(renderFresh());
    expect(document.querySelector('button[data-thread-root-id="$col-65"]')).toBeNull();
    const pushedReq: CompactFocusRequest = {
      eventId: '$col-65',
      entryKey: 'pin-link',
      pushed: true,
    };
    takeCompactFocusRequest(freshMemory, ROOM_ID, pushedReq);
    expect(isCompactFocusRequestOpen(freshMemory, pushedReq)).toBe(true);
    pushedRender.rerender(renderFresh(pushedReq));
    expect(document.querySelector('button[data-thread-root-id="$col-65"]')).not.toBeNull();
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
    expect(isCompactFocusRequestOpen(freshMemory, pushedReq)).toBe(false);

    // Fresh-tab direct ?focusEvent=1 link (entryKey: "default", non-pushed) targeting card >40 reveals & scrolls once.
    cleanup();
    scrollIntoView.mockClear();
    const directMemory: ScrollAnchorMemory = new Map();
    const directReq: CompactFocusRequest = { eventId: '$col-65', entryKey: 'default' };
    takeCompactFocusRequest(directMemory, ROOM_ID, directReq);
    const directRender = render(
      <CompactRoomView
        room={room}
        threadRootIds={['$need-0', ...manyIds]}
        threadRecordMap={new Map()}
        onThreadClick={vi.fn()}
        compactRoomScrollStateRef={{ current: directMemory }}
        sectionsNow={NOW}
        columnsMode
        focusRequest={directReq}
      />
    );
    expect(document.querySelector('button[data-thread-root-id="$col-65"]')).not.toBeNull();
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });

    // Unrelated rerenders do not keep scrolling back to the initial direct focusRequest.
    scrollIntoView.mockClear();
    directRender.rerender(
      <CompactRoomView
        room={room}
        threadRootIds={['$need-0', ...manyIds]}
        threadRecordMap={new Map()}
        onThreadClick={vi.fn()}
        compactRoomScrollStateRef={{ current: directMemory }}
        sectionsNow={NOW}
        columnsMode
        focusRequest={directReq}
      />
    );
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it('shows the cards as before while Sections are off', () => {
    render(view(['$streaming', '$job'], false));

    expect(rows()).toEqual(['$streaming', '$job']);
    expect(state.enabled.every((enabled) => !enabled)).toBe(true);
  });
});

describe('Compact order when the view switches under the pointer', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const hold = () => {
    const list = document.querySelector<HTMLElement>('[data-compact-room-view] > div')!;
    act(() => {
      fireEvent.pointerDown(list, { isPrimary: true });
    });
    return () =>
      act(() => {
        fireEvent.pointerUp(document.body);
        fireEvent.click(document.body);
      });
  };

  it('starts a flat room in its live order and holds that order on the next update', () => {
    const fallback = vi.spyOn(scrollFallback, 'useCompactScrollFallback');
    const { rerender } = render(view(['$a', '$b'], false));
    hold();
    rerender(view(['$b', '$a'], false));
    expect(rows()).toEqual(['$a', '$b']);

    const nextRoom = { roomId: '!next:example.org', myUserId: ME } as unknown as Room;
    const nextIds = ['$d', '$c'];
    rerender(view(nextIds, false, nextRoom));
    expect(fallback.mock.lastCall?.[0]).toEqual(nextIds);
    expect(rows()).toEqual(['$d', '$c']);
    rerender(view(['$c', '$d'], false, nextRoom));
    expect(rows()).toEqual(['$d', '$c']);
  });

  it('switches from Sections to flat using only the rows left after folding', () => {
    state.sections = [
      { id: 'working', rootIds: ['$a', '$b'] },
      { id: 'done', rootIds: ['$done'] },
    ];
    const ids = ['$done', '$b', '$a'];
    const { rerender } = render(view(ids));
    hold();
    expect(rows()).toEqual(['#working 2', '$a', '$b', '#done 1']);

    rerender(view(ids, false));
    // The folded card is a newcomer, so it leads, while $a and $b keep their shown order.
    expect(rows()).toEqual(['$done', '$a', '$b']);
  });

  it('reuses the section rows for scroll anchoring when the pointer lets go after a switch', () => {
    const fallback = vi.spyOn(scrollFallback, 'useCompactScrollFallback');
    state.sections = [
      { id: 'needsYou', rootIds: ['$a'] },
      { id: 'done', rootIds: ['$done'] },
    ];
    const ids = ['$a', '$done'];
    const { rerender } = render(view(ids, false));
    const release = hold();
    rerender(view(ids));
    const sectionRows = fallback.mock.lastCall?.[0];
    expect(sectionRows).toEqual(['section:needsYou', '$a', 'section:done']);

    fallback.mockClear();
    release();
    expect(fallback.mock.lastCall?.[0]).toBe(sectionRows);
  });

  it('switches from flat to live Sections, then holds those sections on the next update', () => {
    const ids = ['$a', '$b', '$c'];
    const { rerender } = render(view(ids, false));
    hold();
    state.sections = [
      { id: 'needsYou', rootIds: ['$b', '$a'] },
      { id: 'working', rootIds: ['$c'] },
    ];
    rerender(view(ids));
    expect(rows()).toEqual(['#needsYou 2', '$b', '$a', '#working 1', '$c']);

    state.sections = [{ id: 'needsYou', rootIds: ['$c', '$a', '$b'] }];
    rerender(view(ids));
    expect(rows()).toEqual(['#needsYou 3', '$b', '$a', '#working 0', '$c']);
  });
});

describe('a focus request on the mounted Compact room', () => {
  const ROW_HEIGHT = 100;
  const VIEW_HEIGHT = 300;
  const cards = Array.from({ length: 10 }, (_unused, index) => `$card${index}`);
  let inset = 0;
  let endPadding = 0;
  let layout: ReturnType<typeof stubCompactLayout>;

  beforeEach(() => {
    inset = 0;
    endPadding = 0;
    state.unreachable = false;
    // jsdom 31 reports CSS.supports('overflow-anchor', 'auto') === true without scroll anchoring.
    vi.stubGlobal('CSS', { supports: (property: string) => property !== 'overflow-anchor' });
    layout = stubCompactLayout({
      width: () => 300,
      clientHeight: VIEW_HEIGHT,
      inset: () => inset,
      endPadding: () => endPadding,
      clampScrollTop: true,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const memory: ScrollAnchorMemory = new Map();
  const at = (
    focusRequest?: CompactFocusRequest,
    ids = cards,
    indexPending = false,
    records = new Map<string, ThreadRecord>()
  ) => {
    if (focusRequest) takeCompactFocusRequest(memory, ROOM_ID, focusRequest);
    return (
      <CompactRoomView
        room={room}
        threadRootIds={ids}
        threadRecordMap={records}
        onThreadClick={vi.fn()}
        compactRoomScrollStateRef={{ current: memory }}
        focusRequest={focusRequest}
        indexPending={indexPending}
      />
    );
  };
  const topOf = (key: string) =>
    document.querySelector(`[data-scroll-anchor="${key}"]`)!.getBoundingClientRect().top;
  const scroller = () => document.querySelector<HTMLElement>('[data-compact-room-view]')!;
  const inView = () =>
    [...document.querySelectorAll<HTMLElement>('[data-scroll-anchor]')]
      .filter((card) => {
        const { top, bottom } = card.getBoundingClientRect();
        return bottom > 0 && top < VIEW_HEIGHT;
      })
      .map((card) => card.dataset.scrollAnchor);

  it('brings a card out of view to its place below the top, once, and leaves one in view', () => {
    memory.clear();
    memory.set(ROOM_ID, { scrollTop: 700, anchors: [{ key: '$card8', offset: 100 }] });
    const { rerender } = render(at());
    layout.scrollTop = 0;

    rerender(at({ eventId: '$card8', entryKey: 'pin', pushed: true }));
    expect(topOf('$card8')).toBe(160);

    layout.scrollTop = 100;
    rerender(at({ eventId: '$card8', entryKey: 'pin', pushed: true }));
    expect(layout.scrollTop).toBe(100);

    rerender(at({ eventId: '$card2', entryKey: 'next', pushed: true }));
    expect(layout.scrollTop).toBe(100);

    rerender(at({ eventId: '$card8', entryKey: 'pin' }));
    expect(layout.scrollTop).toBe(100);
  });

  describe('with an already measured window', () => {
    const large = Array.from({ length: 120 }, (_, index) => `$card${index}`);
    const measure = () => {
      let prevScroll = 0;
      let prevExtent = layout.extent();
      for (let i = 0; i < 16; i += 1) {
        const view = document.querySelector('[data-compact-room-view]');
        if (view && layout.scrollTop !== prevScroll) {
          prevScroll = layout.scrollTop;
          act(() => {
            fireEvent.scroll(view);
          });
        }
        tickFrames(1);
        if (layout.extent() !== prevExtent) {
          prevExtent = layout.extent();
          act(() => layout.resize());
        }
      }
    };
    const leaveAt = (top: number) => {
      memory.clear();
      const { unmount } = render(at(undefined, large));
      measure();
      layout.scroll(scroller(), top);
      unmount();
      layout.scrollTop = 0;
    };
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('keeps an off-window pushed target mounted for placement', () => {
      memory.clear();
      const { rerender } = render(at(undefined, large));
      measure();
      expect(document.querySelector('[data-scroll-anchor="$card100"]')).toBeNull();
      rerender(at({ eventId: '$card100', entryKey: 'deep-push', pushed: true }, large));
      expect(layout.scrollTop).toBe(9840);
      expect(topOf('$card100')).toBe(160);
      rerender(at({ eventId: '$card100', entryKey: 'deep-push', pushed: true }, large));
      expect(document.querySelector('[data-scroll-anchor="$card100"]')).not.toBeNull();
    });

    it.each([
      ['reader wheel', true, 150],
      ['browser scroll without reader input', false, 9840],
    ])('handles a waiting far link after %s', (_, withWheel, expectedTop) => {
      memory.clear();
      const cold = large.map((id) => `${id}-${withWheel ? 'cold' : 'unseen'}`);
      const far = { eventId: cold[100]!, entryKey: `far-${withWheel}`, pushed: true };
      const { rerender } = render(at(undefined, cold));
      rerender(at(far, cold));
      expect(layout.scrollTop).toBe(0);
      if (withWheel) fireEvent.wheel(scroller());
      layout.scrollTop = 150;
      measure();
      rerender(at(far, cold));
      expect(layout.scrollTop).toBe(expectedTop);
      if (!withWheel) expect(topOf(cold[100]!)).toBe(160);
    });

    it.each([
      [
        '48 unseen roots prepended',
        () => [...Array.from({ length: 48 }, (_, i) => `$new${i}`), ...large],
        false,
        undefined,
        '$card60',
        0,
        undefined,
      ],
      [
        'one saved card deleted while indexPending',
        () => large.filter((id) => id !== '$card61'),
        true,
        6000,
        '$card60',
        0,
        undefined,
      ],
      [
        'one saved card left, one moved far down, and 36 measured roots shifted above',
        () => {
          const head = large.slice(84);
          const rest = large.slice(0, 84).filter((id) => id !== '$card60' && id !== '$card62');
          return [...head, ...rest, '$card60'];
        },
        false,
        9500,
        '$card61',
        ROW_HEIGHT,
        ['$card59', '$card61', '$card63'],
      ],
    ] as const)(
      'places warm Back in its first commit when %s',
      (_, nextIds, indexPending, expectedTop, card, cardTop, visible) => {
        leaveAt(6000);
        expect(memory.get(ROOM_ID)?.anchors.map(({ key }) => key)).toEqual([
          '$card60',
          '$card61',
          '$card62',
        ]);
        render(at(undefined, nextIds(), indexPending));
        if (expectedTop !== undefined) expect(layout.scrollTop).toBe(expectedTop);
        else expect(layout.scrollTop).toBeGreaterThan(0);
        expect(topOf(card)).toBe(cardTop);
        if (visible) expect(inView()).toEqual(visible);
        measure();
        if (expectedTop !== undefined) expect(layout.scrollTop).toBe(expectedTop);
        expect(topOf(card)).toBe(cardTop);
      }
    );

    it('goes Back when all saved cards left, waiting only for cards above the saved screen and counting inset', () => {
      leaveAt(6000);
      const rest = large.filter((id) => !['$card60', '$card61', '$card62'].includes(id));
      const below = Array.from({ length: 72 }, (_, i) => `$below${i}`);
      const first = render(at(undefined, [...rest, ...below]));
      // Unseen cards below the saved screen do not hold Back up.
      expect(layout.scrollTop).toBe(6000);
      expect(inView()).toEqual(['$card63', '$card64', '$card65']);
      expect(document.querySelector('[data-cards-pending]')).not.toBeNull();
      measure();
      expect(document.querySelector('[data-cards-pending]')).toBeNull();
      expect(layout.scrollTop).toBe(6000);
      expect(inView()).toEqual(['$card63', '$card64', '$card65']);
      first.unmount();

      // Unseen cards above move the saved offset: Back waits for them, then places before the tail.
      const above = Array.from({ length: 24 }, (_, i) => `$above${i}`);
      const more = Array.from({ length: 48 }, (_, i) => `$more${i}`);
      memory.set(ROOM_ID, { scrollTop: 6000, anchors: [{ key: '$gone', offset: 0 }] });
      layout.scrollTop = 0;
      const waited = render(at(undefined, [...above, ...rest, ...more]));
      expect(layout.scrollTop).toBe(0);
      tickFrames(2);
      expect(layout.scrollTop).toBe(6000);
      expect(document.querySelector('[data-cards-pending]')).not.toBeNull();
      waited.unmount();

      // Space above the cards (header + filter inset) counts toward the saved screen end.
      inset = 160;
      leaveAt(11560);
      const left = ['$card114', '$card115', '$card116'];
      expect(memory.get(ROOM_ID)?.anchors.map(({ key }) => key)).toEqual(left);
      render(at(undefined, [...large.filter((id) => !left.includes(id)), ...below]));
      expect(layout.scrollTop).toBe(11560);
      expect(inView()).toEqual(['$card117', '$card118', '$card119']);
    });

    it('takes the native end for a link to the last cached card while the homeserver is out of reach', () => {
      memory.clear();
      const last = { eventId: '$card9', entryKey: 'offline' };
      const { unmount } = render(at(last, cards, true));
      measure();
      expect(layout.scrollTop).toBe(0);
      unmount();
      state.unreachable = true;
      render(at({ ...last, entryKey: 'offline-2' }, cards, true));
      expect(layout.scrollTop).toBe(700);
      expect(inView()).toEqual(['$card7', '$card8', '$card9']);
    });

    it.each([
      ['measured', new Map(large.map((id) => [id, {} as ThreadRecord])), false],
      ['still to be measured', new Map<string, ThreadRecord>(), false],
      ['reader scrolled away', new Map(large.map((id) => [id, {} as ThreadRecord])), true],
    ])(
      'handles a cleared filter revealing the addressed card (%s)',
      (_, records, scrolled) => {
        memory.clear();
        const first = render(at(undefined, large, false, records));
        measure();
        first.unmount();
        memory.clear();
        const hidden = { eventId: '$card100', entryKey: `filtered-${records.size}-${scrolled}` };
        const { rerender } = render(at(hidden, large.slice(0, 10), false, records));
        measure();
        if (scrolled) {
          layout.scroll(scroller(), 200);
          rerender(at(hidden, large, false, records));
          measure();
          expect(layout.scrollTop).toBe(200);
          expect(document.querySelector('[data-scroll-anchor="$card100"]')).toBeNull();
          return;
        }
        expect(layout.scrollTop).toBeLessThanOrEqual(1);
        rerender(at(hidden, large, false, records));
        const seen = new Set<number>([layout.scrollTop]);
        for (let frame = 0; frame < 12; frame += 1) {
          tickFrames(1);
          act(() => layout.resize());
          seen.add(layout.scrollTop);
        }
        expect([...seen]).toEqual([1, 9840]);
        expect(topOf('$card100')).toBe(160);
      },
      20_000
    );

    it('keeps visible cards on live order changes and mounts the new top on Back with scrollTop 0', () => {
      memory.clear();
      const { rerender, unmount } = render(at(undefined, large));
      measure();
      rerender(at(undefined, [...large].reverse()));
      expect(layout.scrollTop).toBe(0);
      expect(inView()).toEqual(['$card119', '$card118', '$card117']);

      rerender(at(undefined, large));
      measure();
      layout.scroll(scroller(), 6000);
      rerender(at(undefined, [...Array.from({ length: 48 }, (_, i) => `$above${i}`), ...large]));
      expect(inView()).toEqual(['$card60', '$card61', '$card62']);
      expect(document.querySelectorAll('[data-scroll-anchor]').length).toBeLessThanOrEqual(60);
      unmount();

      // Back to the top mounts the cards now at index 0, though the old top cards moved far down.
      leaveAt(0);
      expect(memory.get(ROOM_ID)?.scrollTop).toBe(0);
      render(at(undefined, [...large.slice(60), ...large.slice(0, 60)]));
      expect(layout.scrollTop).toBe(0);
      expect(document.querySelector('[data-scroll-anchor="$card60"]')).not.toBeNull();
      expect([60, 61, 62].map((row) => topOf(`$card${row}`) || 0)).toEqual([0, 100, 200]);
    });

    it('releases a clamped pending Back restore on touch/scroll without wheel', () => {
      memory.clear();
      memory.set(ROOM_ID, {
        scrollTop: 3800,
        anchors: [
          { key: '$card38', offset: 0 },
          { key: '$card39', offset: 100 },
        ],
      });
      render(at(undefined, large.slice(0, 40), true));
      measure();
      expect(layout.scrollTop).toBe(3700);
      layout.scroll(scroller(), 0);
      expect(document.querySelector('[data-scroll-anchor="$card0"]')).not.toBeNull();
    });

    it('preserves the scroll extent including end padding during card/spacer deletions', () => {
      memory.clear();
      inset = 160;
      endPadding = 24;
      vi.stubGlobal('CSS', { supports: () => true });
      render(at(undefined, large.slice(0, 36)));
      measure();
      const view = scroller();
      const content = view.firstElementChild!;
      const strut = content.querySelector<HTMLElement>(`.${ScrollExtentStrut}`)!;
      const extent = view.scrollHeight;
      const during = new Set<number>();
      const styleChanges = new MutationObserver(() => {});
      styleChanges.observe(content, { attributeFilter: ['style'] });
      const removeChild = content.removeChild.bind(content);
      vi.spyOn(content, 'removeChild').mockImplementation((child) => {
        const removed = removeChild(child);
        during.add(view.scrollHeight);
        return removed;
      });
      layout.scroll(view, extent - VIEW_HEIGHT);
      const mutations = styleChanges.takeRecords();
      styleChanges.disconnect();
      expect(during).toEqual(new Set([extent]));
      expect(mutations).toEqual([]);
      expect(content.querySelector(`.${ScrollExtentStrut}`)).toBe(strut);
      expect(strut.style.height).toBe('');
    });

    it('preserves the scroll extent while a leading spacer is replaced by cards', () => {
      memory.clear();
      const blockSize = 12;
      const ids = large.slice(0, 3 * blockSize);
      render(at(undefined, ids));
      measure();
      const view = scroller();
      const content = view.firstElementChild!;
      const strut = content.querySelector<HTMLElement>(`.${ScrollExtentStrut}`)!;
      const extent = view.scrollHeight;
      layout.scroll(view, extent - VIEW_HEIGHT);
      const spacer = content.querySelector<HTMLElement>('[data-compact-spacer]')!;
      const liveCards = () => [...content.querySelectorAll<HTMLElement>('[data-scroll-anchor]')];
      const before = liveCards();
      expect(before.map((card) => card.dataset.scrollAnchor)).toEqual(ids.slice(blockSize));
      expect(spacer.style.height).toBe(`${blockSize * ROW_HEIGHT}px`);

      const during: { height: number; cards: number }[] = [];
      const styleChanges = new MutationObserver(() => {});
      styleChanges.observe(content, { attributeFilter: ['style'] });
      const removeChild = content.removeChild.bind(content);
      vi.spyOn(content, 'removeChild').mockImplementation((child) => {
        const removed = removeChild(child);
        if (child === spacer) during.push({ height: view.scrollHeight, cards: liveCards().length });
        return removed;
      });
      layout.scroll(view, (blockSize - 1) * ROW_HEIGHT);
      const mutations = styleChanges.takeRecords();
      styleChanges.disconnect();
      const after = liveCards();
      expect(after.map((card) => card.dataset.scrollAnchor)).toEqual(ids);
      expect(before.every((card, i) => card === after[i + blockSize])).toBe(true);
      expect(during).toEqual([{ height: extent, cards: before.length }]);
      expect(mutations).toEqual([]);
      expect(strut.style.height).toBe('');
    });
  });

  it('prepends a live card without writing to the list height', () => {
    memory.clear();
    const { rerender } = render(at());
    layout.scrollTop = 500;
    const content = scroller().firstElementChild!;
    const changes = new MutationObserver(() => {});
    changes.observe(content, { childList: true, attributeFilter: ['style'] });
    changes.observe(content.querySelector(`.${ScrollExtentStrut}`)!, {
      attributeFilter: ['style'],
    });
    rerender(at(undefined, ['$new', ...cards]));
    const records = changes.takeRecords();
    changes.disconnect();
    expect(records).toHaveLength(1);
    expect(records[0]?.addedNodes[0]).toBe(content.querySelector('[data-scroll-anchor="$new"]'));
  });

  it('stays where the reader is for a request of an entry the router replaced', () => {
    memory.clear();
    const { rerender } = render(at({ eventId: '$card1', entryKey: 'pin', pushed: true }));
    layout.scrollTop = 500;
    rerender(at({ eventId: '$card1', entryKey: 'replaced' }));
    expect(layout.scrollTop).toBe(500);
  });

  it('leaves the first restore unconsumed until the saved anchor hydrates', () => {
    memory.clear();
    memory.set(ROOM_ID, { scrollTop: 600, anchors: [{ key: '$card7', offset: 83 }] });
    const { rerender } = render(at(undefined, cards.slice(0, 4), true));
    expect(layout.scrollTop).toBe(0);
    rerender(at(undefined, [cards[1]!, cards[0]!, ...cards.slice(2)]));
    expect(topOf('$card7')).toBe(83);
  });

  it('places cached addresses during a pending index read, without replaying A on POP', () => {
    memory.clear();
    const a = { eventId: '$card6', entryKey: 'A' };
    const { rerender } = render(at(a, cards, true));
    expect(topOf(a.eventId)).toBe(160);
    rerender(at({ eventId: '$card8', entryKey: 'B', pushed: true }, cards, true));
    expect(topOf('$card8')).toBe(160);
    layout.scroll(scroller(), 250);
    rerender(at(a));
    expect(layout.scrollTop).toBe(250);
  });

  it('retires a waiting Back when a newer address arrives, whether in view or deep', () => {
    vi.useFakeTimers();
    try {
      memory.clear();
      memory.set(ROOM_ID, { scrollTop: 600, anchors: [{ key: '$late', offset: 83 }] });
      const first = render(at(undefined, cards, true));
      first.rerender(at({ eventId: '$card1', entryKey: 'in-view', pushed: true }, cards, true));
      expect(layout.scrollTop).toBe(0);
      tickFrames(1);
      first.unmount();
      expect(memory.get(ROOM_ID)?.scrollTop).toBe(0);
      expect(memory.get(ROOM_ID)?.anchors[0]?.key).toBe('$card0');

      memory.clear();
      memory.set(ROOM_ID, { scrollTop: 600, anchors: [{ key: '$late', offset: 83 }] });
      const second = render(at(undefined, cards, true));
      expect(layout.scrollTop).toBe(0);
      const b = { eventId: '$card8', entryKey: 'newer', pushed: true };
      second.rerender(at(b, cards, true));
      expect(topOf('$card8')).toBe(160);
      const top = layout.scrollTop;
      second.rerender(at(b, [...cards, '$late']));
      expect(layout.scrollTop).toBe(top);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the place the list was left at for a card in view', () => {
    const left = { scrollTop: 100, anchors: [{ key: '$card2', offset: 100 }] };
    memory.clear();
    memory.set(ROOM_ID, left);
    const { rerender } = render(at());

    rerender(at({ eventId: '$card2', entryKey: 'pin', pushed: true }));
    expect(layout.scrollTop).toBe(100);
    expect(memory.get(ROOM_ID)).toBe(left);
  });
});
