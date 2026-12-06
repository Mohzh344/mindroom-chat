// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { createStore } from 'jotai';
import { createClient, EventType, MatrixEvent, Room } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setRoomEventPinned } from '../../event-store/threads/threadPinning';
import {
  effectiveIgnoredThreadsAtom,
  ignoredThreadsAccountAtom,
  pendingIgnoredThreadsAtom,
} from '../../preferences/roamingIgnoredThreads';
import { getCrossRoomThreadIndexKey } from '../cross-room/crossRoomThreadIndex';
import { threadIgnoreUndoAtom } from '../ignore/threadIgnoreUndo';
import { focusCompactCard } from '../overview/compactCardKeys';
import type { CompactThreadSection } from '../overview/compactThreadSections';
import {
  resetPendingThreadTagsForTests,
  setPendingThreadTag,
  settlePendingThreadTags,
} from '../tags/threadTagPending';
import { ALL_THREADS_TEST_USER_ID as ME, makeSpaceThreadEntry } from './allThreads.test.shared';
import type { AllThreadsListProps } from './AllThreadsList';
import { renderAllThreadsList } from './test-utils/renderAllThreadsList';

const ROOM_A = '!eng:example.org';
const ROOM_B = '!des:example.org';
const DAY_MS = 86_400_000;
const NOW = new Date(2026, 10, 29, 13).getTime();

const makeEntry = (
  roomId: string,
  threadRootId: string,
  summaryText: string,
  lastActivityTs: number,
  extra?: Partial<Parameters<typeof makeSpaceThreadEntry>[0]>
) =>
  makeSpaceThreadEntry({
    roomId,
    roomName: roomId === ROOM_A ? 'Engineering' : 'Design',
    threadRootId,
    summaryText,
    lastActivityTs,
    ...extra,
  });

const renderList = (
  entries: readonly ReturnType<typeof makeSpaceThreadEntry>[],
  overrides: Partial<AllThreadsListProps> = {}
) => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
  const roomA = new Room(ROOM_A, mx, ME, { timelineSupport: true });
  const roomB = new Room(ROOM_B, mx, ME, { timelineSupport: true });
  mx.store.storeRoom(roomA);
  mx.store.storeRoom(roomB);
  roomA.name = 'Engineering';
  roomB.name = 'Design';
  const store = createStore();
  store.set(ignoredThreadsAccountAtom, { userId: ME, rooms: {} });
  store.set(pendingIgnoredThreadsAtom, { userId: ME, deviceId: 'workshop', edits: {} });
  const view = renderAllThreadsList({
    mx,
    rooms: [roomA, roomB],
    entries,
    store,
    props: { snoozeNow: NOW, scrollMemoryKey: 'all-threads', ...overrides },
  });
  return { ...view, mx };
};

const bandAndCardOrder = (container: HTMLElement) =>
  Array.from(
    container.querySelectorAll<HTMLElement>(
      '[data-time-band], [data-compact-section], [data-scroll-anchor]'
    ),
    (node) => node.dataset.timeBand ?? node.dataset.compactSection ?? node.dataset.scrollAnchor
  );

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
});

