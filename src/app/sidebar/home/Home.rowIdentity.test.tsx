import React, { useState } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { Provider, createStore } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { mDirectAtom } from '../../matrix/state/mDirectList';
import { roomToParentsAtom } from '../../matrix/state/roomToParents';
import { Home } from './Home';
import { getHomeRoomPath } from '../../routes/pathUtils';

// A room row keeps state of its own, such as an open Leave prompt. When the list changes under
// it, that state must stay with its room, not with the row's position.

const { passthrough, subRooms, virtualizerKeys } = vi.hoisted(() => ({
  subRooms: { renderRoom: undefined as ((room: unknown) => React.ReactNode) | undefined },
  virtualizerKeys: { keyOf: undefined as ((index: number) => unknown) | undefined },
  passthrough: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => vi.fn(),
}));
vi.mock('focus-trap-react', () => ({ FocusTrap: passthrough }));
vi.mock('../../ui/glass/GlassPrimitives', () => ({ Menu: passthrough }));
vi.mock('../../ui/page/Page', () => ({
  PageNav: passthrough,
  PageNavContent: passthrough,
  PageNavHeader: passthrough,
}));
vi.mock('../../ui/nav/NavItem', () => ({
  NavButton: passthrough,
  NavCategory: passthrough,
  NavEmptyLayout: passthrough,
  NavItem: passthrough,
  NavItemContent: passthrough,
  NavLink: passthrough,
}));
vi.mock('../../ui/nav/NavCategoryHeader', () => ({
  NavCategoryHeader: passthrough,
}));
vi.mock('../../ui/VirtualTile', () => ({ VirtualTile: passthrough }));
vi.mock('../../rooms/join/JoinAddressPrompt', () => ({ JoinAddressPrompt: () => null }));
vi.mock('../room-nav/RoomNavCategoryButton', () => ({ RoomNavCategoryButton: passthrough }));
// The rows under a room read its state, which these rooms do not have; how Home draws them is kept.
vi.mock('../room-nav/SubRoomRows', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../room-nav/SubRoomRows')>()),
  SubRoomRows: ({ renderRoom }: { renderRoom: (room: unknown) => React.ReactNode }) => {
    subRooms.renderRoom = renderRoom;
    return null;
  },
}));
vi.mock('../room-nav/SortableRoomList', () => ({
  SortableRoomGroup: passthrough,
  useRoomSectionDrop: () => ({}),
  SortableRoomList: passthrough,
  // Remembers the room it first showed, as RoomNavItem remembers which prompt is open.
  SortableRoomRow: ({
    room,
    linkPath,
    subRoom,
  }: {
    room: { roomId: string };
    linkPath: string;
    subRoom?: boolean;
  }) => {
    const [firstRoomId] = useState(room.roomId);
    return (
      <div
        data-row-room={room.roomId}
        data-first-room={firstRoomId}
        data-link={linkPath}
        data-sub-room={subRoom}
      />
    );
  },
}));
vi.mock('../../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => ({
    getRoom: (roomId: string) => ({
      roomId,
      name: roomId.slice(1),
      isSpaceRoom: () => false,
      getMyMembership: () => 'join',
      getCanonicalAlias: () => null,
      getLiveTimeline: () => ({ getState: () => ({ getStateEvents: () => undefined }) }),
    }),
    getSafeUserId: () => '@alice:example.org',
    // No room order saved: the list is A to Z.
    getAccountData: () => undefined,
    on: () => undefined,
    off: () => undefined,
    removeListener: () => undefined,
  }),
}));
vi.mock('../../navigation/useSelectedRoom', () => ({ useSelectedRoom: () => undefined }));
vi.mock('../../routes/useHomeSelected', () => ({
  useHomeCreateSelected: () => false,
}));
vi.mock('../../ui/nav/useCategoryHandler', () => ({ useCategoryHandler: () => vi.fn() }));
vi.mock('../../routes/useNavToActivePathMapper', () => ({
  useNavToActivePathMapper: () => undefined,
}));
vi.mock('../../ui/nav/navScrollMemory', () => ({
  makeNavScrollMemoryKey: () => 'home',
  // Every row is on screen.
  useNavVirtualizer: (
    _key: string,
    { count, getItemKey }: { count: number; getItemKey?: (index: number) => unknown }
  ) => {
    virtualizerKeys.keyOf = getItemKey;
    return {
      getTotalSize: () => count * 36,
      getVirtualItems: () =>
        Array.from({ length: count }, (_, index) => ({ index, key: index, start: index * 36 })),
      measureElement: () => undefined,
    };
  },
}));
vi.mock('../../matrix/hooks/useRoomsNotificationPreferences', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../matrix/hooks/useRoomsNotificationPreferences')>()),
  getRoomNotificationMode: () => undefined,
  useRoomsNotificationPreferencesContext: () => ({}),
}));
vi.mock('../../ui/nav/useClosedNavCategories', async () => {
  const { atom } = await import('jotai');
  const closed = atom(
    () => new Set<string>(),
    () => {
      // Categories stay expanded in these tests.
    }
  );
  return { useClosedNavCategoriesAtom: () => closed };
});
vi.mock('../../matrix/state/archivedRooms', async () => {
  const { atom } = await import('jotai');
  return {
    useVisibleRooms: (roomIds: string[]) => roomIds,
    navigationRoomsAtom: atom<string[]>([]),
  };
});
vi.mock('../direct/useDirectRooms', () => ({
  useDirectRooms: () => [],
  useDirectRoomIds: () => [],
}));
vi.mock('./homeAgents', () => ({
  useHomeAgents: () => [],
  startDirectChat: vi.fn(),
  agentNameIn: (_room: unknown, userId: string) => userId,
}));
vi.mock('../../settings/railButtons', () => ({
  useOfferedRailButtons: () => ({ createSpace: true }),
  useRailButtons: () => ({ direct: true }),
}));
vi.mock('../threads/ThreadNavCategory', () => ({
  ThreadNavCategory: () => null,
}));
vi.mock('../threads/RecentlyOpenedNavCategory', () => ({
  RecentlyOpenedNavCategory: () => null,
}));
vi.mock('../../notifications/MarkRoomsReadMenuItem', () => ({
  MarkRoomsReadMenuItem: () => null,
}));

