// @vitest-environment jsdom
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ClientEvent,
  EventType,
  KnownMembership,
  MatrixEvent,
  MemoryStore,
  Room,
  createClient,
  type MatrixClient,
} from 'matrix-js-sdk';
import { matchesEnum } from '../../lib/matchesEnum';
import { bindSidebarFolds } from '../../matrix/hooks/useBindSidebarFolds';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { mDirectAtom } from '../../matrix/state/mDirectList';
import { roomToParentsAtom } from '../../matrix/state/roomToParents';
import { useHomeRooms } from '../../matrix/state/useHomeRooms';
import { AccountDataEvent } from '../../matrix/types/accountData';
import { StateEvent, type RoomToParents } from '../../matrix/types/room';
import { makeClosedNavCategoriesAtom, makeNavCategoryId } from '../../ui/nav/closedNavCategories';
import { ClosedNavCategoriesProvider } from '../../ui/nav/useClosedNavCategories';
import { HOME_ROOM_LIST } from '../room-nav/roomOrder';
import { useHomeRoomSections } from './useHomeRoomSections';

const ME = '@alice:example.org';

type FixtureRoom = {
  name: string;
  space?: boolean;
  readOnly?: boolean;
  createdAt?: number;
  lastMessageTs?: number;
  membership?: KnownMembership;
};

let eventSeq = 0;

const makeRealClient = (rooms: Record<string, FixtureRoom>) => {
  const client = createClient({
    baseUrl: 'https://example.org',
    userId: ME,
    deviceId: 'A',
    store: new MemoryStore(),
  });

  Object.entries(rooms).forEach(([roomId, spec], index) => {
    const room = new Room(roomId, client, ME);
    room.updateMyMembership(spec.membership ?? KnownMembership.Join);
    const stateEvents = [
      new MatrixEvent({
        type: EventType.RoomCreate,
        state_key: '',
        sender: ME,
        room_id: roomId,
        event_id: `$create_${++eventSeq}`,
        origin_server_ts: spec.createdAt ?? (index + 1) * 1000,
        content: spec.space ? { type: 'm.space' } : {},
      }),
      new MatrixEvent({
        type: EventType.RoomName,
        state_key: '',
        sender: ME,
        room_id: roomId,
        event_id: `$name_${++eventSeq}`,
        origin_server_ts: (index + 1) * 1000 + 1,
        content: { name: spec.name },
      }),
      new MatrixEvent({
        type: StateEvent.RoomPowerLevels,
        state_key: '',
        sender: ME,
        room_id: roomId,
        event_id: `$pl_${++eventSeq}`,
        origin_server_ts: (index + 1) * 1000 + 2,
        content: { users: { [ME]: spec.readOnly ? 0 : 100 }, state_default: 50 },
      }),
    ];
    room.currentState.setStateEvents(stateEvents);
    room
      .getLiveTimeline()
      .getState('f' as never)
      ?.setStateEvents(stateEvents);
    room.recalculate();
    if (spec.lastMessageTs !== undefined) {
      void room.addLiveEvents(
        [
          new MatrixEvent({
            type: EventType.RoomMessage,
            sender: ME,
            room_id: roomId,
            event_id: `$msg_${++eventSeq}`,
            origin_server_ts: spec.lastMessageTs,
            content: { msgtype: 'm.text', body: 'hello' },
          }),
        ],
        { addToState: false }
      );
    }
    client.store.storeRoom(room);
  });

  const setAccountData = vi.fn(async (type: string, content: Record<string, unknown>) => {
    const event = new MatrixEvent({ type, content });
    client.store.storeAccountDataEvents([event]);
    client.emit(ClientEvent.AccountData, event, undefined);
    return {};
  });
  client.setAccountData = setAccountData as unknown as MatrixClient['setAccountData'];
  return { client, setAccountData };
};