afterEach(() => {
  cleanup();
  resetPendingThreadTagsForTests();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('AllThreadsList', () => {
  it('shows the filtered Needs you hint but gives a truly empty list to the notice', () => {
    const done = makeEntry(ROOM_A, '$done', 'Done thread', NOW, { isResolved: true });
    const { container, rerenderProps } = renderList([done], {
      sections: [
        { id: 'needsYou', rootIds: [] },
        { id: 'done', rootIds: [done.key] },
      ],
      emptyNeedsYouFiltered: true,
    });
    expect(container.querySelector('[data-compact-section-empty="needsYou"]')?.textContent).toBe(
      'No matching threads'
    );
    fireEvent.pointerEnter(screen.getByText('Done thread'));
    rerenderProps({ entryKeys: [], sections: [], emptyKey: 'no-matching' });
    expect(container.querySelector('[data-space-threads-empty="no-matching"]')).not.toBeNull();
    expect(container.querySelector('[data-compact-section]')).toBeNull();
  });

  it('ignores in a read-only room, focuses the next card, and lets Show restore the thread', () => {
    const first = makeEntry(ROOM_A, '$herbs', 'Potting herbs', NOW - 1000);
    const second = makeEntry(ROOM_B, '$seedlings', 'Watering seedlings', NOW);
    const { store, rerenderProps } = renderList([first, second]);
    const ignore = screen.getAllByRole('button', { name: 'Not for me' })[0]!;
    expect(ignore.getAttribute('data-compact-thread-ignore')).toBe('true');
    act(() => ignore.focus());
    fireEvent.click(ignore);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /Watering seedlings/ }));
    expect(store.get(effectiveIgnoredThreadsAtom)[ROOM_A]?.[first.threadRootId]).toEqual({
      ignored_at: NOW,
      watermark_ts: first.lastActivityTs,
    });
    expect(store.get(threadIgnoreUndoAtom)).toEqual({
      roomId: ROOM_A,
      threadRootId: first.threadRootId,
    });

    const ignored = {
      ...first,
      threadRecord: {
        ...first.threadRecord,
        status: { ...first.threadRecord.status, isIgnored: true },
      },
    };
    rerenderProps({
      ignoredFilter: 'any',
      entryByKey: new Map([
        [first.key, ignored],
        [second.key, second],
      ]),
    });
    const card = screen.getByRole('button', { name: /Potting herbs.*Ignored$/ });
    expect(card.getAttribute('data-thread-ignored')).toBe('true');
    expect(card.querySelector('[data-compact-card-ignored-badge="true"]')?.textContent).toBe(
      'Ignored'
    );
    const show = screen.getByRole('button', { name: 'Stop ignoring' });
    act(() => show.focus());
    fireEvent.click(show);
    expect(document.activeElement).toBe(show);
    expect(store.get(effectiveIgnoredThreadsAtom)[ROOM_A]).toBeUndefined();
  });

  it('does not offer Undo when the ignore account is unbound', () => {
    const thread = makeEntry(ROOM_A, '$herbs', 'Potting herbs', NOW);
    const { store } = renderList([thread]);
    act(() => store.set(ignoredThreadsAccountAtom, undefined));
    fireEvent.click(screen.getByRole('button', { name: 'Not for me' }));
    expect(store.get(effectiveIgnoredThreadsAtom)[ROOM_A]).toBeUndefined();
    expect(store.get(threadIgnoreUndoAtom)).toBeUndefined();
  });

  it('holds activity order while hovering or pressing, but not on keyboard focus', () => {
    const first = makeEntry(ROOM_A, '$a', 'First card', NOW);
    const second = makeEntry(ROOM_B, '$b', 'Second card', NOW - 1000);
    const { container, rerenderProps, shellOf } = renderList([first, second]);
    const a = shellOf(ROOM_A, '$a').querySelector<HTMLButtonElement>('[data-thread-root-id]')!;
    const order = () => bandAndCardOrder(container);

    fireEvent.pointerEnter(a, { pointerType: 'mouse' });
    rerenderProps({ entryKeys: [second.key, first.key] });
    expect(order()).toEqual(['$a', '$b']);
    fireEvent.pointerLeave(a, { pointerType: 'mouse' });
    expect(order()).toEqual(['$b', '$a']);

    fireEvent.pointerDown(a, { isPrimary: true, pointerType: 'mouse' });
    rerenderProps({ entryKeys: [first.key, second.key] });
    expect(order()).toEqual(['$b', '$a']);
    fireEvent.pointerUp(a, { pointerType: 'mouse' });
    fireEvent.click(a);
    expect(order()).toEqual(['$b', '$a']);
    fireEvent.pointerLeave(a, { pointerType: 'mouse' });
    expect(order()).toEqual(['$a', '$b']);

    const b = shellOf(ROOM_B, '$b').querySelector<HTMLButtonElement>('[data-thread-root-id]')!;
    act(() => void focusCompactCard(b));
    rerenderProps({ entryKeys: [second.key, first.key] });
    expect(order()).toEqual(['$b', '$a']);
    expect(document.activeElement).toBe(b);
  });

  it('keeps a room-qualified tag bypass until the coalesced section move commits', () => {
    const a = makeEntry(ROOM_A, '$shared', 'First card', NOW);
    const b = makeEntry(ROOM_B, '$shared', 'Second card', NOW - 1000);
    const c = makeEntry(ROOM_A, '$other', 'Untouched card', NOW - 2000);
    const { container, rerenderProps, shellOf } = renderList([a, b, c], {
      sections: [{ id: 'needsYou', rootIds: [a.key, b.key, c.key] }],
    });
    const cards = () => [...container.querySelectorAll('[data-scroll-anchor]')];
    const pointer = { pointerType: 'mouse' };
    const hover = () => fireEvent.pointerMove(shellOf(ROOM_A, '$shared'), pointer);
    const leave = () => fireEvent.pointerLeave(shellOf(ROOM_A, '$shared'), pointer);
    hover();
    const resolved = { set_by: ME, set_at: new Date(NOW).toISOString() };
    act(() => setPendingThreadTag(ROOM_B, '$shared', 'resolved', resolved));
    // The pending tag renders before the cross-room index publishes the new sections.
    expect(cards()).toEqual([
      shellOf(ROOM_A, '$shared'),
      shellOf(ROOM_B, '$shared'),
      shellOf(ROOM_A, '$other'),
    ]);
    rerenderProps({
      sections: [
        { id: 'needsYou', rootIds: [c.key, a.key] },
        { id: 'done', rootIds: [b.key] },
      ],
    });
    expect(bandAndCardOrder(container)).toEqual(['needsYou', '$shared', '$other', 'done', '$shared']);
    expect(cards()).toEqual([
      shellOf(ROOM_A, '$shared'),
      shellOf(ROOM_A, '$other'),
      shellOf(ROOM_B, '$shared'),
    ]);

    leave();
    const afterRelease = ['needsYou', '$other', '$shared', 'done', '$shared'];
    expect(bandAndCardOrder(container)).toEqual(afterRelease);
    hover();
    act(() => settlePendingThreadTags(ROOM_B, '$shared', { tags: { resolved } }));
    // Another client reopens the same thread while a background reply raises A.
    rerenderProps({ sections: [{ id: 'needsYou', rootIds: [a.key, b.key, c.key] }] });
    expect(bandAndCardOrder(container)).toEqual(afterRelease);
    leave();
    expect(cards()).toEqual([
      shellOf(ROOM_A, '$shared'),
      shellOf(ROOM_B, '$shared'),
      shellOf(ROOM_A, '$other'),
    ]);
  });

  it('moves a locally resolved card through Needs you to Done during the same hover', () => {
    const job = makeEntry(ROOM_A, '$job', 'Working card', NOW, { isStreaming: true });
    const other = makeEntry(ROOM_B, '$other', 'Other card', NOW - 1000);
    const { container, rerenderProps, shellOf } = renderList([job, other], {
      sections: [
        { id: 'needsYou', rootIds: [other.key] },
        { id: 'working', rootIds: [job.key] },
      ],
    });
    const order = () => bandAndCardOrder(container);
    fireEvent.pointerMove(shellOf(ROOM_B, '$other'), { pointerType: 'mouse' });
    rerenderProps({ sections: [{ id: 'needsYou', rootIds: [job.key, other.key] }] });
    expect(order()).toEqual(['needsYou', '$other', 'working', '$job']);

    // Resolve renders against the last published sections before the index coalesces Done.
    const resolved = { set_by: ME, set_at: new Date(NOW).toISOString() };
    act(() => setPendingThreadTag(ROOM_A, job.threadRootId, 'resolved', resolved));
    expect(order()).toEqual(['needsYou', '$job', '$other', 'working']);
    rerenderProps({
      sections: [
        { id: 'needsYou', rootIds: [other.key] },
        { id: 'done', rootIds: [job.key] },
      ],
    });
    expect(container.querySelector('[data-order-held]')).not.toBeNull();
    expect(order()).toEqual(['needsYou', '$other', 'working', 'done', '$job']);
  });

  it('keeps a local pin section bypass until the coalesced move out of Done', async () => {
    const done = makeEntry(ROOM_A, '$done', 'Done card', NOW, { isResolved: true });
    const other = makeEntry(ROOM_B, '$other', 'Other card', NOW);
    const sections: CompactThreadSection[] = [
      { id: 'needsYou', rootIds: [other.key] },
      { id: 'done', rootIds: [done.key] },
    ];
    const { container, mx, roomsById, rerenderProps, shellOf } = renderList([done, other], {
      sections,
    });
    const room = roomsById.get(ROOM_A)!.room;
    room.currentState.setStateEvents([
      new MatrixEvent({
        type: EventType.RoomCreate,
        event_id: '$create',
        room_id: ROOM_A,
        state_key: '',
        sender: ME,
        content: { room_version: '11', creator: ME },
      }),
    ]);
    vi.spyOn(mx, 'getStateEvent').mockResolvedValue({ pinned: [] });
    vi.spyOn(mx, 'sendStateEvent').mockResolvedValue({ event_id: '$pins' });
    const pointer = { pointerType: 'mouse' };
    const hover = () => fireEvent.pointerMove(shellOf(ROOM_B, '$other'), pointer);
    const leave = () => fireEvent.pointerLeave(shellOf(ROOM_B, '$other'), pointer);
    hover();
    let pin!: Promise<void>;
    act(() => {
      pin = setRoomEventPinned(mx, room, done.threadRootId, true);
    });

    rerenderProps({ pinnedKeys: [done.key] });
    const before = ['needsYou', '$other', 'done', '$done'];
    expect(bandAndCardOrder(container)).toEqual(before);
    rerenderProps({
      pinnedKeys: [done.key],
      sections: [{ id: 'needsYou', rootIds: [done.key, other.key] }],
    });
    const after = ['needsYou', '$done', '$other', 'done'];
    expect(bandAndCardOrder(container)).toEqual(after);

    // Finishing the same pin write must not rearm the bypass for a background unpin.
    leave();
    hover();
    await act(async () => pin);
    rerenderProps({ pinnedKeys: [], sections });
    expect(bandAndCardOrder(container)).toEqual(['needsYou', '$done', '$other']);
    leave();
    expect(bandAndCardOrder(container)).toEqual(before);
  });

  it.each([false, true])('uses distinct keys for shared roots (columns: %s)', (columns) => {
    const first = makeEntry(ROOM_A, '$shared', 'First card', NOW);
    const second = makeEntry(ROOM_B, '$shared', 'Second card', NOW - 1000);
    const { shellOf } = renderList([first, second], {
      columns,
      sections: [{ id: 'needsYou', rootIds: [first.key, second.key] }],
    });
    const shells = [shellOf(ROOM_A, '$shared'), shellOf(ROOM_B, '$shared')];
    expect(
      shells.map((shell) =>
        shell.querySelector('[data-motion-row]')?.getAttribute('data-motion-row')
      )
    ).toEqual([first.key, second.key]);
    const [a, b] = shells.map((shell) =>
      shell.querySelector<HTMLButtonElement>('[data-thread-root-id]')!
    );
    act(() => b!.focus());
    fireEvent.keyDown(b!, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(a);
  });

  it('bands List only when timeBands is enabled and never reorders pinned cards', () => {
    const today = makeEntry(ROOM_B, '$today', 'Today thread', NOW);
    const pinnedWeek = makeEntry(ROOM_A, '$pinned', 'Pinned week thread', NOW - 2 * DAY_MS);
    const older = makeEntry(ROOM_B, '$older', 'Older thread', NOW - 8 * DAY_MS);
    const { container, rerenderProps } = renderList([today, pinnedWeek, older], {
      pinnedKeys: [getCrossRoomThreadIndexKey(ROOM_A, '$pinned')],
      timeBands: true,
    });

    expect(bandAndCardOrder(container)).toEqual([
      'today',
      '$today',
      'thisWeek',
      '$pinned',
      'older',
      '$older',
    ]);
    expect(container.querySelector('[data-pinned-threads]')).toBeNull();

    rerenderProps({
      pinnedKeys: [getCrossRoomThreadIndexKey(ROOM_A, '$pinned')],
      timeBands: false,
    });
    expect(bandAndCardOrder(container)).toEqual(['$today', '$pinned', '$older']);
  });

  it.each([false, true])(
    'bands Needs you after leading pins in Group and Columns (columns: %s)',
    (columns) => {
      const pinned = makeEntry(ROOM_A, '$pin', 'Pinned card', NOW - 10 * DAY_MS);
      const today = makeEntry(ROOM_B, '$today', 'Today card', NOW);
      const week = makeEntry(ROOM_A, '$week', 'Week card', NOW - 2 * DAY_MS);
      const older = makeEntry(ROOM_B, '$older', 'Older card', NOW - 8 * DAY_MS);
      const entries = [pinned, today, week, older];
      const sections: CompactThreadSection[] = [
        { id: 'needsYou', rootIds: entries.map((item) => item.key) },
      ];
      const needsYouActivityTs = new Map(entries.map((item) => [item.key, item.lastActivityTs]));

      const { container, rerenderProps } = renderList(entries, {
        columns,
        sections,
        needsYouActivityTs,
        pinnedKeys: [getCrossRoomThreadIndexKey(ROOM_A, '$pin')],
      });

      const expected = columns
        ? ['$pin', 'today', '$today', 'thisWeek', '$week', 'older', '$older']
        : ['needsYou', '$pin', 'today', '$today', 'thisWeek', '$week', 'older', '$older'];
      expect(bandAndCardOrder(container)).toEqual(expected);

      rerenderProps({
        columns,
        sections,
        needsYouActivityTs,
        pinnedKeys: [getCrossRoomThreadIndexKey(ROOM_A, '$pin')],
        foldedSections: ['needsYou'],
      });
      expect(container.querySelectorAll('[data-time-band]')).toHaveLength(0);
    }
  );

  it.each([false, true])(
    'forces Done open without a toggle button when expandDone is true (columns: %s)',
    (columns) => {
      const done = makeEntry(ROOM_A, '$done', 'Done thread', NOW, { isResolved: true });
      const sections: CompactThreadSection[] = [{ id: 'done', rootIds: [done.key] }];
      const foldedSections = ['done'] as const;
      const { container, rerenderProps } = renderList([done], {
        columns,
        sections,
        foldedSections,
      });

      expect(screen.queryByText('Done thread')).toBeNull();

      rerenderProps({ columns, sections, foldedSections, expandDone: true });
      expect(screen.getByText('Done thread')).toBeTruthy();
      expect(
        container.querySelector(
          '[data-compact-section="done"] button, button[data-compact-column-header="done"]'
        )
      ).toBeNull();

      rerenderProps({ columns, sections, foldedSections, expandDone: false });
      expect(screen.queryByText('Done thread')).toBeNull();
    }
  );

  it.each([false, true])(
    'animates workflow bucket counts in headers and columns once settled (columns: %s)',
    (columns) => {
      const first = makeEntry(ROOM_A, '$first', 'First card', NOW);
      const second = makeEntry(ROOM_B, '$second', 'Second card', NOW - 1000);
      const { container, rerenderProps } = renderList([first], {
        columns,
        sections: [{ id: 'needsYou', rootIds: [first.key] }],
        isSettled: true,
        filterScopeKey: 'scope-a',
      });

      expect(container.querySelector('[data-workflow-count="needsYou"]')).not.toBeNull();
      expect(container.querySelector('[data-workflow-ping]')).toBeNull();

      rerenderProps({
        columns,
        entryKeys: [first.key, second.key],
        entryByKey: new Map([
          [first.key, first],
          [second.key, second],
        ]),
        sections: [{ id: 'needsYou', rootIds: [first.key, second.key] }],
        isSettled: true,
        needsYouActivityTs: new Map([
          [first.key, first.lastActivityTs],
          [second.key, second.lastActivityTs],
        ]),
        filterScopeKey: 'scope-a',
      });

      expect(
        container.querySelector('[data-workflow-count="needsYou"][data-roll="up"]')
      ).not.toBeNull();
      expect(container.querySelector('[data-workflow-ping="true"]')).not.toBeNull();
    }
  );
});