const rows = (renderer: ReactTestRenderer) =>
  renderer.root
    .findAll((node) => typeof node.type === 'string' && 'data-row-room' in node.props)
    .map((node) => ({
      room: node.props['data-row-room'] as string,
      first: node.props['data-first-room'] as string,
      link: node.props['data-link'] as string,
      subRoom: node.props['data-sub-room'] as boolean | undefined,
    }));

const makeStore = (roomIds: string[]) => {
  const store = createStore();
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: roomIds });
  store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set<string>() });
  store.set(roomToParentsAtom, { type: 'INITIALIZE', roomToParents: new Map(), chatRooms: [] });
  return store;
};

describe('Home room rows', () => {
  let renderer: ReactTestRenderer | undefined;

  afterEach(() => {
    subRooms.renderRoom = undefined;
    act(() => renderer?.unmount());
    renderer = undefined;
  });

  it('keep their state with their room when a room joins above them', () => {
    const store = makeStore(['!bees', '!compost']);
    act(() => {
      renderer = create(
        <Provider store={store}>
          <Home />
        </Provider>
      );
    });
    expect(rows(renderer!).map((row) => row.room)).toEqual(['!bees', '!compost']);

    act(() => {
      store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: ['!bees', '!compost', '!apples'] });
    });

    const shown = rows(renderer!);
    expect(shown.map((row) => row.room)).toEqual(['!apples', '!bees', '!compost']);
    shown.forEach((row) => expect(row.first).toBe(row.room));
    shown.forEach((row) => expect(row.link).toBe(getHomeRoomPath(row.room)));
  });

  it('measure rows by room, whose height grows with the sub-rooms under them', () => {
    const store = makeStore(['!bees', '!compost']);
    act(() => {
      renderer = create(
        <Provider store={store}>
          <Home />
        </Provider>
      );
    });

    expect([0, 1].map((index) => virtualizerKeys.keyOf?.(index))).toEqual(['!bees', '!compost']);
  });

  it('frame the hash of the rows under a room, not of the rows on their own', () => {
    const store = makeStore(['!bees']);
    act(() => {
      renderer = create(
        <Provider store={store}>
          <Home />
        </Provider>
      );
    });

    expect(rows(renderer!).map((row) => row.subRoom)).toEqual([undefined]);
    const under = subRooms.renderRoom?.({ roomId: '!bees-hives' });
    expect(React.isValidElement<{ subRoom?: boolean }>(under) && under.props.subRoom).toBe(true);
  });
});
