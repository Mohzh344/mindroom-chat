// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { defined } from '../../../test/utils/defined';
import { registerNavigationMotion } from '../../navigation/motionState';
import { useJoinedRoomThreadLists } from './useJoinedRoomThreadLists';

type Load = { roomId: string; onProgress?: () => void; signal?: AbortSignal; finish: () => void };
const { loads, listedRooms, firstPages } = vi.hoisted(() => ({
  loads: [] as Load[],
  listedRooms: new Set<string>(),
  firstPages: new Set<string>(),
}));

vi.mock('../../event-store/threads/roomThreadList', () => ({
  loadRoomThreads: (room: { roomId: string }, onProgress?: () => void, signal?: AbortSignal) =>
    new Promise<void>((resolve) => {
      loads.push({ roomId: room.roomId, onProgress, signal, finish: resolve });
    }),
  roomThreadListHasFirstPage: (room: { roomId: string }) => firstPages.has(room.roomId),
  roomThreadListIsListed: (room: { roomId: string }) => listedRooms.has(room.roomId),
}));

const rooms: Record<string, { membership: string; space?: boolean; lastActive?: number }> = {
  '!a': { membership: 'join' },
  '!b': { membership: 'join' },
  '!c': { membership: 'join' },
  '!d': { membership: 'join' },
  '!space': { membership: 'join', space: true },
  '!invite': { membership: 'invite' },
};
const client = {
  getRoom: (roomId: string) => {
    const room = rooms[roomId];
    return room
      ? {
          roomId,
          getMyMembership: () => room.membership,
          isSpaceRoom: () => !!room.space,
          getLastActiveTimestamp: () => room.lastActive ?? 0,
        }
      : null;
  },
};
vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => client }));

const answers: boolean[] = [];

function Probe({
  allPages = false,
  explicitRoomIds,
  mode,
}: {
  allPages?: boolean;
  explicitRoomIds?: readonly string[];
  mode?: 'foreground' | 'background';
}) {
  answers.push(useJoinedRoomThreadLists(allPages, explicitRoomIds, true, mode));
  return null;
}

let host: HTMLDivElement;
let root: Root;
let store: ReturnType<typeof createStore>;
let unregisterMotion: (() => void) | undefined;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  loads.length = 0;
  answers.length = 0;
  listedRooms.clear();
  firstPages.clear();
  store = createStore();
  host = document.createElement('div');
  root = createRoot(host);
});

afterEach(() => {
  unregisterMotion?.();
  unregisterMotion = undefined;
  act(() => root.unmount());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const mount = (
  roomIds: string[],
  allPages = false,
  explicitRoomIds?: readonly string[],
  mode?: 'foreground' | 'background'
) => {
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: roomIds });
  act(() =>
    root.render(
      <Provider store={store}>
        <Probe allPages={allPages} explicitRoomIds={explicitRoomIds} mode={mode} />
      </Provider>
    )
  );
};

/** The room's first page arrives (the consumer leaves) and its load ends. */
const firstPage = async (load: Load) => {
  await act(async () => {
    load.onProgress?.();
    load.finish();
  });
};

it('lists the joined rooms that are not spaces, three at a time, first page only', async () => {
  mount(Object.keys(rooms));
  expect(loads.map((load) => load.roomId)).toEqual(['!a', '!b', '!c']);

  const [first] = loads;
  await firstPage(defined(first, 'the first load'));
  expect(first?.signal?.aborted).toBe(true);
  expect(loads.map((load) => load.roomId)).toEqual(['!a', '!b', '!c', '!d']);
});

it('prioritizes the most recently active rooms before using the remaining lanes', () => {
  const room = defined(rooms['!d'], 'a listed room');
  room.lastActive = 1000;
  try {
    mount(['!a', '!b', '!c', '!d'], true);
    expect(loads.map((load) => load.roomId)).toEqual(['!d', '!a', '!b']);
  } finally {
    delete room.lastActive;
  }
});