const makeStore = (
  joinedRooms: string[],
  parentsByRoom: Record<string, string[]>,
  directRooms: string[] = [],
  chatRooms: string[] = []
) => {
  const store = createStore();
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: joinedRooms });
  store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set(directRooms) });
  const roomToParents: RoomToParents = new Map(
    Object.entries(parentsByRoom).map(([id, parents]) => [id, new Set(parents)])
  );
  store.set(roomToParentsAtom, { type: 'INITIALIZE', roomToParents, chatRooms });
  return store;
};

describe('useHomeRoomSections', () => {
  let renderer: ReactTestRenderer | undefined;
  let stopFolds: (() => void) | undefined;

  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    stopFolds?.();
    stopFolds = undefined;
    localStorage.clear();
  });

  const mount = (
    client: MatrixClient,
    store: ReturnType<typeof createStore>,
    closedAtom = makeClosedNavCategoriesAtom(ME),
    selectedRoomId?: string
  ) => {
    stopFolds?.();
    stopFolds = bindSidebarFolds(client, store);
    const state = {} as {
      sections: ReturnType<typeof useHomeRoomSections>;
      homeRooms: string[];
    };
    const Probe = () => {
      state.sections = useHomeRoomSections(selectedRoomId);
      state.homeRooms = useHomeRooms();
      return null;
    };
    act(() => {
      renderer = create(
        <Provider store={store}>
          <MatrixClientProvider value={client}>
            <ClosedNavCategoriesProvider value={closedAtom}>
              <Probe />
            </ClosedNavCategoriesProvider>
          </MatrixClientProvider>
        </Provider>
      );
    });
    return { state, closedAtom };
  };

  it('default-collapses mixed Home spaces, nests sectionTree, reorders live with io.mindroom.spaces, and persists toggle across reload', async () => {
    const { client, setAccountData } = makeRealClient({
      '!notes': { name: 'Personal Notes', createdAt: 100 },
      '!work': { name: 'Work', space: true, createdAt: 200 },
      '!planning': { name: 'Weekly Planning', createdAt: 300 },
      '!design': { name: 'Design Team', space: true, createdAt: 400 },
      '!sketches': { name: 'Sketches', createdAt: 500 },
      '!garden': { name: 'Garden Club', space: true, createdAt: 600 },
      '!plants': { name: 'Plant Care', createdAt: 700 },
      '!dm': { name: 'Direct Chat', createdAt: 800 },
    });
    const parents = {
      '!design': ['!work'],
      '!planning': ['!work'],
      '!sketches': ['!design'],
      '!plants': ['!garden'],
    };
    const joined = [
      '!notes',
      '!work',
      '!planning',
      '!design',
      '!sketches',
      '!garden',
      '!plants',
      '!dm',
    ];
    const store = makeStore(joined, parents, ['!dm']);

    const { state } = mount(client, store);

    // Mixed Home starts all spaces collapsed on first visit, with Design Team nested under Work.
    expect(state.sections.unspaced).toEqual(['!notes']);
    expect(state.sections.sectionTree.map((node) => node.section.spaceId)).toEqual([
      '!work',
      '!garden',
    ]);
    expect(state.sections.sectionTree[0]?.children.map((node) => node.section.spaceId)).toEqual([
      '!design',
    ]);
    expect(state.sections.sectionTree[0]?.subtreeShownRoomIds).toEqual(['!planning', '!sketches']);
    expect(state.sections.sections.map((section) => [section.spaceId, section.closed])).toEqual([
      ['!work', true],
      ['!design', true],
      ['!garden', true],
    ]);
    expect(state.sections.shortcutRoomIds).toEqual(['!notes']);
    // useHomeRooms stays unspaced-only; allVisibleHomeRooms includes space rooms (no DMs/spaces).
    expect(state.homeRooms).toEqual(['!notes']);
    expect(state.sections.allVisibleHomeRooms).toEqual([
      '!notes',
      '!plants',
      '!sketches',
      '!planning',
    ]);

    // Live rail reorder via io.mindroom.spaces moves Garden Club ahead of Work (and Design Team stays nested under Work).
    await act(async () => {
      await setAccountData(AccountDataEvent.MindroomSpaces, { sidebar: ['!garden', '!work'] });
    });
    expect(state.sections.sectionTree.map((node) => node.section.spaceId)).toEqual([
      '!garden',
      '!work',
    ]);
    expect(state.sections.sectionTree[1]?.children.map((node) => node.section.spaceId)).toEqual([
      '!design',
    ]);

    // Expand Work under its Home category ID (home|space|!work) and verify persistence across reload.
    const workCategoryId = makeNavCategoryId('home', 'space', '!work');
    act(() => {
      state.sections.onCategoryClick({
        currentTarget: { getAttribute: () => workCategoryId },
      } as unknown as React.MouseEvent<HTMLElement>);
    });
    expect(state.sections.sections.find((s) => s.spaceId === '!work')?.closed).toBe(false);
    expect(state.sections.sections.find((s) => s.spaceId === '!work')?.listedRoomIds).toEqual([
      '!planning',
    ]);
    expect(state.sections.sections.find((s) => s.spaceId === '!design')?.closed).toBe(true);
    expect(state.sections.shortcutRoomIds).toEqual(['!notes', '!planning']);

    // Unmount and remount with a fresh store + fresh closedCategoriesAtom (simulating reload).
    act(() => renderer?.unmount());
    renderer = undefined;
    const reloadedStore = makeStore(joined, parents, ['!dm']);
    const reloaded = mount(client, reloadedStore, makeClosedNavCategoriesAtom(ME));
    expect(reloaded.state.sections.sections.find((s) => s.spaceId === '!work')?.closed).toBe(false);
    expect(reloaded.state.sections.sections.find((s) => s.spaceId === '!design')?.closed).toBe(
      true
    );
    expect(reloaded.state.sections.sections.find((s) => s.spaceId === '!garden')?.closed).toBe(
      true
    );
    // Space sidebar's own category key (!work|room) remains untouched.
    expect(reloaded.closedAtom).toBeDefined();
    expect(reloadedStore.get(reloaded.closedAtom).has(makeNavCategoryId('!work', 'room'))).toBe(
      false
    );
  });

  it('moves rooms into, between, and out of spaces and appends in manual order', async () => {
    const rooms = {
      '!work': { name: 'Work', space: true },
      '!garden': { name: 'Garden', space: true },
      '!loose': { name: 'Notes' },
      '!out': { name: 'Out' },
      '!across': { name: 'Across' },
    };
    const { client, setAccountData } = makeRealClient(rooms);
    const send = vi.spyOn(client, 'sendStateEvent').mockResolvedValue({ event_id: '$write' });
    const store = makeStore(Object.keys(rooms), { '!out': ['!work'], '!across': ['!work'] });
    const { state } = mount(client, store);
    act(() => state.sections.roomOrder.setMode('manual'));

    await act(() => state.sections.onMoveRoom(HOME_ROOM_LIST, '!garden', '!loose'));
    await act(() => state.sections.onMoveRoom('!work', '!garden', '!across'));
    await act(() => state.sections.onMoveRoom('!work', HOME_ROOM_LIST, '!out'));

    const linked = expect.objectContaining({ via: expect.any(Array) });
    expect(send.mock.calls.filter(([, type]) => matchesEnum(type, StateEvent.SpaceChild))).toEqual([
      ['!garden', StateEvent.SpaceChild, linked, '!loose'],
      ['!garden', StateEvent.SpaceChild, linked, '!across'],
      ['!work', StateEvent.SpaceChild, {}, '!across'],
      ['!work', StateEvent.SpaceChild, {}, '!out'],
    ]);
    expect(setAccountData).toHaveBeenLastCalledWith(
      AccountDataEvent.MindroomRoomOrder,
      expect.objectContaining({ lists: { [HOME_ROOM_LIST]: ['!loose', '!out'] } })
    );
  });

  it('blocks read-only spaces and removing a link that would not return the room to Rooms', () => {
    const rooms = {
      '!work': { name: 'Work', space: true },
      '!readOnly': { name: 'Read-only', space: true, readOnly: true },
      '!loose': { name: 'Notes' },
      '!shared': { name: 'Shared' },
      '!out': { name: 'Out' },
      '!parent': { name: 'Parent room' },
      '!grandparent': { name: 'Grandparent room' },
      '!guest': { name: 'Guest room' },
    };
    const { client } = makeRealClient(rooms);
    const store = makeStore(
      Object.keys(rooms),
      {
        '!guest': ['!readOnly'],
        '!shared': ['!work', '!readOnly'],
        '!out': ['!work', '!parent'],
        '!parent': ['!grandparent'],
        '!grandparent': ['!out', '!work'],
      },
      [],
      ['!out', '!parent', '!grandparent']
    );
    const { state } = mount(client, store);
    const { canMoveRoom } = state.sections;

    expect(canMoveRoom(HOME_ROOM_LIST, '!readOnly', '!loose')).toBe(false);
    expect(canMoveRoom('!readOnly', HOME_ROOM_LIST, '!guest')).toBe(false);
    expect(canMoveRoom('!work', HOME_ROOM_LIST, '!shared')).toBe(false);
    // Reaching the source again via chat rooms still counts, even in a cyclic graph.
    expect(canMoveRoom('!work', HOME_ROOM_LIST, '!out')).toBe(false);
  });

  it('supports per-space sort modes, sub-space inheritance, showTimes, and atomic manual snapshot', () => {
    const { client, setAccountData } = makeRealClient({
      '!work': { name: 'Work', space: true, createdAt: 100 },
      '!alpha': { name: 'Alpha', lastMessageTs: 1000 },
      '!zebra': { name: 'Zebra', lastMessageTs: 5000 },
      '!design': { name: 'Design Team', space: true, createdAt: 200 },
      '!beta': { name: 'Beta', lastMessageTs: 2000 },
      '!yankee': { name: 'Yankee', lastMessageTs: 6000 },
    });
    const store = makeStore(['!work', '!alpha', '!zebra', '!design', '!beta', '!yankee'], {
      '!alpha': ['!work'],
      '!zebra': ['!work'],
      '!design': ['!work'],
      '!beta': ['!design'],
      '!yankee': ['!design'],
    });

    const { state } = mount(client, store);
    const sectionOf = (spaceId: string) =>
      state.sections.sections.find((section) => section.spaceId === spaceId)!;

    // Single-space all-spaced Home (0 unspaced rooms, 1 top-level space) opens expanded by default.
    expect(state.sections.sectionTree.map((node) => node.section.spaceId)).toEqual(['!work']);
    expect(sectionOf('!work').closed).toBe(false);
    expect(sectionOf('!design').closed).toBe(false);
    expect(state.sections.shortcutRoomIds).toEqual(['!alpha', '!zebra', '!beta', '!yankee']);

    // Top-level space has no sort.inherit; sub-space inherits from Work.
    expect(sectionOf('!work').sort?.inherit).toBeUndefined();
    expect(sectionOf('!design').sort?.inherit?.mode).toBe('name');
    expect(sectionOf('!design').sort?.inherit?.overridden).toBe(false);
    expect(sectionOf('!work').orderedTop).toEqual(['!alpha', '!zebra']);
    expect(sectionOf('!design').orderedTop).toEqual(['!beta', '!yankee']);

    // Switch Work to Recent activity + showTimes: both Work and inheriting Design Team reorder and showTimes.
    act(() => sectionOf('!work').sort?.onModeChange('recent'));
    act(() => sectionOf('!work').sort?.onShowTimesChange(true));
    expect(sectionOf('!work').mode).toBe('recent');
    expect(sectionOf('!work').showTimes).toBe(true);
    expect(sectionOf('!work').orderedTop).toEqual(['!zebra', '!alpha']);
    expect(sectionOf('!design').mode).toBe('recent');
    expect(sectionOf('!design').showTimes).toBe(true);
    expect(sectionOf('!design').orderedTop).toEqual(['!yankee', '!beta']);
    expect(sectionOf('!design').sort?.inherit?.mode).toBe('recent');

    // Switching Work to manual snapshots both Work and inheriting Design Team atomically.
    setAccountData.mockClear();
    act(() => sectionOf('!work').sort?.onModeChange('manual'));
    expect(setAccountData).toHaveBeenCalledTimes(1);
    expect(sectionOf('!work').mode).toBe('manual');
    expect(sectionOf('!work').orderedTop).toEqual(['!zebra', '!alpha']);
    expect(sectionOf('!design').mode).toBe('manual');
    expect(sectionOf('!design').sort?.inherit?.overridden).toBe(false);
    expect(sectionOf('!design').orderedTop).toEqual(['!yankee', '!beta']);

    // Overriding Design Team to A to Z applies only to Design Team, and resetting restores inheritance.
    act(() => sectionOf('!design').sort?.onModeChange('name'));
    expect(sectionOf('!design').sort?.inherit?.overridden).toBe(true);
    expect(sectionOf('!design').orderedTop).toEqual(['!beta', '!yankee']);
    expect(sectionOf('!work').orderedTop).toEqual(['!zebra', '!alpha']);

    act(() => sectionOf('!design').sort?.inherit?.onReset());
    expect(sectionOf('!design').sort?.inherit?.overridden).toBe(false);
    expect(sectionOf('!design').orderedTop).toEqual(['!yankee', '!beta']);
  });

  it('inherits sort mode only from the displayed parent branch for a diamond-shared sub-space and its descendants', () => {
    const { client } = makeRealClient({
      '!work': { name: 'Work', space: true, createdAt: 100 },
      '!garden': { name: 'Garden', space: true, createdAt: 200 },
      '!design': { name: 'Design Team', space: true, createdAt: 300 },
      '!sketches': { name: 'Sketches', space: true, createdAt: 400 },
      '!alpha': { name: 'Alpha', lastMessageTs: 1000 },
      '!zebra': { name: 'Zebra', lastMessageTs: 5000 },
      '!beta': { name: 'Beta', lastMessageTs: 1000 },
      '!yankee': { name: 'Yankee', lastMessageTs: 6000 },
      '!planning': { name: 'Weekly Planning', lastMessageTs: 2000 },
      '!plants': { name: 'Plant Care', lastMessageTs: 3000 },
    });
    const event = new MatrixEvent({
      type: 'io.mindroom.room_order',
      content: { modes: { '!garden': 'recent' } },
    });
    client.store.storeAccountDataEvents([event]);

    const store = makeStore(
      [
        '!work',
        '!garden',
        '!design',
        '!sketches',
        '!alpha',
        '!zebra',
        '!beta',
        '!yankee',
        '!planning',
        '!plants',
      ],
      {
        '!design': ['!work', '!garden'],
        '!sketches': ['!design'],
        '!alpha': ['!design'],
        '!zebra': ['!design'],
        '!beta': ['!sketches'],
        '!yankee': ['!sketches'],
        '!planning': ['!work'],
        '!plants': ['!garden'],
      }
    );

    const { state } = mount(client, store);
    const design = state.sections.sections.find((section) => section.spaceId === '!design')!;
    const sketches = state.sections.sections.find((section) => section.spaceId === '!sketches')!;

    // Multi-space all-spaced Home (0 unspaced rooms, 2 top-level spaces) starts spaces collapsed.
    expect(state.sections.unspaced).toEqual([]);
    expect(state.sections.sectionTree.map((node) => node.section.spaceId)).toEqual([
      '!work',
      '!garden',
    ]);
    expect(state.sections.sections.every((section) => section.closed)).toBe(true);
    expect(state.sections.shortcutRoomIds).toEqual([]);

    // Design Team and its descendant Sketches are rendered under Work (default A to Z), so neither
    // may inherit Garden's Recent mode.
    expect(design.ancestorSpaceIds).toEqual(['!work']);
    expect(design.mode).toBe('name');
    expect(design.sort?.inherit?.mode).toBe('name');
    expect(design.orderedTop).toEqual(['!alpha', '!zebra']);
    expect(sketches.ancestorSpaceIds).toEqual(['!design', '!work']);
    expect(sketches.mode).toBe('name');
    expect(sketches.sort?.inherit?.mode).toBe('name');
    expect(sketches.orderedTop).toEqual(['!beta', '!yankee']);
  });
});
