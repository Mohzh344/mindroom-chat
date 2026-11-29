// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { createClient, Room } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ScreenSize, ScreenSizeProvider } from '../../lib/hooks/useScreenSize';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import type { CompactThreadSection } from '../overview/compactThreadSections';
import { makeSpaceThreadEntry } from './allThreads.test.shared';
import { AllThreadsList, type AllThreadsListProps } from './AllThreadsList';
import type { SpaceRoomItem } from './roomCatalog';

const ME = '@me:example.org';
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
  const roomsById = new Map<string, SpaceRoomItem>([
    [ROOM_A, { room: roomA, name: 'Engineering', accentColor: '#4f8ff7' }],
    [ROOM_B, { room: roomB, name: 'Design', accentColor: '#3ba66b' }],
  ]);

  const baseProps: AllThreadsListProps = {
    entryKeys: entries.map((item) => item.key),
    entryByKey: new Map(entries.map((item) => [item.key, item])),
    foldedSections: [],
    onToggleSectionFold: vi.fn(),
    roomsById,
    showRoomBadge: true,
    snoozeNow: NOW,
    metaVersion: 1,
    showLoading: false,
    scrollMemoryKey: 'all-threads',
    onOpenThread: vi.fn(),
    ...overrides,
  };

  const wrap = (props: AllThreadsListProps) => (
    <ScreenSizeProvider value={ScreenSize.Desktop}>
      <MatrixClientProvider value={mx}>
        <AllThreadsList {...props} />
      </MatrixClientProvider>
    </ScreenSizeProvider>
  );

  const view = render(wrap(baseProps));
  return {
    ...view,
    rerenderProps: (next: Partial<AllThreadsListProps>) =>
      view.rerender(wrap({ ...baseProps, ...next })),
  };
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
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('AllThreadsList', () => {
  it('bands List only when timeBands is enabled and never reorders pinned cards', () => {
    const today = makeEntry(ROOM_B, '$today', 'Today thread', NOW);
    const pinnedWeek = makeEntry(ROOM_A, '$pinned', 'Pinned week thread', NOW - 2 * DAY_MS);
    const older = makeEntry(ROOM_B, '$older', 'Older thread', NOW - 8 * DAY_MS);
    const { container, rerenderProps } = renderList([today, pinnedWeek, older], {
      pinnedByRoom: new Map([[ROOM_A, ['$pinned']]]),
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
      pinnedByRoom: new Map([[ROOM_A, ['$pinned']]]),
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
        pinnedByRoom: new Map([[ROOM_A, ['$pin']]]),
      });

      const expected = columns
        ? ['$pin', 'today', '$today', 'thisWeek', '$week', 'older', '$older']
        : ['needsYou', '$pin', 'today', '$today', 'thisWeek', '$week', 'older', '$older'];
      expect(bandAndCardOrder(container)).toEqual(expected);

      rerenderProps({
        columns,
        sections,
        needsYouActivityTs,
        pinnedByRoom: new Map([[ROOM_A, ['$pin']]]),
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
        countsSettled: true,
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
        countsSettled: true,
        filterScopeKey: 'scope-a',
      });

      expect(
        container.querySelector('[data-workflow-count="needsYou"][data-roll="up"]')
      ).not.toBeNull();
      expect(container.querySelector('[data-workflow-ping="true"]')).not.toBeNull();
    }
  );
});