it('lists a room once while the page stays open, and again on the next visit', async () => {
  mount(['!a']);
  await firstPage(defined(loads[0], 'the first load'));
  mount(['!a', '!b']);
  expect(loads.map((load) => load.roomId)).toEqual(['!a', '!b']);

  act(() => root.unmount());
  root = createRoot(host);
  mount(['!a', '!b']);
  expect(loads.map((load) => load.roomId)).toEqual(['!a', '!b', '!a', '!b']);
});

it('leaves the loads it started when the page closes', () => {
  mount(['!a', '!b']);
  act(() => root.unmount());
  root = createRoot(host);
  expect(loads.every((load) => load.signal?.aborted)).toBe(true);
});

it('with all pages, stays until each list ends and says whether every list is complete', async () => {
  mount(Object.keys(rooms), true);
  expect(loads.map((load) => load.roomId)).toEqual(['!a', '!b', '!c']);
  const first = defined(loads[0], 'the first load');

  // A page arrives: the page stays for the rest of the list and counts the room as not done.
  await act(async () => {
    first.onProgress?.();
  });
  expect(first.signal?.aborted).toBe(false);
  expect(loads).toHaveLength(3);
  expect(answers.at(-1)).toBe(false);

  // The list ends: the next room starts.
  listedRooms.add('!a');
  await act(async () => {
    first.onProgress?.();
    first.finish();
  });
  expect(loads.map((load) => load.roomId)).toEqual(['!a', '!b', '!c', '!d']);
  expect(answers.at(-1)).toBe(false);

  for (const roomId of ['!b', '!c', '!d']) listedRooms.add(roomId);
  await act(async () => {
    loads.slice(1).forEach((load) => {
      load.onProgress?.();
      load.finish();
    });
  });
  // Spaces and invites have no list of their own to wait for.
  expect(answers.at(-1)).toBe(true);
});

it('loads and checks completion only for explicit roomIds when provided', async () => {
  mount(Object.keys(rooms), true, ['!a', '!d']);
  expect(loads.map((load) => load.roomId)).toEqual(['!a', '!d']);
  expect(answers.at(-1)).toBe(false);

  // Re-rendering with a fresh array of the same IDs does not abort or restart in-flight loads.
  mount(Object.keys(rooms), true, ['!a', '!d']);
  expect(loads.map((load) => load.roomId)).toEqual(['!a', '!d']);
  expect(loads.every((load) => !load.signal?.aborted)).toBe(true);

  listedRooms.add('!a');
  listedRooms.add('!d');
  await act(async () => {
    loads.forEach((load) => {
      load.onProgress?.();
      load.finish();
    });
  });
  // Unrelated joined rooms (!b, !c) remain incomplete, yet the explicit subset is settled.
  expect(answers.at(-1)).toBe(true);
});

it('paces background rooms, skips fetched first pages, and cancels scheduled work on room changes', async () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  unregisterMotion = registerNavigationMotion(() => true);
  const ids = ['!a', '!b', '!c', '!d'];
  firstPages.add('!a');
  mount(ids, false, undefined, 'background');
  const advance = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
  await advance(500);
  expect(loads).toHaveLength(0);
  hidden.mockReturnValue(false);
  await advance(500);
  expect(loads).toHaveLength(0);
  unregisterMotion();
  await advance(500);
  expect(loads.map(({ roomId }) => roomId)).toEqual(['!b']);

  await firstPage(loads[0]!);
  firstPages.add('!c'); // Its first page arrived elsewhere while waiting.
  await advance(499);
  expect(loads).toHaveLength(1);
  await advance(1);
  expect(loads.map(({ roomId }) => roomId)).toEqual(['!b', '!d']);

  act(() => {
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: ['!a', '!b', '!c'] });
  });
  expect(loads[1]!.signal?.aborted).toBe(true);
  await firstPage(loads[1]!);
  expect(vi.getTimerCount()).toBe(0);
});

it('cancels the background pacing timer when the feature unmounts', async () => {
  vi.useFakeTimers();
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  mount(['!a', '!b'], false, undefined, 'background');
  await firstPage(loads[0]!);
  expect(vi.getTimerCount()).toBe(1);
  act(() => root.unmount());
  root = createRoot(host);
  expect(vi.getTimerCount()).toBe(0);
  expect(loads).toHaveLength(1);
});
