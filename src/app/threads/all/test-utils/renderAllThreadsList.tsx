import { render } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { MemoryRouter } from 'react-router-dom';
import { vi } from 'vitest';
import { ScreenSize, ScreenSizeProvider } from '../../../lib/hooks/useScreenSize';
import { MatrixClientProvider } from '../../../matrix/hooks/useMatrixClient';
import type { CrossRoomThreadIndexEntry } from '../../cross-room/crossRoomThreadIndex';
import { AllThreadsList, type AllThreadsListProps } from '../AllThreadsList';
import { SPACE_THREADS_TEST_NOW as NOW } from '../allThreads.test.shared';

export const renderAllThreadsList = ({
  mx,
  rooms,
  entries,
  props,
  store = createStore(),
  initialPath,
}: {
  mx: MatrixClient;
  rooms: readonly Room[];
  entries: readonly CrossRoomThreadIndexEntry[];
  props?: Partial<AllThreadsListProps>;
  store?: ReturnType<typeof createStore>;
  initialPath?: string;
}) => {
  const baseProps: AllThreadsListProps = {
    entryKeys: entries.map(({ key }) => key),
    entryByKey: new Map(entries.map((entry) => [entry.key, entry])),
    foldedSections: [],
    onToggleSectionFold: vi.fn(),
    onReorderSections: vi.fn(),
    roomsById: new Map(
      rooms.map((room, i) => [
        room.roomId,
        { room, name: room.name, accentColor: i ? '#3ba66b' : '#4f8ff7' },
      ])
    ),
    showRoomBadge: true,
    snoozeNow: NOW,
    metaVersion: 1,
    showLoading: false,
    isSettled: true,
    scrollMemory: new Map(),
    scrollMemoryKey: '!space:example.org',
    onOpenThread: vi.fn<(roomId: string, threadRootId: string) => void>(),
    ...props,
  };
  const wrap = (listProps: AllThreadsListProps) => {
    const list = <AllThreadsList {...listProps} />;
    return (
      <ScreenSizeProvider value={ScreenSize.Desktop}>
        <MatrixClientProvider value={mx}>
          <Provider store={store}>
            {initialPath ? (
              <MemoryRouter initialEntries={[initialPath]}>{list}</MemoryRouter>
            ) : (
              list
            )}
          </Provider>
        </MatrixClientProvider>
      </ScreenSizeProvider>
    );
  };
  const view = render(wrap(baseProps));
  return {
    ...view,
    store,
    roomsById: baseProps.roomsById,
    onOpenThread: baseProps.onOpenThread,
    shellOf: (roomId: string, rootId: string) =>
      view.container.querySelector<HTMLElement>(
        `[data-room-id="${roomId}"][data-scroll-anchor="${rootId}"]`
      )!,
    rerenderProps: (overrides: Partial<AllThreadsListProps>) =>
      view.rerender(wrap({ ...baseProps, ...overrides })),
  };
};
